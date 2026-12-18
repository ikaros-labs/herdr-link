/**
 * Claude Code's permission mode, read from its footer and switched with
 * shift+tab (`/mode`).
 *
 * The footer says the mode: "⏵⏵ bypass permissions on (shift+tab to cycle)",
 * "⏸ manual mode on", "⏵⏵ accept edits on", "⏸ plan mode on", "⏵⏵ auto mode
 * on". Which modes shift+tab cycles through depends on how Claude started
 * (Claude Code 2.1.352, seen live): started in bypass, bypass → auto → manual
 * → accept edits → bypass; started in plan, plan → auto → manual → accept
 * edits → plan. So nothing here assumes an order: one key, read the footer
 * again, until the wanted mode shows, or the start comes round again (the
 * mode is not in this tab's cycle), or a press changes nothing.
 */
import { Effect } from "effect"

export type Mode = "bypassPermissions" | "acceptEdits" | "manual" | "plan" | "auto" | "dontAsk"

export const label: Readonly<Record<Mode, string>> = {
  bypassPermissions: "bypass permissions",
  acceptEdits: "accept edits",
  manual: "manual",
  plan: "plan",
  auto: "auto",
  dontAsk: "don't ask"
}

/** The buttons `/mode` offers, and the words `/mode <word>` takes. */
export const offered: ReadonlyArray<{ readonly mode: Mode; readonly button: string; readonly word: string }> = [
  { mode: "bypassPermissions", button: "Bypass", word: "bypass" },
  { mode: "acceptEdits", button: "Accept edits", word: "edits" },
  { mode: "manual", button: "Manual", word: "manual" },
  { mode: "plan", button: "Plan", word: "plan" }
]
/** Typed only: in the cycle, but not one of the buttons. */
export const words: Readonly<Record<string, Mode>> = {
  ...Object.fromEntries(offered.map((o) => [o.word, o.mode])),
  auto: "auto"
}

const footer = /^\s*(?:⏵⏵|⏵|⏸)\s*(bypass permissions|accept edits|plan mode|manual mode|auto mode|don['’]t ask mode|dontask mode) on\b/i

/** The mode Claude's footer shows, from the bottom lines of its screen; undefined when none does (a dialog, not Claude). */
export const parse = (screen: string): Mode | undefined => {
  const lines = screen.split("\n").filter((line) => line.trim() !== "").slice(-6)
  for (const line of lines.reverse()) {
    const match = footer.exec(line)
    if (match === null) continue
    const words = match[1]!.toLowerCase()
    if (words.startsWith("bypass")) return "bypassPermissions"
    if (words.startsWith("accept")) return "acceptEdits"
    if (words.startsWith("plan")) return "plan"
    if (words.startsWith("manual")) return "manual"
    if (words.startsWith("auto")) return "auto"
    return "dontAsk"
  }
  return undefined
}

/** More presses than any cycle has (at most five modes), plus one. */
export const maxPresses = 6

export type Outcome =
  | { readonly _tag: "already"; readonly mode: Mode }
  | { readonly _tag: "switched"; readonly mode: Mode; readonly seen: ReadonlyArray<Mode> }
  /** The wanted mode is not in the cycle: the mode came back to where it started. */
  | { readonly _tag: "notInCycle"; readonly mode: Mode; readonly seen: ReadonlyArray<Mode> }
  /** Gave up: the footer went away or stopped changing; `mode` is the last one seen. */
  | { readonly _tag: "stuck"; readonly mode: Mode | undefined; readonly seen: ReadonlyArray<Mode>; readonly why: string }
  | { readonly _tag: "unreadable" }

/**
 * Presses shift+tab one key at a time, reading the footer after each, until
 * it shows `target`. `read` gives the screen, `press` sends one shift+tab.
 * After a press the footer gets `settle` to change (read every `poll`).
 */
export const cycleTo = <E>(options: {
  readonly target: Mode
  readonly read: Effect.Effect<string, E>
  readonly press: Effect.Effect<void, E>
  readonly settle?: number
  readonly poll?: number
}) =>
  Effect.gen(function*() {
    const settle = options.settle ?? 2500
    const poll = options.poll ?? 150
    const start = parse(yield* options.read)
    if (start === undefined) return { _tag: "unreadable" } as Outcome
    if (start === options.target) return { _tag: "already", mode: start } as Outcome
    const seen: Array<Mode> = [start]
    let current: Mode = start
    for (let press = 1; press <= maxPresses; press++) {
      yield* options.press
      let next: Mode | undefined = undefined
      for (let waited = 0; waited <= settle; waited += poll) {
        yield* Effect.sleep(poll)
        next = parse(yield* options.read)
        if (next !== undefined && next !== current) break
      }
      if (next === undefined) return { _tag: "stuck", mode: current, seen, why: "its footer went away" } as Outcome
      if (next === current) return { _tag: "stuck", mode: current, seen, why: "shift+tab changed nothing" } as Outcome
      current = next
      seen.push(current)
      if (current === options.target) return { _tag: "switched", mode: current, seen } as Outcome
      if (current === start) return { _tag: "notInCycle", mode: current, seen } as Outcome
    }
    return { _tag: "stuck", mode: current, seen, why: `${maxPresses} presses did not reach it` } as Outcome
  })

/** What the owner reads about an outcome. */
export const describe = (outcome: Outcome, target: Mode): string => {
  const path = (seen: ReadonlyArray<Mode>) => seen.map((mode) => label[mode]).join(" → ")
  switch (outcome._tag) {
    case "already":
      return `Already in **${label[outcome.mode]}** mode.`
    case "switched":
      return `✅ Now in **${label[outcome.mode]}** mode.`
    case "notInCycle":
      return [
        `⚠️ **${label[target]}** is not in this tab's shift+tab cycle (${path(outcome.seen)}); left it in **${label[outcome.mode]}**.`,
        ...(target === "plan" ? ["Send `//plan` to make Claude plan first."] : [])
      ].join("\n")
    case "stuck":
      return `⚠️ Stopped: ${outcome.why}. Seen: ${path(outcome.seen)}${outcome.mode === undefined ? "" : `; now **${label[outcome.mode]}**`}.`
    case "unreadable":
      return "⚠️ Can't see Claude's mode on its screen (a dialog may be open); no keys pressed."
  }
}
