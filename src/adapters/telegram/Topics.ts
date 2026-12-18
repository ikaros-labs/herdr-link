/**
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

export const isTab = (thread: string) => thread.includes(":")
export const topicOf = (thread: string) => thread.split(":")[0]!

/** Messages remembered per tab speaker: enough for replies to recent ones. */
const keptMessages = 2000

export class Topics {
  /** Space topics: id → name as last set or seen. */
  readonly rooms = new Map<string, string>()
  readonly tabs = new Map<string, Tab>()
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
  | { readonly _tag: "close"; readonly name: string }
  | { readonly _tag: "confirm"; readonly name: string; readonly labels: ReadonlyArray<string> }

/** `/exit` in a topic: a space with one tab (or none) closes at once; with more, after a confirm. */
export const exitPlan = (topics: Topics, topic: string | undefined): ExitPlan => {
  const name = topic === undefined ? undefined : topics.rooms.get(topic)
  if (topic === undefined || name === undefined) return { _tag: "hint" }
  const tabs = topics.in(topic)
  return tabs.length <= 1 ? { _tag: "close", name } : { _tag: "confirm", name, labels: tabs.map(([, tab]) => tab.label) }
}

export const exitHint = "Use /exit inside a space's topic: it closes that space."
