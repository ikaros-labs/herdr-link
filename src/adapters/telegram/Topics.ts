/**
 * How the Telegram adapter lays out herdr in forum topics, by the `topics`
 * setting:
 *
 * - `tab` (the default): every tab has a topic of its own, named
 *   `<space> · <tab>`; the thread id is the topic id. A space is a room
 *   the adapter keeps in memory only (`s…`), with no topic of its own.
 *   A closed tab's topic is closed, and deleted with the archive.
 * - `space`: one topic per space, its tabs inside (below).
 *
 * One topic per herdr space: the Telegram adapter's rooms are forum topics,
 * and its threads are the space's tabs inside that topic. A tab thread's id is
 * `<topic>:<key>`, so it says its topic even after a restart; the bridge
 * stores it and names it again on every sync. Messages from a tab carry its
 * label; a message from the owner goes to the tab it replies to, else the one
 * last replied to in that topic, else the most recently active one.
 *
 * In memory only: which tab spoke which message and who was addressed last.
 */

export interface Tab {
  readonly topic: string
  /** The bridge's name for it: `✳️fix-login`. */
  label: string
  /** The agent's last state (thread.status): working, done, blocked… */
  state?: string
  /** When it last spoke or started working (ms); 0 never. */
  active: number
}

export type Mode = "tab" | "space"

export const isTab = (thread: string) => thread.includes(":")
/** A space with no topic of its own (topic per tab). */
export const isSpaceRoom = (room: string) => /^s[0-9a-z]+$/.test(room)
/** A topic the bridge may own and delete: never General (1), never anything but a topic id. */
export const isOwnTopic = (id: string) => /^\d+$/.test(id) && id !== "1"

/** A tab's own topic (topic per tab). */
export interface TabTopic {
  readonly room: string
  /** The bridge's name for the tab: `✳️fix-login`. */
  label: string
  /** The topic's name as last set; undefined when unknown (after a restart, or edited by the owner). */
  name?: string
  state?: string
  /** Its tab is closed: the topic is closed too, and waits in the archive for its deletion. */
  archived?: boolean
}

/** Telegram's limit for a topic's name. */
export const maxTopicName = 128

/** A tab's topic name, `api · ✳️fix`, cut to Telegram's 128 characters (never inside a character). */
export const tabTopicName = (space: string, label: string) => {
  const name = `${space} · ${label}`
  if (name.length <= maxTopicName) return name
  let out = ""
  for (const char of name) {
    if (out.length + char.length > maxTopicName - 1) break
    out += char
  }
  return `${out}…`
}
export const topicOf = (thread: string) => thread.split(":")[0]!

/** Messages remembered per tab speaker: enough for replies to recent ones. */
const keptMessages = 2000

export class Topics {
  /** Space topics: id → name as last set or seen. */
  readonly rooms = new Map<string, string>()
  readonly tabs = new Map<string, Tab>()
  /** Topic per tab: the spaces (rooms with no topic), id → name. */
  readonly spaces = new Map<string, string>()
  /** Topic per tab: rooms the bridge archives closed tabs in; never offered as a space. */
  readonly archives = new Set<string>()
  /** Topic per tab: every tab's topic, by topic id. */
  readonly tabTopics = new Map<string, TabTopic>()
  /** Per topic: the tab the owner last replied to (or opened). */
  private readonly addressed = new Map<string, string>()
  /** Bot message id → the tab it speaks for. */
  private readonly spoken = new Map<string, string>()
  private counter = 0

  /** A new tab thread in `topic`. */
  add(topic: string, label: string, now = Date.now()) {
    const id = `${topic}:${now.toString(36)}${(this.counter++).toString(36)}`
    this.tabs.set(id, { topic, label, active: 0 })
    return id
  }

  /** A tab thread the bridge knows from before (a restart): learn it again. */
  set(thread: string, label: string) {
    const known = this.tabs.get(thread)
    if (known !== undefined) known.label = label
    else this.tabs.set(thread, { topic: topicOf(thread), label, active: 0 })
  }

  /** A new space room (topic per tab). */
  newSpace(name: string, now = Date.now()) {
    const id = `s${now.toString(36)}${(this.counter++).toString(36)}`
    this.spaces.set(id, name)
    return id
  }

  /** A topic's tab, unless that tab is closed. */
  tabTopic(topic: string) {
    const tab = this.tabTopics.get(topic)
    return tab === undefined || tab.archived === true ? undefined : tab
  }

  /** A space's open tabs, each with its topic (topic per tab). */
  tabsIn(room: string): Array<[string, TabTopic]> {
    return [...this.tabTopics].filter(([, tab]) => tab.room === room && tab.archived !== true)
  }

  forget(thread: string) {
    this.tabs.delete(thread)
  }

  forgetTopic(topic: string) {
    this.rooms.delete(topic)
    this.addressed.delete(topic)
    for (const [id, tab] of this.tabs) if (tab.topic === topic) this.tabs.delete(id)
  }

  in(topic: string): Array<[string, Tab]> {
    return [...this.tabs].filter(([, tab]) => tab.topic === topic)
  }

  /** A bot message posted for this tab. */
  spoke(message: string, thread: string, now = Date.now()) {
    this.spoken.set(message, thread)
    if (this.spoken.size > keptMessages) this.spoken.delete(this.spoken.keys().next().value!)
    const tab = this.tabs.get(thread)
    if (tab !== undefined) tab.active = now
  }

  speaker(message: string) {
    return this.spoken.get(message)
  }

  status(thread: string, state: string, now = Date.now()) {
    const own = this.tabTopics.get(thread)
    if (own !== undefined) own.state = state
    const tab = this.tabs.get(thread)
    if (tab === undefined) return
    tab.state = state
    if (state === "working") tab.active = now
  }

  address(topic: string, thread: string) {
    this.addressed.set(topic, thread)
  }

  /**
   * The tab a message in `topic` is for: the one whose message it replies to,
   * else the one last replied to, else the most recently active one (the
   * first when none ever was).
   */
  route(topic: string, replyTo?: string): string | undefined {
    const tabs = this.in(topic)
    const replied = replyTo === undefined ? undefined : this.spoken.get(replyTo)
    if (replied !== undefined && this.tabs.get(replied)?.topic === topic) {
      this.addressed.set(topic, replied)
      return replied
    }
    if (tabs.length === 0) return undefined
    if (tabs.length === 1) return tabs[0]![0]
    const last = this.addressed.get(topic)
    if (last !== undefined && this.tabs.has(last)) return last
    return tabs.reduce((best, tab) => (tab[1].active > best[1].active ? tab : best))[0]
  }
}

/** A tab's message: its label in bold first. */
export const labelled = (label: string, text: string) => (text.trim() === "" ? text : `**${label}** · ${text}`)

/**
 * The adapter's own commands, `/exit`, `/help`, `/settings`, `/tab new x`, `/tabs@bot`: never
 * forwarded. Undefined for any other command, or one meant for another bot.
 */
export const ownCommand = (text: string, bot: string) => {
  const match = /^\/(exit|help|settings|tabs|tab)(?!\w)(?:@(\w+))?(?:\s+(\S+))?\s*([\s\S]*)$/i.exec(text.trim())
  if (match === null || (match[2] !== undefined && match[2].toLowerCase() !== bot.toLowerCase())) return undefined
  return { name: match[1]!.toLowerCase(), sub: (match[3] ?? "").toLowerCase(), rest: match[4] ?? "" }
}

export type ExitPlan =
  | { readonly _tag: "hint" }
  | { readonly _tag: "close"; readonly room: string; readonly name: string }
  | { readonly _tag: "confirm"; readonly room: string; readonly name: string; readonly labels: ReadonlyArray<string> }

/**
 * `/exit` in a topic closes its space: a space's topic, or (topic per tab) a
 * tab's topic. One tab (or none) closes at once; more, after a confirm.
 */
export const exitPlan = (topics: Topics, topic: string | undefined, mode: Mode = "space"): ExitPlan => {
  if (topic === undefined) return { _tag: "hint" }
  const room = mode === "tab" ? topics.tabTopic(topic)?.room : topic
  const name = room === undefined ? undefined : mode === "tab" ? topics.spaces.get(room) : topics.rooms.get(room)
  if (room === undefined || name === undefined) return { _tag: "hint" }
  const labels = mode === "tab" ? topics.tabsIn(room).map(([, tab]) => tab.label) : topics.in(room).map(([, tab]) => tab.label)
  return labels.length <= 1 ? { _tag: "close", room, name } : { _tag: "confirm", room, name, labels }
}

export const exitHint = (mode: Mode = "space") =>
  mode === "tab" ? "Use /exit inside a tab's topic: it closes that tab's space." : "Use /exit inside a space's topic: it closes that space."
