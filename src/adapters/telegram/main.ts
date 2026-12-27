/**
 * The Telegram adapter: a separate process speaking the Chat protocol on
 * stdin/stdout. One forum supergroup, laid out by the `topics` setting (read
 * at `hello`; a change restarts the adapter, and the bridge's next sync moves
 * the topics over, see `Topics.ts`):
 *
 * - `tab` (default): every herdr tab is a topic of its own, `<space> · <tab>`
 *   (the thread id is the topic id); a space is a room with no topic. A topic
 *   the owner makes asks which space, then becomes a new tab there. A closed
 *   tab's topic is deleted by the bridge (setting `closed = delete`, the
 *   default), or closed and deleted with the archive (`closed = archive`;
 *   `capabilities.archive`).
 * - `space`: every herdr space is a topic (a room), and the space's tabs live
 *   inside it (threads `<topic>:<key>`): their messages carry the tab's label,
 *   and the owner picks a tab by replying to its message (else the one last
 *   replied to, else the most recently active one).
 *
 * `/tab new [name]`, `/tab close` and `/tabs` work in a space's (or tab's)
 * topic. `direct` is the bot's private chat with the owner.
 *
 * Everything inbound is checked against the owner's user id: whoever can
 * write in these topics can run code on the owner's machine.
 *
 * Config section: `owner` (user id) and `group` (the supergroup's chat id,
 * `-100…`). Env: `TELEGRAM_TOKEN`. The bot must be an admin of the group
 * with "Manage topics", and the group must have topics turned on.
 *
 * A topic the owner makes is a new space with one agent tab, named after the
 * topic. Bots are never told about a deleted topic: the adapter checks its
 * topics every minute and reports the deleted ones (the space closes).
 * Closing a space's topic asks first, then closes the space.
 *
 * A message starting with `//` goes to the agent with one slash less
 * (`//exit` → `/exit`): the bot keeps `/exit`, `/help`… for itself.
 * `/settings` (private chat, General) shows and changes this machine's
 * settings; in a topic it points to `/mode` and the private chat.
 *
 * Talks to the Bot API with fetch and long polling; no SDK.
 */
import { NodeRuntime } from "@effect/platform-node"
import { Effect, Logger, Schedule, Schema } from "effect"
import { mkdirSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename } from "node:path"
import {
  type Action,
  ActionId,
  type Setting,
  type AgentInfo,
  type Attachment,
  type CommandSpec,
  MessageId,
  type Place,
  RoomId,
  ThreadId
} from "../../protocol/Chat.ts"
import { ErrorCode } from "../../protocol/JsonRpc.ts"
import { AdapterToBridge, BridgeToAdapter } from "../../protocol/Methods.ts"
import * as Peer from "../../protocol/Peer.ts"
import * as StdioTransport from "../../protocol/StdioTransport.ts"
import { helpText, menuOf } from "./Help.ts"
import { chunk } from "../../bridge/Text.ts"
import { agentFor, buttonRows, parseCommand, richLabelled, richMarkdown, splitRich, toHtml, withoutBotName } from "./Text.ts"
import {
  exitHint,
  exitPlan,
  isOwnTopic,
  isSpaceRoom,
  isTab,
  labelled,
  type Mode,
  ownCommand,
  tabTopicName,
  topicOf,
  Topics
} from "./Topics.ts"
import * as SettingsWizard from "./SettingsWizard.ts"
import * as Wizard from "./Wizard.ts"

StdioTransport.guardStdout()

const UserId = Schema.String.check(Schema.isPattern(/^\d{1,20}$/u))
const ChatId = Schema.String.check(Schema.isPattern(/^-\d{1,20}$/u))
const Config = Schema.Struct({ owner: UserId, group: ChatId })
type Config = typeof Config.Type

const version = "0.0.1"
/** One plain (HTML) message: Telegram's 4096, with room for the markup Markdown turns into. */
const maxHtmlText = 4000

/** What the adapter takes in one `message.post` (the bridge splits only past it). */
const wholeText = 262_144
const maxActions = 24
/** Telegram's limit for callback data. Longer action ids are mapped to short keys. */
const maxCallbackBytes = 64
/** Waits for a rate limit up to this long; longer ones fail the call (the bridge times out at 30 s). */
const longestWait = 20
/** How often the adapter checks that its topics still exist (bots never hear of a deleted one). */
const topicCheckEvery = "1 minute"
/** What the Bot API says about a deleted topic; nothing else counts as gone. */
const topicGone = /TOPIC_ID_INVALID|TOPIC_DELETED|thread not found/i
/** A topic the owner makes becomes a space this long after it appears, so its first message is the agent's task. */
const newTopicGrace = 2000
/** Buttons the adapter answers itself (closing a tab or a space). */
const ownAction = "tg:"
/**
 * Text edits of one message at most this often (a turn's progress line);
 * one asked for sooner waits, and a newer one replaces it. Edits that change
 * buttons (a prompt answered) go at once.
 */
const editSpacing = 3000

/** Bots download files up to 20 MB. */
const maxDownload = 20 * 1024 * 1024

const rpcError = (code: number, message: string) => new Peer.RpcError({ code, message })

// The Bot API

interface ApiResponse<A> {
  readonly ok: boolean
  readonly result?: A
  readonly error_code?: number
  readonly description?: string
  readonly parameters?: { readonly retry_after?: number }
}

class TelegramError extends Error {
  constructor(readonly method: string, readonly code: number, readonly description: string) {
    super(`${method}: ${description}`)
  }
}

const token = process.env.TELEGRAM_TOKEN ?? ""
/** The Bot API server: Telegram's, or a local double for tests (list `TELEGRAM_API_BASE` in the section's `env`). */
const apiBase = (process.env.TELEGRAM_API_BASE ?? "https://api.telegram.org").replace(/\/+$/, "")

/** Never let the token reach a log line. */
const scrub = (text: string) => (token === "" ? text : text.replaceAll(token, "<token>"))

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const api = async <A>(method: string, params: Record<string, unknown> | FormData = {}, signal?: AbortSignal): Promise<A> => {
  for (let attempt = 0;; attempt++) {
    let response: Response
    try {
      response = await fetch(`${apiBase}/bot${token}/${method}`, {
        method: "POST",
        ...(params instanceof FormData
          ? { body: params }
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(params) }),
        ...(signal === undefined ? {} : { signal })
      })
    } catch (error) {
      const cause = (error as { cause?: { code?: string } }).cause?.code
      throw new TelegramError(method, 0, scrub(`network: ${cause ?? (error as Error).message}`))
    }
    const body = (await response.json().catch(() => ({ ok: false, description: `HTTP ${response.status}` }))) as ApiResponse<A>
    if (body.ok) return body.result as A
    const wait = body.parameters?.retry_after
    if (body.error_code === 429 && wait !== undefined && wait <= longestWait && attempt < 3) {
      await sleep(wait * 1000)
      continue
    }
    throw new TelegramError(method, body.error_code ?? response.status, scrub(body.description ?? "unknown error"))
  }
}

const isNotFound = (error: TelegramError) =>
  /thread not found|TOPIC_ID_INVALID|TOPIC_DELETED|message to edit not found|message to delete not found|message not found|MESSAGE_ID_INVALID|chat not found/i
    .test(error.description)

const toRpcError = (error: unknown): Peer.RpcError => {
  if (error instanceof Peer.RpcError) return error
  if (error instanceof TelegramError) {
    return rpcError(isNotFound(error) ? ErrorCode.NotFound : ErrorCode.InternalError, error.message)
  }
  return rpcError(ErrorCode.InternalError, scrub(String(error)))
}

const telegram = <A>(method: string, params?: Record<string, unknown> | FormData) =>
  Effect.tryPromise({ try: () => api<A>(method, params), catch: toRpcError })

// Telegram types, as far as this adapter reads them

interface User {
  readonly id: number
  readonly is_bot: boolean
  readonly username?: string
  readonly first_name: string
}
interface FileRef {
  readonly file_id: string
  readonly file_size?: number
  readonly file_name?: string
  readonly mime_type?: string
}
interface TgMessage {
  readonly message_id: number
  readonly message_thread_id?: number
  readonly is_topic_message?: boolean
  readonly from?: User
  readonly chat: { readonly id: number; readonly type: string }
  readonly text?: string
  readonly caption?: string
  readonly entities?: ReadonlyArray<{ readonly type: string; readonly offset: number }>
  readonly reply_to_message?: TgMessage
  readonly forum_topic_created?: { readonly name: string }
  readonly forum_topic_closed?: object
  readonly forum_topic_edited?: { readonly name?: string }
  readonly photo?: ReadonlyArray<FileRef>
  readonly document?: FileRef
  readonly video?: FileRef
  readonly audio?: FileRef
  readonly voice?: FileRef
  readonly video_note?: FileRef
  readonly animation?: FileRef
}
interface Update {
  readonly update_id: number
  readonly message?: TgMessage
  readonly callback_query?: {
    readonly id: string
    readonly from: User
    readonly message?: TgMessage
    readonly data?: string
  }
}

// State

interface Session {
  readonly config: Config
  readonly me: User
  readonly commands: ReadonlyArray<CommandSpec>
  readonly agents: ReadonlyArray<AgentInfo>
}

let session: Session | undefined

const current = () =>
  session === undefined
    ? Effect.fail(rpcError(ErrorCode.InvalidRequest, "hello first"))
    : Effect.succeed(session)

/** Space topics and the tabs in them. Topic names as last set or seen, so a sync renames only on a real change. */
const topics = new Topics()

/** The `topics` setting as read at `hello`: a topic per tab, or per space. */
let mode: Mode = "tab"
/** The setting changed: the adapter exits once the updates in hand are confirmed, and the bridge restarts it. */
let restartWanted = false
/** Topic per tab: topics the owner made, waiting for "Which space?" with what they wrote meanwhile. */
const picking = new Map<string, { readonly name: string; readonly messages: Array<TgMessage> }>()
/** Topic per tab: new tabs asked for in General (`/tab new`, a plain task), waiting for their space. */
const generalTabs = new Map<string, { readonly name: string; readonly task: string; readonly agent?: AgentInfo }>()

/** A topic the owner made, while its space is being created: `room.ensure` takes it instead of making one. */
let claimed: { readonly topic: string; readonly name: string } | undefined
/** Topics the owner made, collecting their first messages (and voice notes) until their space exists. */
const newTopics = new Map<string, { readonly texts: Array<string>; readonly voice: Array<{ message: MessageId; attachment: Attachment }> }>()

/**
 * Open wizards (`/space`, `/tab`), one per chat (a topic counts as its own
 * chat), in memory: where their message is, and the ForceReply prompt they
 * wait on.
 */
interface OpenWizard {
  wizard: Wizard.Wizard
  readonly base: Record<string, unknown>
  readonly message: number
  prompt?: number
  /** Where the folder picker starts (the `folders` setting), read when it opened. */
  readonly root?: string
}
const wizards = new Map<string, OpenWizard>()
let nextWizard = 1
const wizardAction = /^w:(\w+):(\w+[+-]?)$/
const chatKey = (message: TgMessage) => `${message.chat.id}:${message.is_topic_message === true ? (message.message_thread_id ?? "") : ""}`

/** Open `/settings` screens, one per chat, in memory. */
interface OpenSettings {
  state: SettingsWizard.State
  readonly base: Record<string, unknown>
  readonly message: number
  prompt?: number
}
const settingsOpen = new Map<string, OpenSettings>()
const settingsAction = /^c:(\w+):(\w+)$/

/** Short callback keys for action ids over Telegram's 64 bytes (in memory). */
const longActions = new Map<string, string>()
let nextAction = 1

const callbackData = (id: string) => {
  if (Buffer.byteLength(id) <= maxCallbackBytes) return id
  const key = `#${nextAction++}`
  longActions.set(key, id)
  return key
}

const target = (s: Session, place: Place) =>
  place.kind === "direct"
    ? { chat_id: s.config.owner }
    : { chat_id: s.config.group, message_thread_id: Number(topicOf(place.thread)) }

/** A tab's text gets its label. */
const said = (place: Place, text: string) => {
  const tab = place.kind === "thread" ? topics.tabs.get(place.thread) : undefined
  return tab === undefined ? text : labelled(tab.label, text)
}

/** Sets a topic's name; false when the topic is gone. */
const nameTopic = (s: Session, topic: string, name: string) =>
  telegram("editForumTopic", { chat_id: s.config.group, message_thread_id: Number(topic), name }).pipe(
    Effect.as(true),
    Effect.catchIf((error) => /TOPIC_NOT_MODIFIED/i.test(error.message), () => Effect.succeed(true)),
    Effect.catchIf((error) => error.code === ErrorCode.NotFound, () => Effect.succeed(false))
  )

/** Renames a space's topic (only on a real change); false when it is gone. */
const renameTopic = (s: Session, topic: string, name: string) =>
  topics.rooms.get(topic) === name
    ? Effect.succeed(true)
    : nameTopic(s, topic, name).pipe(Effect.tap((alive) => Effect.sync(() => alive && topics.rooms.set(topic, name))))

/** A tab's message (its own topic, or its thread in a space's topic). */
const isTabPlace = (place: Place) => place.kind === "thread" && (isTab(place.thread) || topics.tabTopics.has(place.thread))

/** A new topic for a tab (topic per tab). */
const createTabTopic = (s: Session, room: string, label: string) =>
  Effect.gen(function*() {
    const name = tabTopicName(topics.spaces.get(room) ?? "?", label)
    const created = yield* telegram<{ message_thread_id: number }>("createForumTopic", { chat_id: s.config.group, name })
    const topic = String(created.message_thread_id)
    topics.tabTopics.set(topic, { room, label, name })
    yield* Effect.logInfo(`created topic ${name} (${topic})`)
    return topic
  })

/** Buttons for a message: the actions (callbacks), then links (URL buttons, one per row). */
const keyboard = (actions: ReadonlyArray<Action>, links: ReadonlyArray<Wizard.Link> = []) => {
  const buttons = actions.slice(0, maxActions).map((action) => {
    const emoji = action.emoji?.kind === "unicode" ? `${action.emoji.value} ` : ""
    return { text: `${emoji}${action.label}`, callback_data: callbackData(action.id) }
  })
  return {
    inline_keyboard: [
      ...buttonRows(buttons, (button) => button.text),
      ...links.map((link) => [{ text: link.label, url: link.url }])
    ]
  }
}

const cannotParse = (error: unknown) => error instanceof Peer.RpcError && /can't parse entities/i.test(error.message)

/** Sends Markdown as HTML; if Telegram refuses the markup, the same text plain. */
/** One plain message, as HTML (plain text if Telegram refuses the markup), fitted to 4096. */
const sendText = (base: Record<string, unknown>, long: string) => {
  const text = htmlFit(long)
  return telegram<TgMessage>("sendMessage", { ...base, text: toHtml(text), parse_mode: "HTML" }).pipe(
    Effect.catchIf(cannotParse, () => telegram<TgMessage>("sendMessage", { ...base, text }))
  )
}

/** Markdown cut for plain messages (code fences kept balanced). */
const htmlParts = (text: string) => (text.length <= maxHtmlText ? [text] : chunk(text, maxHtmlText))

/**
 * Text for one plain message (edits, command answers cannot be split): a code
 * block (/screen) keeps its last lines, anything else its start and "…".
 */
const htmlFit = (text: string) => {
  if (text.length <= maxHtmlText) return text
  if (text.startsWith("```\n") && text.endsWith("\n```")) {
    const lines = text.slice(4, -4).split("\n")
    while (lines.length > 1 && lines.join("\n").length + 8 > maxHtmlText) lines.shift()
    return "```\n" + lines.join("\n").slice(-(maxHtmlText - 8)) + "\n```"
  }
  return `${text.slice(0, maxHtmlText - 1)}…`
}

/** Per message: when it was last edited, and a counter that makes a waiting edit give way to a newer one. */
const lastEdit = new Map<number, number>()
const editTurn = new Map<number, number>()
const nextEditTurn = (id: number) => {
  const turn = (editTurn.get(id) ?? 0) + 1
  editTurn.delete(id)
  editTurn.set(id, turn)
  if (editTurn.size > 2000) editTurn.delete(editTurn.keys().next().value!)
  return turn
}
const edited = (id: number) => {
  lastEdit.delete(id)
  lastEdit.set(id, Date.now())
  if (lastEdit.size > 2000) lastEdit.delete(lastEdit.keys().next().value!)
}

/** Messages sent as rich messages (edited as such), in memory; the oldest forgotten past 2000. */
const richSent = new Set<number>()
const rememberRich = (id: number) => {
  richSent.add(id)
  if (richSent.size > 2000) richSent.delete(richSent.values().next().value!)
}

/** A tab's text with its label as the first paragraph, made safe for rich Markdown. */
const richOf = (place: Place, text: string) => {
  const tab = place.kind === "thread" ? topics.tabs.get(place.thread) : undefined
  const body = richMarkdown(text)
  return tab === undefined ? body : richLabelled(tab.label, body)
}

/**
 * A tab's text as rich messages (headings, tables, task lists… as the agent
 * wrote them), split under Telegram's limits, buttons on the last. If Telegram
 * refuses, once with a WARN, then the same text the plain way.
 */
const sendRich = (place: Place, base: Record<string, unknown>, markup: Record<string, unknown>, text: string, plain: () => Effect.Effect<Array<TgMessage>, Peer.RpcError>) =>
  Effect.gen(function*() {
    const parts = splitRich(richOf(place, text))
    const sent: Array<TgMessage> = []
    for (const [index, part] of parts.entries()) {
      const last = index === parts.length - 1
      const message = yield* telegram<TgMessage>("sendRichMessage", {
        ...(index === 0 ? base : withoutReply(base)),
        ...(last ? markup : {}),
        rich_message: { markdown: part }
      }).pipe(Effect.result)
      if (message._tag === "Failure") {
        if (index > 0) return yield* message.failure // part of it is out: not twice
        yield* Effect.logWarning(`sendRichMessage refused (${message.failure.message}); sending it as plain text`)
        return yield* plain()
      }
      rememberRich(message.success.message_id)
      sent.push(message.success)
    }
    return sent
  })

const withoutReply = (base: Record<string, unknown>) => {
  const { reply_parameters: _, ...rest } = base
  return rest
}

const sendFile = (base: Record<string, unknown>, path: string, name: string | undefined, extra: Record<string, unknown>) =>
  Effect.gen(function*() {
    const bytes = yield* Effect.tryPromise({ try: () => readFile(path), catch: (error) => rpcError(ErrorCode.InvalidParams, String(error)) })
    const form = new FormData()
    for (const [key, value] of Object.entries({ ...base, ...extra })) {
      form.append(key, typeof value === "string" ? value : JSON.stringify(value))
    }
    form.append("document", new Blob([bytes]), name ?? basename(path))
    return yield* telegram<TgMessage>("sendDocument", form)
  })

const edit = (
  base: Record<string, unknown>,
  text: string | undefined,
  actions: ReadonlyArray<Action> | undefined,
  links?: ReadonlyArray<Wizard.Link>
) => {
  const markup = actions === undefined ? {} : { reply_markup: keyboard(actions, links) }
  const notModified = (error: unknown) => error instanceof Peer.RpcError && /message is not modified/i.test(error.message)
  const run = text === undefined
    ? telegram("editMessageReplyMarkup", { ...base, ...markup })
    : telegram("editMessageText", { ...base, ...markup, text: toHtml(text), parse_mode: "HTML", link_preview_options: { is_disabled: true } }).pipe(
      Effect.catchIf(cannotParse, () => telegram("editMessageText", { ...base, ...markup, text, link_preview_options: { is_disabled: true } }))
    )
  return run.pipe(Effect.catchIf(notModified, () => Effect.void), Effect.asVoid)
}

/** One edit of a message the adapter posted: rich if it went out rich (plain if Telegram refuses), else HTML. */
const editMessage = (place: Place, message: string, text: string | undefined, actions: ReadonlyArray<Action> | undefined) =>
  Effect.gen(function*() {
    const s = yield* current()
    const base = { chat_id: target(s, place).chat_id, message_id: Number(message) }
    if (text !== undefined && richSent.has(Number(message))) {
      // Sent rich, edited rich (a status line with the agent's notes); plain if Telegram refuses.
      const markup = actions === undefined ? {} : { reply_markup: keyboard(actions) }
      const notModified = (error: Peer.RpcError) => /message is not modified/i.test(error.message)
      const rich = yield* telegram("editMessageText", { ...base, ...markup, rich_message: { markdown: splitRich(richOf(place, text))[0]! } }).pipe(
        Effect.catchIf(notModified, () => Effect.void),
        Effect.result
      )
      if (rich._tag === "Success") return
      yield* Effect.logWarning(`rich editMessageText refused (${rich.failure.message}); editing it as plain text`)
    }
    yield* edit(base, text === undefined ? undefined : htmlFit(said(place, text)), actions)
  })

/**
 * thread.ensure with a topic per tab: the tab's topic, renamed to
 * `<space> · <tab>` on a change, or made when it has none (a new tab, a tab
 * from a space's topic, a topic deleted by hand). Without a name the tab was
 * closed and its thread moves to the archive: the topic is closed.
 */
const ensureTabTopic = (s: Session, room: string | undefined, thread: string | undefined, name: string | undefined) =>
  Effect.gen(function*() {
    const known = thread === undefined ? undefined : topics.tabTopics.get(thread)
    if (thread !== undefined && isOwnTopic(thread)) {
      if (name === undefined) {
        // Fails when the topic is gone: the bridge then keeps nothing.
        yield* telegram("closeForumTopic", { chat_id: s.config.group, message_thread_id: Number(thread) }).pipe(
          Effect.catchIf((error) => /TOPIC_NOT_MODIFIED/i.test(error.message), () => Effect.void)
        )
        if (room !== undefined) {
          topics.archives.add(room)
          topics.spaces.delete(room)
        }
        topics.tabTopics.set(thread, { ...(known ?? { room: room ?? "", label: "" }), archived: true })
        yield* Effect.logInfo(`closed topic ${known?.name ?? thread}: its tab is closed`)
        return { thread: ThreadId.make(thread), created: false }
      }
      const space = room === undefined ? undefined : topics.spaces.get(room)
      const wanted = tabTopicName(space ?? "?", name)
      const alive = known?.name === wanted || (yield* nameTopic(s, thread, wanted))
      if (alive) {
        topics.tabTopics.set(thread, { ...known, room: room ?? known?.room ?? "", label: name, name: wanted })
        return { thread: ThreadId.make(thread), created: false }
      }
      topics.tabTopics.delete(thread)
      yield* Effect.logInfo(`topic ${thread} is gone; making the tab a new one`)
    }
    // A new tab, or one that lived inside its space's topic: that topic goes once every tab has its own.
    if (room === undefined || name === undefined) {
      return yield* rpcError(ErrorCode.InvalidParams, "a tab needs its space's room and a name")
    }
    return { thread: ThreadId.make(yield* createTabTopic(s, room, name)), created: true }
  })

/** The `topics` setting, asked of the bridge (an older bridge without settings: the default). */
const modeOf = (peer: Peer.Peer<typeof AdapterToBridge>) =>
  peer.request("settings.get", {}).pipe(
    Effect.map((answer): Mode => (answer.settings.find((one) => one.key === "topics")?.value === "space" ? "space" : "tab")),
    Effect.catchIf((error) => error._tag === "RpcError" && error.code === ErrorCode.MethodNotFound, () => Effect.succeed<Mode>("tab")),
    Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.fail(rpcError(ErrorCode.InternalError, "the bridge did not send its settings")) }),
    Effect.mapError((error) => (error instanceof Peer.RpcError ? error : rpcError(ErrorCode.InternalError, error.message)))
  )

const handlers = (peer: Peer.Peer<typeof AdapterToBridge>): Peer.Handlers<typeof BridgeToAdapter> => ({
  hello: ({ config, commands, agents }) =>
    Effect.gen(function*() {
      const decoded = yield* Schema.decodeUnknownEffect(Config)(config).pipe(
        Effect.mapError((issue) => rpcError(ErrorCode.InvalidConfig, `config: ${issue.message}`))
      )
      if (token === "") {
        return yield* rpcError(ErrorCode.InvalidConfig, "TELEGRAM_TOKEN is not set (list it in the adapter's `env`)")
      }
      const invalid = (message: string) => (error: Peer.RpcError) => rpcError(ErrorCode.InvalidConfig, `${message}: ${error.message}`)
      const me = yield* telegram<User>("getMe").pipe(Effect.mapError(invalid("the bot token does not work")))
      const group = yield* telegram<{ type: string; title?: string; is_forum?: boolean }>("getChat", { chat_id: decoded.group }).pipe(
        Effect.mapError(invalid(`the bot is not in group ${decoded.group}`))
      )
      if (group.type !== "supergroup" || group.is_forum !== true) {
        return yield* rpcError(ErrorCode.InvalidConfig, `${group.title ?? decoded.group}: turn on Topics in the group's settings`)
      }
      const member = yield* telegram<{ status: string; can_manage_topics?: boolean }>("getChatMember", {
        chat_id: decoded.group,
        user_id: me.id
      })
      if (member.status !== "administrator" || member.can_manage_topics !== true) {
        return yield* rpcError(
          ErrorCode.InvalidConfig,
          `make @${me.username} an admin of ${group.title ?? decoded.group} with "Manage topics"`
        )
      }
      yield* telegram("deleteWebhook") // long polling needs no webhook
      yield* telegram("setMyCommands", { commands: menuOf(commands) })
      mode = yield* modeOf(peer)
      session = { config: decoded, me, commands, agents: agents ?? [] }
      yield* Effect.logInfo(`logged in as @${me.username} on ${group.title ?? decoded.group}; a topic per ${mode}`)
      return {
        protocol: 1 as const,
        adapter: { name: "telegram", version },
        capabilities: {
          rooms: true,
          // A closed tab's own topic waits in the archive; a tab inside a space's topic has nothing to keep.
          archive: mode === "tab",
          status: true,
          direct: true,
          threadCreation: true,
          actions: true,
          reactions: true,
          customEmoji: false,
          commands: true,
          edit: true,
          files: true,
          // The adapter splits itself: a tab's text as rich messages on block
          // boundaries (32768 each), the rest as plain messages at 4096. The
          // bridge would cut mid-block and label every piece.
          maxText: wholeText,
          maxActions
        }
      }
    }),

  "room.ensure": ({ room, name }) =>
    Effect.gen(function*() {
      const s = yield* current()
      const wanted = name.slice(0, 128)
      if (mode === "tab") {
        // A space has no topic: its tabs' topics carry its name. A space's topic from before
        // gets a new room here, and the bridge deletes that topic once the tabs have their own.
        // The bridge's archive (`📦 archive`) is a room too, never offered as a space.
        const archive = wanted.startsWith("📦 archive")
        if (room !== undefined && isSpaceRoom(room)) {
          if (archive || topics.archives.has(room)) topics.archives.add(room)
          else topics.spaces.set(room, wanted)
          return { room, created: false }
        }
        const made = topics.newSpace(wanted)
        if (archive) {
          topics.spaces.delete(made)
          topics.archives.add(made)
        }
        return { room: RoomId.make(made), created: true }
      }
      if (room !== undefined && !isSpaceRoom(room) && (yield* renameTopic(s, room, wanted))) return { room, created: false }
      if (claimed !== undefined && (wanted === claimed.name || wanted.startsWith(`${claimed.name} · `))) {
        // The owner's own new topic is this space's room.
        const topic = claimed.topic
        claimed = undefined
        yield* renameTopic(s, topic, wanted)
        return { room: RoomId.make(topic), created: false }
      }
      const created = yield* telegram<{ message_thread_id: number }>("createForumTopic", { chat_id: s.config.group, name: wanted })
      const id = String(created.message_thread_id)
      topics.rooms.set(id, wanted)
      yield* Effect.logInfo(`created topic ${wanted} (${id})`)
      return { room: RoomId.make(id), created: true }
    }),

  "room.delete": ({ room }) =>
    Effect.gen(function*() {
      const s = yield* current()
      if (isSpaceRoom(room) || !isOwnTopic(room)) {
        // A space with no topic (topic per tab): nothing on Telegram. Never General.
        topics.spaces.delete(room)
        return {}
      }
      const name = topics.rooms.get(room) ?? room
      // Forgotten only once deleted: a failure (the network) leaves it known, and the bridge retries.
      yield* telegram("deleteForumTopic", { chat_id: s.config.group, message_thread_id: Number(room) }).pipe(
        Effect.tapError((error) => Effect.logWarning(`cannot delete topic ${name} (${room}): ${error.message}`))
      )
      topics.forgetTopic(room)
      yield* Effect.logInfo(`deleted topic ${name}`)
      return {}
    }),

  "thread.status": ({ thread, state }) => Effect.sync(() => topics.status(thread, state)),

  "thread.ensure": ({ room, thread, name }) =>
    Effect.gen(function*() {
      const s = yield* current()
      if (mode === "tab") return yield* ensureTabTopic(s, room, thread, name)
      if (thread !== undefined && isTab(thread) && (room === undefined || topicOf(thread) === room)) {
        if (name !== undefined) topics.set(thread, name)
        else if (!topics.tabs.has(thread)) topics.set(thread, "?")
        return { thread, created: false }
      }
      if (thread !== undefined && !isTab(thread) && isOwnTopic(thread)) {
        // A topic of its own from a topic per tab: it gives way to the space's topic (made already by room.ensure).
        yield* telegram("deleteForumTopic", { chat_id: s.config.group, message_thread_id: Number(thread) }).pipe(Effect.ignore)
        topics.tabTopics.delete(thread)
        yield* Effect.logInfo(`deleted tab topic ${thread}; the tab now lives in its space's topic`)
      }
      if (room === undefined || name === undefined) {
        return yield* rpcError(ErrorCode.InvalidParams, "a tab needs its space's room and a name")
      }
      return { thread: ThreadId.make(topics.add(room, name)), created: true }
    }),

  "thread.delete": ({ thread }) =>
    Effect.gen(function*() {
      const s = yield* current()
      if (isTab(thread)) {
        topics.forget(thread)
        return {}
      }
      if (!isOwnTopic(thread)) return {}
      yield* telegram("deleteForumTopic", { chat_id: s.config.group, message_thread_id: Number(thread) })
      topics.tabTopics.delete(thread)
      yield* Effect.logInfo(`deleted topic ${thread}`)
      return {}
    }),

  "message.post": ({ place, text, files, actions, replyTo, silent }) =>
    Effect.gen(function*() {
      const s = yield* current()
      const quiet = silent === true ? { disable_notification: true } : {}
      const base = {
        ...target(s, place),
        ...quiet,
        ...(replyTo === undefined ? {} : { reply_parameters: { message_id: Number(replyTo), allow_sending_without_reply: true } })
      }
      const markup = actions === undefined ? {} : { reply_markup: keyboard(actions) }
      const all = files ?? []
      let first: TgMessage | undefined
      const spoke: Array<TgMessage> = []
      // Plain (HTML): cut at Telegram's 4096, buttons on the last part.
      const plain = () =>
        Effect.gen(function*() {
          const parts = htmlParts(said(place, text))
          const out: Array<TgMessage> = []
          for (const [index, part] of parts.entries()) {
            const last = index === parts.length - 1
            out.push(yield* sendText({ ...(index === 0 ? base : withoutReply(base)), ...(last ? markup : {}), link_preview_options: { is_disabled: true } }, part))
          }
          return out
        })
      if (text === "" && all.length === 0) {
        first = yield* sendText({ ...base, ...markup }, " ")
      } else if (text !== "") {
        // A tab's text (the agent's reply, its progress) is rich; the DM stays plain.
        const sent = isTabPlace(place) ? yield* sendRich(place, base, all.length === 0 ? markup : {}, text, plain) : yield* plain()
        spoke.push(...sent)
        first = sent[0]
      }
      for (const [index, file] of all.entries()) {
        const last = index === all.length - 1
        const sent = yield* sendFile({ ...target(s, place), ...quiet }, file.path, file.name, first === undefined && last ? markup : {})
        first ??= sent
      }
      if (place.kind === "thread" && isTab(place.thread)) {
        for (const message of [first!, ...spoke]) topics.spoke(String(message.message_id), place.thread)
      }
      return { message: MessageId.make(String(first!.message_id)) }
    }),

  "message.edit": ({ place, message, text, actions }) =>
    Effect.gen(function*() {
      const id = Number(message)
      const turn = nextEditTurn(id)
      const wait = actions !== undefined ? 0 : (lastEdit.get(id) ?? 0) + editSpacing - Date.now()
      // The slot is taken when the edit starts: edits that come together (requests run concurrently) queue behind it.
      const run = Effect.sync(() => edited(id)).pipe(Effect.andThen(editMessage(place, message, text, actions)))
      if (wait <= 0) {
        yield* run
        return {}
      }
      // Later, unless a newer edit or a delete came meanwhile; the bridge does not wait for it.
      yield* Effect.sleep(wait).pipe(
        Effect.andThen(Effect.suspend(() => (editTurn.get(id) === turn ? run : Effect.void))),
        Effect.catchCause((cause) => Effect.logWarning(`a delayed edit failed: ${String(cause)}`)),
        Effect.forkDetach
      )
      return {}
    }),

  "message.delete": ({ place, message }) =>
    Effect.gen(function*() {
      const s = yield* current()
      nextEditTurn(Number(message)) // a waiting edit of it is dropped
      yield* telegram("deleteMessage", { chat_id: target(s, place).chat_id, message_id: Number(message) })
      return {}
    }),

  react: ({ place, message, emoji }) =>
    Effect.gen(function*() {
      const s = yield* current()
      if (emoji.kind !== "unicode") return {}
      // Bots may only use Telegram's own reaction set: an emoji outside it is skipped.
      yield* telegram("setMessageReaction", {
        chat_id: target(s, place).chat_id,
        message_id: Number(message),
        reaction: [{ type: "emoji", emoji: emoji.value }]
      }).pipe(Effect.catchIf((error) => /REACTION_INVALID/i.test(error.message), () => Effect.void))
      return {}
    }),

  ask: ({ place, text, choices, silent }) =>
    Effect.gen(function*() {
      const s = yield* current()
      const quiet = silent === true ? { disable_notification: true } : {}
      const sent = yield* sendText({ ...target(s, place), ...quiet, reply_markup: keyboard(choices) }, said(place, text))
      if (place.kind === "thread" && isTab(place.thread)) topics.spoke(String(sent.message_id), place.thread)
      return { message: MessageId.make(String(sent.message_id)) }
    })
})

// Inbound

/** Where a message landed: the owner's private chat, or a topic of the group (General carries none: nothing of ours). */
const whereOf = (s: Session, message: TgMessage): { readonly kind: "direct" } | { readonly kind: "topic"; readonly topic: string } | undefined => {
  if (message.chat.type === "private" && String(message.chat.id) === s.config.owner) return { kind: "direct" }
  if (String(message.chat.id) !== s.config.group) return undefined
  if (message.is_topic_message !== true || message.message_thread_id === undefined) return undefined
  return { kind: "topic", topic: String(message.message_thread_id) }
}

/** `/space` alone (or `/space@bot`): the wizard; `/space new …` stays the typed shortcut. */
const isWizardCommand = (text: string, s: Session) => {
  const match = /^\/space(?:@(\w+))?\s*$/i.exec(text.trim())
  return match !== null && (match[1] === undefined || match[1].toLowerCase() === (s.me.username ?? "").toLowerCase())
}

const stateIcon: Record<string, string> = { working: "⏳", done: "✅", blocked: "⚠️", idle: "💤", error: "❌", gone: "⏹" }

const attachments = (message: TgMessage) =>
  Effect.gen(function*() {
    const found: Array<{ ref: FileRef; name: string; voice?: boolean }> = []
    const photo = message.photo?.at(-1) // the largest size
    if (photo !== undefined) found.push({ ref: photo, name: `photo-${message.message_id}.jpg` })
    for (const [kind, ref] of [["document", message.document], ["video", message.video], ["audio", message.audio], ["animation", message.animation]] as const) {
      if (ref !== undefined) found.push({ ref, name: ref.file_name ?? `${kind}-${message.message_id}` })
    }
    // Recordings of the owner speaking: the bridge transcribes them.
    if (message.voice !== undefined) {
      found.push({ ref: { mime_type: "audio/ogg", ...message.voice }, name: `voice-${message.message_id}.ogg`, voice: true })
    }
    if (message.video_note !== undefined) {
      found.push({ ref: { mime_type: "video/mp4", ...message.video_note }, name: `video_note-${message.message_id}.mp4`, voice: true })
    }
    const out: Array<Attachment> = []
    for (const { ref, name, voice } of found) {
      const size = ref.file_size ?? 0
      if (size > maxDownload) {
        // Too big for a bot to download; the bridge refuses it by size.
        out.push({ name, url: "https://api.telegram.org/too-large", size, ...(voice === true ? { kind: "voice" as const } : {}) })
        continue
      }
      const file = yield* telegram<{ file_path?: string }>("getFile", { file_id: ref.file_id })
      if (file.file_path === undefined) continue
      out.push({
        name,
        url: `${apiBase}/file/bot${token}/${file.file_path}`,
        size,
        ...(ref.mime_type === undefined ? {} : { contentType: ref.mime_type }),
        ...(voice === true ? { kind: "voice" as const } : {})
      })
    }
    return out
  })

const run = Effect.gen(function*() {
  const peer = yield* Peer.make({
    transport: StdioTransport.make(),
    outgoing: AdapterToBridge,
    incoming: BridgeToAdapter,
    handlers
  })

  const replyIn = (s: Session, topic: string, to: number, text: string, actions?: ReadonlyArray<Action>, links?: ReadonlyArray<Wizard.Link>) =>
    sendText({
      chat_id: s.config.group,
      message_thread_id: Number(topic),
      reply_parameters: { message_id: to, allow_sending_without_reply: true },
      ...(actions === undefined && links === undefined ? {} : { reply_markup: keyboard(actions ?? [], links) })
    }, text).pipe(Effect.asVoid)

  /** The machine's settings, from the bridge; none if it cannot say (an older bridge). */
  const settingsNow = peer.request("settings.get", {}).pipe(
    Effect.map((answer): ReadonlyArray<Setting> => answer.settings),
    Effect.catch((error) => Effect.logWarning(`settings.get: ${error.message}`).pipe(Effect.as([] as ReadonlyArray<Setting>)))
  )
  const settingOf = (key: string) => settingsNow.pipe(Effect.map((all) => all.find((one) => one.key === key)?.value))

  /** The folder picker's start (the `folders` setting) as a real path inside home, else home. */
  const foldersRoot = settingOf("folders").pipe(
    Effect.map((value) => value === undefined ? undefined : Wizard.insideHome(value.replace(/^~(?=\/|$)/, homedir()), homedir(), true))
  )

  /** The owner made a topic: a new space named after it, with one agent tab; what they write meanwhile is its task. */
  const topicCreated = (s: Session, topic: string, name: string) =>
    topics.rooms.has(topic) ? Effect.void : Effect.sync(() => newTopics.set(topic, { texts: [], voice: [] })).pipe(
      // Registered before the next update is read, so the topic's first message waits for its space.
      Effect.andThen(makeSpace(s, topic, name).pipe(Effect.forkScoped)),
      Effect.asVoid
    )

  const makeSpace = (s: Session, topic: string, topicName: string) =>
    Effect.gen(function*() {
      yield* Effect.sleep(newTopicGrace)
      const early = newTopics.get(topic)
      const task = (early?.texts ?? []).join("\n\n").trim()
      const voice = early?.voice ?? []
      const { agent, rest } = agentFor(s.agents, topicName)
      const name = rest || topicName
      claimed = { topic, name }
      const made = yield* peer.request("space.create", {
        name,
        ...(agent === undefined ? {} : { agent: agent.name }),
        ...(agent === undefined || task === "" ? {} : { task }),
        ...(agent === undefined || voice.length === 0 ? {} : { voice })
      }).pipe(Effect.result)
      claimed = undefined
      newTopics.delete(topic)
      if (made._tag === "Failure") {
        yield* sendText({ chat_id: s.config.group, message_thread_id: Number(topic) }, `⚠️ Cannot make a space for this topic: ${made.failure.message}`)
      } else {
        yield* Effect.logInfo(`topic ${name} (${topic}) is a new space`)
      }
    }).pipe(Effect.catchCause((cause) => Effect.logError(cause)))

  const topicLink = (s: Session, topic: string) => `https://t.me/c/${s.config.group.replace(/^-100/, "")}/${topic}`

  /**
   * A new agent tab in a space (`room`: its topic, or its room with a topic
   * per tab, where the tab gets its own topic at once); what to tell the
   * owner, and the new tab's topic when it has one.
   */
  const openTab = (s: Session, room: string, name: string, task: string, wanted?: AgentInfo) =>
    Effect.gen(function*() {
      const agent = wanted ?? s.agents[0]
      if (agent === undefined) return { text: "No agents in the config." }
      // As the bridge will name it (`✳️ claude`), so its first sync renames nothing.
      const label = `${agent.emoji} ${name || agent.name}`
      const own = mode === "tab"
      const thread = own ? yield* createTabTopic(s, room, label) : topics.add(room, label)
      if (!own) topics.address(room, thread)
      yield* peer.notify("thread.created", {
        room: RoomId.make(room),
        thread: ThreadId.make(thread),
        name,
        agent: agent.name,
        ...(task === "" ? {} : { task })
      })
      return own
        ? { text: `${agent.emoji} ${agent.name} is starting in a new topic **${topics.tabTopics.get(thread)?.name ?? label}**.`, topic: thread }
        : { text: `${agent.emoji} ${agent.name} is starting in a new tab${name === "" ? "" : ` **${name}**`}; your next message here goes to it.` }
    })

  /** Closes a tab (its agent ends). Its own topic stays until the bridge's next sync deletes or archives it (`closed`). */
  const closeTab = (thread: string) =>
    Effect.gen(function*() {
      if (topics.tabTopics.has(thread)) return yield* peer.notify("thread.deleted", { thread: ThreadId.make(thread), archive: true })
      topics.forget(thread)
      yield* peer.notify("thread.deleted", { thread: ThreadId.make(thread) })
    })

  /** The space a topic belongs to: the space's own topic, or (topic per tab) the room of the tab's topic. */
  const spaceOf = (topic: string) => (mode === "tab" ? topics.tabTopic(topic)?.room : topics.rooms.has(topic) ? topic : undefined)

  /** "Which space?" buttons, one per space (topic per tab), under `tg:<verb>:<key>:<room>`. */
  const spaceChoices = (verb: string, key: string): Array<Action> =>
    [...topics.spaces].slice(0, maxActions).map(([room, name]) => ({ id: ActionId.make(`${ownAction}${verb}:${key}:${room}`), label: name }))

  /** Topic per tab: the owner made a topic; it becomes a tab of the space they pick. */
  const topicMade = (s: Session, topic: string, name: string) =>
    Effect.gen(function*() {
      if (topics.tabTopics.has(topic) || picking.has(topic)) return
      const base = { chat_id: s.config.group, message_thread_id: Number(topic) }
      if (topics.spaces.size === 0) return yield* sendText(base, "No spaces yet: send /space in General to make one.").pipe(Effect.asVoid)
      picking.set(topic, { name, messages: [] })
      yield* sendText({ ...base, reply_markup: keyboard(spaceChoices("in", topic)) }, "Which space? This topic becomes a new tab there.")
    })

  /** Topic per tab: a new tab asked for in General: its space first. */
  const askSpaceInGeneral = (s: Session, message: TgMessage, name: string, task: string, agent?: AgentInfo) =>
    Effect.gen(function*() {
      const reply = { chat_id: s.config.group, reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } }
      if (topics.spaces.size === 0) return yield* sendText(reply, "No spaces yet: /space makes one.").pipe(Effect.asVoid)
      const key = (nextWizard++).toString(36)
      generalTabs.set(key, { name, task, ...(agent === undefined ? {} : { agent }) })
      if (generalTabs.size > 50) generalTabs.delete(generalTabs.keys().next().value!)
      yield* sendText({ ...reply, reply_markup: keyboard(spaceChoices("nt", key)) }, "Which space? A new tab there gets this as its task.")
    })

  // Wizards

  /**
   * What the wizards see. With a topic per tab, a space's "topic" is its room
   * (its link opens its first tab's topic), and the current tab is the topic
   * the wizard was opened in (`from`).
   */
  const wizardContext = (s: Session, root?: string, from?: string): Wizard.Context => {
    const shared = { home: homedir(), agents: s.agents, ...(root === undefined ? {} : { root }), now: Date.now() }
    const tabOf = (thread: string, tab: { readonly label: string; readonly state?: string }) => ({
      thread,
      label: tab.label,
      ...(tab.state === undefined ? {} : { state: tab.state })
    })
    if (mode === "tab") {
      return {
        ...shared,
        spaces: [...topics.spaces].map(([room, name]) => ({ topic: room, name, tabs: topics.tabsIn(room).map(([thread, tab]) => tabOf(thread, tab)) })),
        link: (id) => {
          const topic = isSpaceRoom(id) ? topics.tabsIn(id)[0]?.[0] : id
          return topic === undefined ? undefined : topicLink(s, topic)
        },
        current: (room) => (from !== undefined && topics.tabTopic(from)?.room === room ? from : topics.tabsIn(room)[0]?.[0])
      }
    }
    return {
      ...shared,
      spaces: [...topics.rooms].map(([topic, name]) => ({ topic, name, tabs: topics.in(topic).map(([thread, tab]) => tabOf(thread, tab)) })),
      link: (topic) => topicLink(s, topic),
      current: (topic) => topics.route(topic)
    }
  }
  const fromOf = (open: OpenWizard) => (open.base.message_thread_id === undefined ? undefined : String(open.base.message_thread_id))

  const showWizard = (s: Session, open: OpenWizard) => {
    const shown = Wizard.view(open.wizard, wizardContext(s, open.root, fromOf(open)))
    return edit({ chat_id: open.base.chat_id, message_id: open.message }, shown.text, shown.actions, shown.links)
  }

  /** Ends a wizard: its ForceReply prompt goes, and it waits for nothing more. */
  const forgetWizard = (key: string, open: OpenWizard) =>
    Effect.gen(function*() {
      if (wizards.get(key) === open) wizards.delete(key)
      if (open.prompt !== undefined) {
        yield* telegram("deleteMessage", { chat_id: open.base.chat_id, message_id: open.prompt }).pipe(Effect.ignore)
        delete open.prompt
      }
    })

  /** `/space` (or `/tab` in a space's topic) without arguments: one message, edited step by step. */
  const startWizard = (s: Session, message: TgMessage, where: { readonly here?: string; readonly tabs?: string } = {}) =>
    Effect.gen(function*() {
      const key = chatKey(message)
      const old = wizards.get(key)
      if (old !== undefined) {
        // One wizard per chat: the old one stops.
        yield* forgetWizard(key, old)
        old.wizard = { ...old.wizard, step: { kind: "cancelled" } }
        yield* showWizard(s, old).pipe(Effect.ignore)
      }
      const wizard = Wizard.start((nextWizard++).toString(36), Date.now(), where)
      const base: Record<string, unknown> = {
        chat_id: message.chat.id,
        ...(message.is_topic_message === true && message.message_thread_id !== undefined ? { message_thread_id: message.message_thread_id } : {})
      }
      const root = yield* foldersRoot
      const shown = Wizard.view(wizard, wizardContext(s, root, base.message_thread_id === undefined ? undefined : String(base.message_thread_id)))
      const sent = yield* sendText({ ...base, reply_markup: keyboard(shown.actions, shown.links) }, shown.text)
      wizards.set(key, { wizard, base, message: sent.message_id, ...(root === undefined ? {} : { root }) })
    })

  /** Where a new space is: its topic, or (topic per tab) its first tab's. */
  const createdTopic = (made: { readonly room?: string; readonly thread?: string }) => (mode === "tab" ? made.thread : made.room)

  /** Applies a wizard's step: shows it, then carries out its effect. */
  const advance = (s: Session, key: string, open: OpenWizard, outcome: ReturnType<typeof Wizard.press>) =>
    Effect.gen(function*() {
      open.wizard = outcome.wizard
      const effect = outcome.effect
      if (open.prompt !== undefined && effect?.kind !== "ask") {
        yield* telegram("deleteMessage", { chat_id: open.base.chat_id, message_id: open.prompt }).pipe(Effect.ignore)
        delete open.prompt
      }
      yield* showWizard(s, open)
      if (effect?.kind === "ask") {
        if (open.prompt !== undefined) yield* telegram("deleteMessage", { chat_id: open.base.chat_id, message_id: open.prompt }).pipe(Effect.ignore)
        const prompt = yield* telegram<TgMessage>("sendMessage", {
          ...open.base,
          text: effect.prompt,
          reply_markup: { force_reply: true, selective: true, input_field_placeholder: effect.prompt.slice(0, 64) }
        })
        open.prompt = prompt.message_id
      } else if (effect?.kind === "create") {
        const agent = s.agents.find((one) => one.name === effect.agent) ?? s.agents[0]
        if (effect.make) {
          // "🆕 New folder…": ~/<typed>, sanitized by the wizard (one plain folder in home).
          yield* Effect.try({ try: () => mkdirSync(effect.folder, { recursive: true }), catch: (error) => rpcError(ErrorCode.InternalError, String(error)) })
        }
        const made = yield* peer.request("space.create", {
          name: effect.name,
          folder: effect.folder,
          // No task: the agent starts idle, and the owner writes to it in the new topic.
          ...(agent === undefined ? {} : { agent: agent.name })
        }).pipe(Effect.result)
        if (made._tag === "Failure") {
          open.wizard = { ...open.wizard, step: { kind: "said", text: `⚠️ Cannot make **${effect.name}**: ${made.failure.message}` } }
        } else {
          const folder = Wizard.shown(effect.folder, homedir())
          open.wizard = {
            ...open.wizard,
            step: { kind: "created", name: effect.name, folder, ...(createdTopic(made.success) === undefined ? {} : { topic: createdTopic(made.success)! }) }
          }
          yield* Effect.logInfo(`wizard made space ${effect.name}`)
        }
        yield* showWizard(s, open)
      } else if (effect?.kind === "closeSpace") {
        yield* closeSpace(s, effect.topic)
      } else if (effect?.kind === "newTab") {
        const opened = yield* openTab(s, effect.topic, "", "", s.agents.find((one) => one.name === effect.agent))
        open.wizard = { ...open.wizard, step: { kind: "said", text: opened.text, topic: opened.topic ?? effect.topic } }
        yield* showWizard(s, open)
      } else if (effect?.kind === "closeTab") {
        yield* closeTab(effect.thread)
      }
      if (Wizard.finished(open.wizard.step)) yield* forgetWizard(key, open)
    })

  /** A wizard's button. */
  const wizardPressed = (s: Session, message: TgMessage, data: string) =>
    Effect.gen(function*() {
      const [, id = "", action = ""] = wizardAction.exec(data) ?? []
      const key = chatKey(message)
      const open = wizards.get(key)
      if (open === undefined || open.wizard.id !== id || open.message !== message.message_id) {
        // A wizard that is over (expired, replaced, or before a restart): its buttons go.
        return yield* edit({ chat_id: message.chat.id, message_id: message.message_id }, "⌛ This expired; send /space again.", [])
      }
      yield* advance(s, key, open, Wizard.press(open.wizard, action, wizardContext(s, open.root, fromOf(open))))
    })

  /** The owner's message, when a wizard in its chat waits for a typed answer: true if it took it. */
  const wizardTyped = (s: Session, message: TgMessage, text: string) =>
    Effect.gen(function*() {
      const key = chatKey(message)
      const open = wizards.get(key)
      if (open === undefined || !Wizard.waitsForText(open.wizard)) return false
      // In a space's topic, only a reply to the prompt: the rest goes to the agents.
      if (open.base.message_thread_id !== undefined && message.reply_to_message?.message_id !== open.prompt) return false
      if (Date.now() > open.wizard.expires) {
        // Too late: the message is handled as if there were no wizard.
        open.wizard = { ...open.wizard, step: { kind: "expired" } }
        yield* showWizard(s, open).pipe(Effect.ignore)
        yield* forgetWizard(key, open)
        return false
      }
      yield* advance(s, key, open, Wizard.typed(open.wizard, text, wizardContext(s, open.root, fromOf(open))))
      yield* telegram("deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).pipe(Effect.ignore)
      return true
    })

  // /settings

  const showSettings = (open: OpenSettings) => {
    const shown = SettingsWizard.view(open.state)
    return edit({ chat_id: open.base.chat_id, message_id: open.message }, shown.text, shown.actions)
  }

  const dropSettingsPrompt = (open: OpenSettings) =>
    Effect.gen(function*() {
      if (open.prompt === undefined) return
      yield* telegram("deleteMessage", { chat_id: open.base.chat_id, message_id: open.prompt }).pipe(Effect.ignore)
      delete open.prompt
    })

  /** `/settings` in the private chat or General: one message, edited step by step. */
  const startSettings = (message: TgMessage) =>
    Effect.gen(function*() {
      const key = chatKey(message)
      const old = settingsOpen.get(key)
      if (old !== undefined) {
        settingsOpen.delete(key)
        yield* dropSettingsPrompt(old)
        old.state = { ...old.state, step: { kind: "closed" } }
        yield* showSettings(old).pipe(Effect.ignore)
      }
      const settings = yield* settingsNow
      if (settings.length === 0) {
        return yield* sendText({ chat_id: message.chat.id }, "⚠️ The bridge did not send its settings; is it up to date?").pipe(Effect.asVoid)
      }
      const state = SettingsWizard.start((nextWizard++).toString(36), Date.now(), settings)
      const base: Record<string, unknown> = { chat_id: message.chat.id }
      const shown = SettingsWizard.view(state)
      const sent = yield* sendText({ ...base, reply_markup: keyboard(shown.actions) }, shown.text)
      settingsOpen.set(key, { state, base, message: sent.message_id })
    })

  /** Shows a step, then asks for a typed value or sends a change to the bridge. */
  const advanceSettings = (key: string, open: OpenSettings, outcome: SettingsWizard.Outcome) =>
    Effect.gen(function*() {
      open.state = outcome.state
      const effect = outcome.effect
      if (effect?.kind !== "ask") yield* dropSettingsPrompt(open)
      if (effect?.kind === "set") {
        const answer = yield* peer.request("settings.set", { key: effect.key, ...(effect.value === undefined ? {} : { value: effect.value }) }).pipe(
          Effect.map((result) => ({ settings: result.settings })),
          Effect.catch((error) => Effect.succeed({ problem: error.message }))
        )
        open.state = SettingsWizard.applied(open.state, effect.key, answer)
        const topicsNow = "settings" in answer ? answer.settings.find((one) => one.key === "topics")?.value : undefined
        if (effect.key === "topics" && topicsNow !== undefined && topicsNow !== mode) {
          // The topics are laid out again by a fresh start: the bridge restarts the adapter and syncs.
          restartWanted = true
          yield* Effect.logInfo(`topics: one per ${topicsNow} from now on; restarting to move the topics`)
          yield* sendText({ chat_id: open.base.chat_id }, topicsNow === "tab"
            ? "Moving to a topic per tab: each tab gets its own topic, then the spaces' topics are deleted."
            : "Moving to a topic per space: each space gets a topic with its tabs inside, then the tabs' topics are deleted.").pipe(Effect.ignore)
        }
      }
      yield* showSettings(open)
      if (effect?.kind === "ask") {
        yield* dropSettingsPrompt(open)
        const prompt = yield* telegram<TgMessage>("sendMessage", {
          ...open.base,
          text: effect.prompt,
          reply_markup: { force_reply: true, selective: true, input_field_placeholder: effect.prompt.slice(0, 64) }
        })
        open.prompt = prompt.message_id
      }
      if (SettingsWizard.finished(open.state.step) && settingsOpen.get(key) === open) settingsOpen.delete(key)
    })

  const settingsPressed = (message: TgMessage, data: string) =>
    Effect.gen(function*() {
      const [, id = "", action = ""] = settingsAction.exec(data) ?? []
      const key = chatKey(message)
      const open = settingsOpen.get(key)
      if (open === undefined || open.state.id !== id || open.message !== message.message_id) {
        return yield* edit({ chat_id: message.chat.id, message_id: message.message_id }, "⌛ This expired; send /settings again.", [])
      }
      yield* advanceSettings(key, open, SettingsWizard.press(open.state, action, Date.now()))
    })

  /** A typed value for /settings: true if it took the message. */
  const settingsTyped = (message: TgMessage, text: string) =>
    Effect.gen(function*() {
      const key = chatKey(message)
      const open = settingsOpen.get(key)
      if (open === undefined || !SettingsWizard.waitsForText(open.state)) return false
      yield* advanceSettings(key, open, SettingsWizard.typed(open.state, text, Date.now()))
      yield* telegram("deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).pipe(Effect.ignore)
      return true
    })

  /** `/settings` inside a topic: the tab's mode is `/mode`; the machine's settings live in the private chat. */
  const settingsHint = (s: Session, topic: string, to: number) =>
    replyIn(
      s,
      topic,
      to,
      "Here, `/mode` shows and switches this tab's mode (Claude tabs only). This machine's settings (acknowledgement, mode and model of new Claude tabs, folders, topics, closed tabs, background task notices) are in the private chat:",
      [],
      s.me.username === undefined ? [] : [{ label: "⚙️ Open settings", url: `https://t.me/${s.me.username}?start=settings` }]
    )

  /**
   * `/tab new [name] [task]`, `/tab close`, `/tabs` in a space's topic (or,
   * with a topic per tab, a tab's topic: a new tab is a sibling in the same
   * space, with its own topic); `/tab` alone opens the wizard.
   */
  const tabCommand = (s: Session, topic: string, message: TgMessage, command: string, sub: string, rest: string) =>
    Effect.gen(function*() {
      const reply = (text: string, actions?: ReadonlyArray<Action>, links?: ReadonlyArray<Wizard.Link>) =>
        replyIn(s, topic, message.message_id, text, actions, links)
      const room = spaceOf(topic)
      if (room === undefined) return yield* reply(mode === "tab" ? "Use /tab in a tab's topic." : "Use /tab in a space's topic.")
      const current = mode === "tab" ? topic : topics.route(topic)
      if (command === "tab" && sub === "") return yield* startWizard(s, message, { tabs: room })
      if (command === "tabs" || sub === "list") {
        const state = (tab: { readonly state?: string }) => `${stateIcon[tab.state ?? ""] ?? ""} ${tab.state ?? "starting"}`.trim()
        if (mode === "tab") {
          // Each tab's name opens its topic.
          const lines = topics.tabsIn(room).map(([id, tab]) => `${id === current ? "→ " : "• "}[${tab.label}](${topicLink(s, id)}) — ${state(tab)}`)
          return yield* reply([`**${topics.spaces.get(room)}**`, ...lines].join("\n"))
        }
        const tabs = topics.in(topic)
        if (tabs.length === 0) return yield* reply("No tabs here. /tab new opens one.")
        const lines = tabs.map(([id, tab]) => `${id === current ? "→ " : "• "}**${tab.label}** — ${state(tab)}`)
        return yield* reply([`**${topics.rooms.get(topic)}**`, ...lines, "", "Reply to a tab's message to talk to it; → gets the rest."].join("\n"))
      }
      if (sub === "new") {
        const { agent, rest: words } = agentFor(s.agents, rest)
        const [name = "", ...task] = words.split(/\s+/)
        const opened = yield* openTab(s, room, name, task.join(" "), agent)
        return yield* reply(opened.text, [], opened.topic === undefined ? [] : [{ label: "💬 Open", url: topicLink(s, opened.topic) }])
      }
      if (sub === "close") {
        const label = current === undefined ? undefined : mode === "tab" ? topics.tabTopic(current)?.label : topics.tabs.get(current)?.label
        if (current === undefined || label === undefined) return yield* reply("No tab here to close.")
        return yield* reply(`Close **${label}**? Its agent ends.`, [
          { id: ActionId.make(`${ownAction}closetab:${current}`), label: "Close it", style: "danger" },
          { id: ActionId.make(`${ownAction}keep`), label: "Keep it" }
        ])
      }
      return yield* reply("/tab new [name] [task] · /tab close · /tabs")
    })

  /**
   * Closing a space's topic closes the space, once confirmed (Keep reopens the
   * topic); closing a tab's own topic, that tab.
   */
  const topicClosed = (s: Session, topic: string) =>
    Effect.gen(function*() {
      const tab = mode === "tab" ? topics.tabTopic(topic) : undefined
      if (tab !== undefined) {
        return yield* sendText({
          chat_id: s.config.group,
          message_thread_id: Number(topic),
          reply_markup: keyboard([
            { id: ActionId.make(`${ownAction}closetab:${topic}`), label: "Close the tab", style: "danger" },
            { id: ActionId.make(`${ownAction}keepspace:${topic}`), label: "Keep it" }
          ])
        }, `Close the tab **${tab.label}**? Its agent ends.`).pipe(Effect.asVoid)
      }
      const name = topics.rooms.get(topic)
      if (name === undefined) return // not a space's topic
      const tabs = topics.in(topic).length
      yield* sendText({
        chat_id: s.config.group,
        message_thread_id: Number(topic),
        reply_markup: keyboard([
          { id: ActionId.make(`${ownAction}closespace:${topic}`), label: "Close the space", style: "danger" },
          { id: ActionId.make(`${ownAction}keepspace:${topic}`), label: "Keep it" }
        ])
      }, `Close the space **${name}**${tabs === 0 ? "" : ` and end its ${tabs === 1 ? "tab" : `${tabs} tabs`}`}?`)
    })

  /**
   * Closes a topic's space: the bridge ends its agents and removes it from
   * herdr, and its next sync deletes the topic (`room.delete`). Deleting the
   * topic here first would race a sync already queued, which would make the
   * topic again.
   */
  const closeSpace = (_s: Session, room: string) =>
    Effect.gen(function*() {
      yield* Effect.logInfo(`closing the space ${topics.rooms.get(room) ?? topics.spaces.get(room)} (${room})`)
      yield* peer.notify("room.deleted", { room: RoomId.make(room) })
    })

  /** `/exit` in a space's topic: closes the space; with several tabs, after a confirm that lists them. */
  const exitCommand = (s: Session, topic: string | undefined, reply: (text: string, actions?: ReadonlyArray<Action>) => Effect.Effect<void, Peer.RpcError>) =>
    Effect.gen(function*() {
      const plan = exitPlan(topics, topic, mode)
      switch (plan._tag) {
        case "hint":
          return yield* reply(exitHint(mode))
        case "close":
          return yield* closeSpace(s, plan.room)
        case "confirm":
          return yield* reply(
            [`Close the space **${plan.name}** and end its ${plan.labels.length} tabs?`, ...plan.labels.map((label) => `• ${label}`)].join("\n"),
            [
              { id: ActionId.make(`${ownAction}closespace:${plan.room}`), label: "Close the space", style: "danger" },
              { id: ActionId.make(`${ownAction}keep`), label: "Keep it" }
            ]
          )
      }
    })

  /** The adapter's own buttons. */
  const ownPressed = (s: Session, message: TgMessage, action: string) =>
    Effect.gen(function*() {
      const done = (text: string, links?: ReadonlyArray<Wizard.Link>) => edit({ chat_id: s.config.group, message_id: message.message_id }, text, [], links)
      const [, verb = "", arg = ""] = /^tg:(\w+):?(.*)$/.exec(action) ?? []
      switch (verb) {
        case "closetab": {
          const tab = topics.tabTopic(arg) ?? topics.tabs.get(arg)
          if (tab === undefined) return yield* done("That tab is gone already.")
          yield* closeTab(arg)
          return yield* done(topics.tabTopics.has(arg) ? `Closed **${tab.label}**; this topic is kept closed for a week.` : `Closed **${tab.label}**.`)
        }
        case "keep":
          return yield* done("Kept.")
        case "closespace": {
          if (!topics.rooms.has(arg) && !topics.spaces.has(arg)) return yield* done("That space is gone already.")
          return yield* closeSpace(s, arg)
        }
        case "in": {
          // A topic the owner made becomes a tab of the space picked; what they wrote meanwhile follows.
          const [, topic = "", room = ""] = /^(\d+):(.+)$/.exec(arg) ?? []
          const waiting = picking.get(topic)
          const space = topics.spaces.get(room)
          const { agent, rest } = agentFor(s.agents, waiting?.name ?? "")
          if (waiting === undefined || space === undefined || agent === undefined) return yield* done("⌛ This expired.")
          picking.delete(topic)
          const name = rest || waiting.name
          const label = `${agent.emoji}${name}`
          topics.tabTopics.set(topic, { room, label })
          yield* done(`Which space? → **${space}**`)
          yield* peer.notify("thread.created", { room: RoomId.make(room), thread: ThreadId.make(topic), name, agent: agent.name })
          yield* Effect.logInfo(`topic ${topic} is a new tab in ${space}`)
          for (const early of waiting.messages) yield* onMessage(s, early)
          return
        }
        case "nt": {
          // A tab asked for in General, its space picked.
          const [, key = "", room = ""] = /^(\w+):(.+)$/.exec(arg) ?? []
          const wanted = generalTabs.get(key)
          if (wanted === undefined || !topics.spaces.has(room)) return yield* done("⌛ This expired.")
          generalTabs.delete(key)
          const opened = yield* openTab(s, room, wanted.name, wanted.task, wanted.agent)
          return yield* done(opened.text, opened.topic === undefined ? [] : [{ label: "💬 Open", url: topicLink(s, opened.topic) }])
        }
        case "keepspace":
          yield* telegram("reopenForumTopic", { chat_id: s.config.group, message_thread_id: Number(arg) }).pipe(Effect.ignore)
          return yield* done("Kept open.")
      }
    })

  const tabHint = () => (mode === "tab" ? "Use /tab inside a tab's topic (here: /tab new [name] [task])." : "Use /tab inside a space's topic.")

  /**
   * A command in the group's General topic (no space there): `/space new`,
   * `/status`… as in the private chat, answered in General; `/exit` and `/tab`
   * get a hint.
   */
  const generalCommand = (s: Session, message: TgMessage, text: string, own: ReturnType<typeof ownCommand>) =>
    Effect.gen(function*() {
      const reply = (answer: string) =>
        sendText({ chat_id: s.config.group, reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } }, answer).pipe(
          Effect.asVoid
        )
      if (own?.name === "settings") return yield* startSettings(message)
      if (mode === "tab" && own?.name === "tab" && own.sub === "new") {
        const { agent, rest } = agentFor(s.agents, own.rest)
        const [name = "", ...task] = rest.split(/\s+/)
        return yield* askSpaceInGeneral(s, message, name, task.join(" "), agent)
      }
      if (own !== undefined) {
        return yield* reply(own.name === "help" ? helpText(s.commands, "elsewhere", mode) : own.name === "exit" ? exitHint(mode) : tabHint())
      }
      if (isWizardCommand(text, s)) return yield* startWizard(s, message)
      const parsed = parseCommand(text, s.commands, s.me.username ?? "")
      if (parsed._tag === "usage") return yield* reply(parsed.text)
      if (parsed._tag !== "command") return
      const answer = yield* peer.request("command.invoked", { place: { kind: "direct" }, command: parsed.command, args: parsed.args }).pipe(
        Effect.catch((error) => Effect.succeed({ text: `⚠️ ${error.message}` }))
      )
      yield* sendText({
        chat_id: s.config.group,
        reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
        ...("actions" in answer && answer.actions !== undefined ? { reply_markup: keyboard(answer.actions) } : {})
      }, answer.text)
    })

  const onMessage = (s: Session, message: TgMessage) =>
    Effect.gen(function*() {
      if (message.from === undefined || message.from.is_bot || String(message.from.id) !== s.config.owner) return
      const inGroup = String(message.chat.id) === s.config.group
      const topicId = message.message_thread_id === undefined ? undefined : String(message.message_thread_id)
      if (inGroup && topicId !== undefined) {
        if (message.forum_topic_created !== undefined) {
          return yield* mode === "tab" ? topicMade(s, topicId, message.forum_topic_created.name) : topicCreated(s, topicId, message.forum_topic_created.name)
        }
        if (message.forum_topic_edited !== undefined) {
          // The next sync puts herdr's name back.
          topics.rooms.delete(topicId)
          const tab = topics.tabTopics.get(topicId)
          if (tab !== undefined) delete tab.name
          return
        }
        if (message.forum_topic_closed !== undefined) return yield* topicClosed(s, topicId)
      }
      // `//exit` → `/exit` for the agent, before anything else looks at it (Telegram marks no command in it).
      const passthrough = message.text !== undefined && /^\/\/[^/\s]/.test(message.text)
      const isCommand = !passthrough && message.text !== undefined && message.entities?.[0]?.type === "bot_command" &&
        message.entities[0].offset === 0
      // `/x@this_bot` is `/x`; a command for another bot is not ours (nor its agents').
      const bare = isCommand ? withoutBotName(message.text!, s.me.username ?? "") : undefined
      if (isCommand && bare === undefined) return
      const text = passthrough ? message.text!.slice(1) : (bare ?? message.text ?? message.caption ?? "")
      const own = isCommand ? ownCommand(text, s.me.username ?? "") : undefined
      // A wizard's typed answer (its name, a setting): never a command, never forwarded.
      if (!isCommand && !passthrough && message.text !== undefined) {
        if (yield* wizardTyped(s, message, text)) return
        if (!inGroup || message.is_topic_message !== true) {
          if (yield* settingsTyped(message, text)) return
        }
      }
      if (inGroup && isCommand && message.is_topic_message !== true) return yield* generalCommand(s, message, text, own)
      // Topic per tab: a task written in General asks for its space, then opens a tab with its own topic.
      if (mode === "tab" && inGroup && message.is_topic_message !== true && !isCommand && text.trim() !== "") {
        return yield* askSpaceInGeneral(s, message, "", text)
      }
      const where = whereOf(s, message)
      if (where === undefined) return
      // 👀 only when the `ack` setting asks for reactions (its other modes start from the agent's turn).
      const seen = () =>
        settingOf("ack").pipe(
          Effect.flatMap((ack) =>
            ack !== "reaction" ? Effect.void : telegram("setMessageReaction", {
              chat_id: s.config.group,
              message_id: message.message_id,
              reaction: [{ type: "emoji", emoji: "👀" }]
            })
          ),
          Effect.ignore
        )

      const waiting = where.kind === "topic" ? picking.get(where.topic) : undefined
      if (waiting !== undefined && !isCommand) {
        // Its space is being picked: the tab gets it once it exists.
        waiting.messages.push(message)
        return yield* seen()
      }
      const early = where.kind === "topic" ? newTopics.get(where.topic) : undefined
      if (early !== undefined && !isCommand) {
        // The topic's space is not made yet: this becomes its agent's first task.
        if (text.trim() !== "") early.texts.push(text)
        if (message.voice !== undefined || message.video_note !== undefined) {
          const found = yield* attachments(message).pipe(
            Effect.catch((error) => Effect.logWarning(`cannot fetch a voice note: ${error.message}`).pipe(Effect.as([] as Array<Attachment>)))
          )
          for (const attachment of found.filter((a) => a.kind === "voice")) {
            early.voice.push({ message: MessageId.make(String(message.message_id)), attachment })
          }
        }
        return yield* seen()
      }
      if (own !== undefined) {
        // Never forwarded to an agent.
        if (own.name === "settings") return where.kind === "direct" ? yield* startSettings(message) : yield* settingsHint(s, where.topic, message.message_id)
        if (where.kind === "direct") {
          const hint = own.name === "help" ? helpText(s.commands, "elsewhere", mode) : own.name === "exit" ? exitHint(mode) : tabHint()
          return yield* sendText({ chat_id: s.config.owner, reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } }, hint).pipe(Effect.asVoid)
        }
        if (own.name === "help") {
          return yield* replyIn(s, where.topic, message.message_id, helpText(s.commands, spaceOf(where.topic) === undefined ? "elsewhere" : "topic", mode))
        }
        if (own.name === "exit") {
          return yield* exitCommand(s, where.topic, (answer, actions) => replyIn(s, where.topic, message.message_id, answer, actions))
        }
        return yield* tabCommand(s, where.topic, message, own.name, own.sub, own.rest)
      }

      const replied = message.reply_to_message
      // In a topic, a message that replies to nothing points at the topic's first message.
      const replyTo = replied === undefined || replied.forum_topic_created !== undefined || replied.message_id === message.message_thread_id
        ? undefined
        : MessageId.make(String(replied.message_id))
      let place: Place
      if (where.kind === "direct") place = { kind: "direct" }
      else if (mode === "tab") {
        // The topic is the tab.
        if (topics.tabTopics.get(where.topic)?.archived === true && !isCommand) {
          return yield* replyIn(s, where.topic, message.message_id, "This tab is closed. /tab new opens another one in its space.")
        }
        place = { kind: "thread", thread: ThreadId.make(where.topic) }
      } else if (topics.rooms.has(where.topic)) {
        const tab = topics.route(where.topic, replyTo)
        if (tab === undefined && !isCommand) {
          return yield* replyIn(s, where.topic, message.message_id, "No tab in this space yet: /tab new opens one.")
        }
        place = { kind: "thread", thread: ThreadId.make(tab ?? where.topic) }
      } else place = { kind: "thread", thread: ThreadId.make(where.topic) } // not a space's topic: the bridge ignores it

      if (isCommand) {
        if (isWizardCommand(text, s)) {
          // In a space's topic, the menu offers to close this space first.
          const here = where.kind === "topic" ? spaceOf(where.topic) : undefined
          return yield* startWizard(s, message, here === undefined ? {} : { here })
        }
        const parsed = parseCommand(text, s.commands, s.me.username ?? "")
        const reply = (answer: string) =>
          sendText({ ...target(s, place), reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } }, answer)
        if (parsed._tag === "usage") return yield* reply(parsed.text).pipe(Effect.asVoid)
        if (parsed._tag === "command") {
          yield* telegram("sendChatAction", { ...target(s, place), action: "typing" }).pipe(Effect.ignore)
          const answer = yield* peer.request("command.invoked", { place, command: parsed.command, args: parsed.args }).pipe(
            Effect.catch((error) => Effect.succeed({ text: `⚠️ ${error.message}` }))
          )
          const actions = "actions" in answer ? answer.actions : undefined
          return yield* sendText({
            ...target(s, place),
            reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
            ...(actions === undefined ? {} : { reply_markup: keyboard(actions) })
          }, answer.text).pipe(Effect.asVoid)
        }
        // The "⚙️ Open settings" link from a topic arrives as `/start settings`.
        if (place.kind === "direct" && /^\/start\s+settings\b/i.test(text)) return yield* startSettings(message)
        // /start (and any other word) in the private chat: what you can do here.
        if (place.kind === "direct") return yield* reply(helpText(s.commands, "elsewhere", mode)).pipe(Effect.asVoid)
      }

      const files = yield* attachments(message)
      yield* peer.notify("message.received", {
        place,
        message: MessageId.make(String(message.message_id)),
        text,
        attachments: files,
        ...(replyTo === undefined ? {} : { replyTo })
      })
    })

  const onCallback = (s: Session, query: NonNullable<Update["callback_query"]>) =>
    Effect.gen(function*() {
      if (String(query.from.id) !== s.config.owner) {
        return yield* telegram("answerCallbackQuery", { callback_query_id: query.id, text: "This bot answers only its owner." })
      }
      yield* telegram("answerCallbackQuery", { callback_query_id: query.id }).pipe(Effect.ignore)
      const message = query.message
      const data = query.data === undefined ? undefined : (longActions.get(query.data) ?? query.data)
      if (message === undefined || data === undefined || data === "") return
      const inOurChats = String(message.chat.id) === s.config.group || String(message.chat.id) === s.config.owner
      if (data.startsWith("w:") && inOurChats) return yield* wizardPressed(s, message, data)
      if (data.startsWith("c:") && inOurChats) return yield* settingsPressed(message, data)
      // The adapter's own buttons live in the group (General included).
      if (data.startsWith(ownAction) && String(message.chat.id) === s.config.group) return yield* ownPressed(s, message, data)
      const where = whereOf(s, message)
      if (where === undefined) return
      // A button on a tab's message belongs to that tab.
      const speaker = topics.speaker(String(message.message_id))
      const place: Place = where.kind === "direct"
        ? { kind: "direct" }
        : { kind: "thread", thread: ThreadId.make(speaker ?? topics.route(where.topic) ?? where.topic) }
      yield* peer.notify("action.pressed", {
        place,
        message: MessageId.make(String(message.message_id)),
        action: ActionId.make(data)
      })
    })

  const poll = Effect.gen(function*() {
    let offset = 0
    while (true) {
      const s = session
      if (s === undefined) {
        yield* Effect.sleep("200 millis")
        continue
      }
      const updates = yield* Effect.tryPromise({
        try: (signal) => api<ReadonlyArray<Update>>("getUpdates", { offset, timeout: 25, allowed_updates: ["message", "callback_query"] }, signal),
        catch: (error) => error
      }).pipe(
        Effect.catch((error) => {
          const conflict = error instanceof TelegramError && error.code === 409
          return Effect.logWarning(
            conflict
              ? "another program is reading this bot's updates (a second herdr-link, or a webhook); retrying in 30 s"
              : `getUpdates: ${scrub(String(error instanceof Error ? error.message : error))}; retrying`
          ).pipe(Effect.andThen(Effect.sleep(conflict ? "30 seconds" : "5 seconds")), Effect.as([] as ReadonlyArray<Update>))
        })
      )
      for (const update of updates) {
        offset = update.update_id + 1
        const handled = update.message !== undefined
          ? onMessage(s, update.message)
          : update.callback_query !== undefined
          ? onCallback(s, update.callback_query)
          : Effect.void
        yield* handled.pipe(Effect.catchCause((cause) => Effect.logError(cause)))
      }
      if (restartWanted) {
        // Confirms the updates handled (the next process must not see them again), then exits for a restart.
        yield* Effect.tryPromise(() => api("getUpdates", { offset, timeout: 0, limit: 1 })).pipe(Effect.ignore)
        yield* Effect.logInfo("restarting for the new topics setting")
        yield* Effect.sync(() => process.exit(0))
      }
    }
  })
  yield* Effect.forkScoped(poll.pipe(Effect.retry(Schedule.spaced("5 seconds"))))

  // A topic the owner deleted: "renaming" it to its own name fails only then
  // (a live one answers TOPIC_NOT_MODIFIED). Its space then closes, as on Discord.
  const checkTopics = Effect.gen(function*() {
    const s = session
    if (s === undefined) return
    // Tabs' own topics (an archived one too: its deletion just ends its wait).
    for (const [topic, tab] of [...topics.tabTopics]) {
      if (tab.name === undefined) continue
      const gone = yield* telegram("editForumTopic", { chat_id: s.config.group, message_thread_id: Number(topic), name: tab.name }).pipe(
        Effect.as(false),
        Effect.catch((error) => Effect.succeed(topicGone.test(error.message)))
      )
      if (!gone || topics.tabTopics.get(topic) !== tab) continue
      topics.tabTopics.delete(topic)
      yield* Effect.logInfo(`topic ${tab.name} (${topic}) was deleted${tab.archived === true ? "" : "; closing its tab"}`)
      yield* peer.notify("thread.deleted", { thread: ThreadId.make(topic) })
    }
    for (const [topic, name] of [...topics.rooms]) {
      const gone = yield* telegram("editForumTopic", { chat_id: s.config.group, message_thread_id: Number(topic), name }).pipe(
        Effect.as(false),
        Effect.catch((error) => Effect.succeed(topicGone.test(error.message)))
      )
      if (!gone || topics.rooms.get(topic) !== name) continue
      topics.forgetTopic(topic)
      yield* Effect.logInfo(`topic ${name} (${topic}) was deleted; closing its space`)
      yield* peer.notify("room.deleted", { room: RoomId.make(topic) })
    }
  })
  yield* Effect.forkScoped(
    checkTopics.pipe(Effect.catchCause((cause) => Effect.logError(cause)), Effect.repeat(Schedule.spaced(topicCheckEvery)))
  )

  const closed = yield* peer.closed
  yield* Effect.logInfo(`bridge went away (${closed.message}); stopping`)
}).pipe(
  Effect.scoped,
  Effect.provide(Logger.layer([Logger.withConsoleError(Logger.formatSimple)]))
)

NodeRuntime.runMain(run)
