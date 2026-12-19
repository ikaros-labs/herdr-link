/**
 * `herdr-link telegram`: finds what the Telegram adapter's config section
 * needs. With TELEGRAM_TOKEN set (environment or `.env`), it reads the bot's
 * recent updates: the groups it is in (with topics on? an admin who can manage
 * topics?) and who wrote there, and prints the section to paste.
 *
 * It reads updates without confirming them, so a running bridge still gets
 * them. Don't run it while the Telegram adapter runs: one reader at a time.
 *
 * The checks are shared with `herdr-link setup` (`api`, `seen`, `checkGroup`).
 */
import * as Config from "./config.ts"
import { envFile } from "./paths.ts"
import { bad, note, ok } from "./prompt.ts"

export interface Chat {
  readonly id: number
  readonly type: string
  readonly title?: string
  readonly is_forum?: boolean
}
interface Message {
  readonly chat: Chat
  readonly from?: { readonly id: number; readonly is_bot: boolean; readonly first_name: string; readonly username?: string }
}

/** Telegram's server, or a local double for tests (`TELEGRAM_API_BASE`, as the adapter reads it). */
export const apiBase = () => (process.env.TELEGRAM_API_BASE ?? "https://api.telegram.org").replace(/\/+$/, "")

export class TelegramError extends Error {
  constructor(readonly method: string, readonly code: number, description: string) {
    super(`${method}: ${description}`)
  }
}

/** A Bot API client. Its errors never carry the token (the URL is not in them). */
export const api = (token: string) => async <A>(method: string, params: object = {}): Promise<A> => {
  let response: Response
  try {
    response = await fetch(`${apiBase()}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(20_000)
    })
  } catch (error) {
    throw new TelegramError(method, 0, `cannot reach ${apiBase()} (${(error as Error).name})`)
  }
  const body = await response.json().catch(() => ({ ok: false })) as { ok: boolean; result: A; description?: string; error_code?: number }
  if (!body.ok) throw new TelegramError(method, body.error_code ?? response.status, body.description ?? String(response.status))
  return body.result
}
export type Api = ReturnType<typeof api>

export interface Bot {
  readonly id: number
  readonly username: string
}

/** The groups the bot has seen and the people who wrote to it, from its pending updates. */
export const seen = async (call: Api) => {
  const updates = await call<ReadonlyArray<{ message?: Message; my_chat_member?: Message }>>("getUpdates", {
    allowed_updates: ["message", "my_chat_member"]
  }).catch((error: Error) => {
    if (error instanceof TelegramError && error.code === 409) {
      throw new Error("something else reads this bot's updates (a running herdr-link?): stop it and try again")
    }
    throw error
  })
  const groups = new Map<number, Chat>()
  const people = new Map<number, string>()
  for (const update of updates) {
    const message = update.message ?? update.my_chat_member
    if (message === undefined) continue
    if (message.chat.type === "supergroup" || message.chat.type === "group") groups.set(message.chat.id, message.chat)
    if (message.from !== undefined && !message.from.is_bot) {
      people.set(message.from.id, `${message.from.first_name}${message.from.username ? ` (@${message.from.username})` : ""}`)
    }
  }
  return { groups, people }
}

export type GroupProblem = "topics" | "admin"

/** What keeps the bot from running a group: Topics off, not an admin with Manage topics. */
export const checkGroup = async (call: Api, bot: Bot, group: Chat): Promise<ReadonlyArray<GroupProblem>> => {
  const member = await call<{ status: string; can_manage_topics?: boolean }>("getChatMember", {
    chat_id: group.id,
    user_id: bot.id
  }).catch(() => undefined)
  return [
    group.type === "supergroup" && group.is_forum === true ? undefined : "topics" as const,
    member?.status === "administrator" && member.can_manage_topics === true ? undefined : "admin" as const
  ].filter((p) => p !== undefined)
}

export const problemText: Record<GroupProblem, string> = {
  topics: "turn on Topics in the group's settings",
  admin: "make the bot an admin with Manage topics"
}

export const telegram = async () => {
  const token = process.env.TELEGRAM_TOKEN ?? Config.readEnv(envFile, "TELEGRAM_TOKEN")
  if (token === undefined || token === "") {
    bad(`no TELEGRAM_TOKEN: put it in ${envFile} (TELEGRAM_TOKEN=…), from @BotFather`)
    return 1
  }
  const call = api(token)
  const me = await call<Bot>("getMe")
  ok(`bot @${me.username}`)
  const { groups, people } = await seen(call)
  if (groups.size === 0 || people.size === 0) {
    bad("nothing seen yet")
    note("Add the bot to your group as an admin with Manage topics, write something there,")
    note("press Start in the bot's private chat, then run herdr-link telegram again.")
    return 1
  }

  let good: Chat | undefined
  for (const group of groups.values()) {
    const problems = await checkGroup(call, me, group)
    if (problems.length === 0) {
      ok(`group ${group.title ?? group.id} (${group.id})`)
      good ??= group
    } else bad(`group ${group.title ?? group.id} (${group.id}): ${problems.map((p) => problemText[p]).join("; ")}`)
  }
  for (const [id, name] of people) ok(`${name}: user id ${id}`)

  const owner = people.size === 1 ? String([...people.keys()][0]) : "<your user id, from the list above>"
  console.log(`\nAdd to ~/.config/herdr-link/config.toml:\n
[adapters.telegram]
command = ["herdr-link-telegram"]
env = ["TELEGRAM_TOKEN"]
owner = "${owner}"
group = "${good?.id ?? "<the group id, once it is fixed>"}"
`)
  note("Then restart herdr-link: herdr-link service install")
  return good === undefined ? 1 : 0
}
