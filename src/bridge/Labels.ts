/**
 * What a tab is called in the chat: what herdr-app shows for it.
 *
 * 1. An explicit name: the tab's own name in the `herdr-app` document, else
 *    its terminal's `name` (`hc run --name`). Neither herdr-app nor
 *    herdr-core marks a name as given by hand: an unnamed tab has `name: ""`
 *    in the document (herdr-app shows its place, 1, 2…) and an unnamed
 *    terminal `name: null`. But names the bridge itself makes up count as
 *    unnamed here: a bare agent name (`claude`, the default of `/tab new`
 *    and `/space new`), `new`, a number, and any of them behind an agent
 *    emoji (`✳️2`, a thread name the owner left as it was).
 * 2. Else the terminal's title (OSC 0/2; Claude Code sets it from the
 *    session, "Fix the login bug"), with leading status glyphs and spinners
 *    taken off, and skipped when it says nothing (`Claude Code`, a shell, a
 *    path, `user@host: ~/x`).
 * 3. Else the tab's place, as before.
 */
import { basename } from "node:path"

/** The emoji compared without variation selectors (`✳️` and `✳`). */
const bare = (text: string) => text.replace(/\uFE0F/g, "")

/**
 * A name the bridge made up rather than one somebody gave: empty, a number,
 * `new`, an agent's name, maybe behind an agent's emoji.
 */
export const isAutoName = (name: string, agents: Readonly<Record<string, { readonly emoji: string }>>) => {
  let rest = bare(name).trim()
  for (const agent of Object.values(agents)) {
    const emoji = bare(agent.emoji)
    if (emoji !== "" && rest.startsWith(emoji)) {
      rest = rest.slice(emoji.length).replace(/^[-_\s]+/, "")
      break
    }
  }
  const lower = rest.toLowerCase()
  return lower === "" || /^\d+$/.test(lower) || lower === "new" || Object.keys(agents).some((agent) => agent.toLowerCase() === lower)
}

/**
 * Leading status glyphs agents put before their title: Claude Code's ✳ / ✻
 * and spinner frames (braille ⠁–⣿, ·, ✢, ✶, ✽), bullets, play/pause marks.
 */
const glyphs = /^[\s\u2800-\u28FF\uFE0F*·•∙●○◉◌⏺⏵⏸▶▪▫■□✢✣✤✥✦✧✱✲✳✴✵✶✷✸✹✺✻✼✽✾✿❀❋⋆★☆]+/u

/** A title with its leading glyphs taken off and its whitespace folded. */
export const cleanTitle = (title: string) => title.replace(glyphs, "").replace(/\s+/g, " ").trim()

const shells = new Set(["sh", "bash", "zsh", "fish", "nu", "dash", "ksh", "tcsh", "csh", "login", "tmux", "screen"])

/**
 * A cleaned title that names nothing: empty, the agent's own name (`Claude
 * Code`, `claude`, `grok`), a shell or the foreground program, a path or the
 * folder's name, or a shell's `user@host: ~/x`.
 */
export const isGenericTitle = (
  title: string,
  context: { readonly agents?: ReadonlyArray<string>; readonly program?: string; readonly cwd?: string } = {}
) => {
  const lower = title.toLowerCase()
  if (lower === "" || lower === "claude code" || lower === "claude" || lower === "grok" || lower === "grok build") return true
  if ((context.agents ?? []).some((agent) => agent.toLowerCase() === lower)) return true
  if (shells.has(lower) || (context.program !== undefined && context.program.toLowerCase() === lower)) return true
  if (/^[~/]/.test(title) || /^[\w.-]+@[\w.-]+(:|\s|$)/.test(title)) return true
  if (context.cwd !== undefined && (title === context.cwd || title === basename(context.cwd))) return true
  return false
}

export interface Label {
  readonly label: string
  /** A name given in herdr: a change applies at once, never waits for the rename window. */
  readonly explicit: boolean
}

/**
 * The label of a tab (see the top of this file). `fallback` is what herdr-app
 * shows without a name: the tab's place.
 */
export const tabLabel = (args: {
  /** The tab's own name in the document ("" when unnamed). */
  readonly tabName: string
  readonly fallback: string
  /** Its first agent's terminal (else its first terminal), if known. */
  readonly terminal?: {
    readonly name?: string | null
    readonly title?: string
    readonly cwd?: string
    readonly program?: string
  }
  readonly agents: Readonly<Record<string, { readonly emoji: string }>>
}): Label => {
  const { agents, terminal } = args
  if (!isAutoName(args.tabName, agents)) return { label: args.tabName.trim(), explicit: true }
  const name = terminal?.name ?? ""
  if (!isAutoName(name, agents)) return { label: name.trim(), explicit: true }
  const title = cleanTitle(terminal?.title ?? "")
  const generic = isGenericTitle(title, {
    agents: Object.keys(agents),
    ...(terminal?.program === undefined ? {} : { program: terminal.program }),
    ...(terminal?.cwd === undefined ? {} : { cwd: terminal.cwd })
  })
  if (!generic) return { label: title, explicit: false }
  return { label: args.tabName.trim() === "" ? args.fallback : args.tabName.trim(), explicit: false }
}

/**
 * At most one rename per thread per window (Telegram posts a service message
 * for each, Discord allows two per ten minutes). A title change inside the
 * window waits: the caller keeps the name it sent and comes back at `due` to
 * send the latest label. An explicit name goes at once. Kept in memory: after
 * a restart each thread may be renamed once.
 */
export class Renames {
  private readonly sent = new Map<string, { readonly name: string; readonly at: number }>()
  constructor(private readonly windowMs: number) {}

  /**
   * The name to send for `key` now, and when to come back if `wanted` has to
   * wait. The first decision for a key counts as a rename (after a restart,
   * the thread may still have its old name).
   */
  decide(key: string, wanted: string, explicit: boolean, now: number): { readonly name: string; readonly due?: number } {
    const last = this.sent.get(key)
    if (last === undefined) {
      this.sent.set(key, { name: wanted, at: now })
      return { name: wanted }
    }
    if (last.name === wanted) return { name: wanted }
    if (explicit || now - last.at >= this.windowMs) {
      this.sent.set(key, { name: wanted, at: now })
      return { name: wanted }
    }
    return { name: last.name, due: last.at + this.windowMs }
  }

  /** A thread just made with `name`: no rename happened, the next may go at once. */
  created(key: string, name: string) {
    this.sent.set(key, { name, at: Number.NEGATIVE_INFINITY })
  }

  /** When a rename of `key` to something new could go (now or later). */
  nextAt(key: string): number {
    const last = this.sent.get(key)
    return last === undefined ? Number.NEGATIVE_INFINITY : last.at + this.windowMs
  }

  forget(key: string) {
    this.sent.delete(key)
  }
}
