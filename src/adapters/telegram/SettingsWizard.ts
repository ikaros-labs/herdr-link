/**
 * `/settings` in the private chat or General: this machine's settings, one
 * bot message edited step by step, like the `/space` wizard. The bridge owns
 * the settings (`settings.get` / `settings.set`) and says what each one
 * offers; this only draws them and turns presses into changes.
 *
 * Buttons carry `c:<id>:<action>`: `k<i>` opens setting i, `v<j>` picks its
 * choice j, `t` asks for a typed value (ForceReply), `r` resets it to the
 * config's, `b` goes back, `x` closes.
 */
import type { Action, Setting } from "../../protocol/Chat.ts"
import { ActionId } from "../../protocol/Chat.ts"
import { short } from "./Wizard.ts"

export const lifetime = 10 * 60_000

export type Step =
  | { readonly kind: "menu"; readonly note?: string }
  | { readonly kind: "pick"; readonly index: number; readonly note?: string }
  | { readonly kind: "type"; readonly index: number }
  | { readonly kind: "closed" }
  | { readonly kind: "expired" }

export interface State {
  readonly id: string
  readonly expires: number
  readonly settings: ReadonlyArray<Setting>
  readonly step: Step
}

export type Effect =
  | { readonly kind: "set"; readonly key: string; readonly value?: string }
  | { readonly kind: "ask"; readonly prompt: string }

export interface Outcome {
  readonly state: State
  readonly effect?: Effect
}

export const start = (id: string, now: number, settings: ReadonlyArray<Setting>): State => ({
  id,
  expires: now + lifetime,
  settings,
  step: { kind: "menu" }
})

export const finished = (step: Step) => step.kind === "closed" || step.kind === "expired"
export const waitsForText = (state: State) => state.step.kind === "type"

const sourceText: Record<Setting["source"], string> = { here: "set here", config: "from config", default: "built-in default" }

/** A value as its choice's label when it is one. */
const shownValue = (setting: Setting) => setting.choices.find((c) => c.value === setting.value)?.label ?? setting.value

const button = (state: State, action: string, label: string, style?: Action["style"]): Action => ({
  id: ActionId.make(`c:${state.id}:${action}`),
  label: short(label),
  ...(style === undefined ? {} : { style })
})

export const view = (state: State): { readonly text: string; readonly actions: ReadonlyArray<Action> } => {
  const step = state.step
  switch (step.kind) {
    case "menu":
      return {
        text: [
          "⚙️ **Settings** of this machine",
          ...state.settings.map((s) => `• ${s.label}: **${shownValue(s)}** · _${sourceText[s.source]}_`),
          ...(step.note === undefined ? [] : ["", step.note])
        ].join("\n"),
        actions: [...state.settings.map((s, i) => button(state, `k${i}`, `✏️ ${s.label}`)), button(state, "x", "Done")]
      }
    case "pick":
    case "type": {
      const setting = state.settings[step.index]
      if (setting === undefined) return { text: "That setting is gone.", actions: [button(state, "b", "⬅ Back")] }
      const note = step.kind === "pick" && step.note !== undefined ? ["", step.note] : []
      return {
        text: [`⚙️ **${setting.label}**: now **${shownValue(setting)}** · _${sourceText[setting.source]}_`, ...note].join("\n"),
        actions: step.kind === "type"
          ? [button(state, "b", "⬅ Back")]
          : [
            ...setting.choices.map((c, j) => button(state, `v${j}`, `${c.value === setting.value ? "✅ " : ""}${c.label}`)),
            ...(setting.typed === undefined ? [] : [button(state, "t", "✍️ Type one…")]),
            ...(setting.source === "here" ? [button(state, "r", "↩ Reset to config")] : []),
            button(state, "b", "⬅ Back")
          ]
      }
    }
    case "closed":
      return {
        text: ["⚙️ **Settings**", ...state.settings.map((s) => `• ${s.label}: **${shownValue(s)}**`)].join("\n"),
        actions: []
      }
    case "expired":
      return { text: "⌛ This expired; send /settings again.", actions: [] }
  }
}

const go = (state: State, step: Step, effect?: Effect): Outcome => ({
  state: { ...state, step },
  ...(effect === undefined ? {} : { effect })
})

export const press = (state: State, action: string, now: number): Outcome => {
  if (now > state.expires) return go(state, { kind: "expired" })
  const step = state.step
  if (action === "x") return go(state, { kind: "closed" })
  if (step.kind === "menu") {
    const open = /^k(\d+)$/.exec(action)
    const index = open === null ? -1 : Number(open[1])
    if (state.settings[index] !== undefined) return go(state, { kind: "pick", index })
    return { state }
  }
  if (step.kind !== "pick" && step.kind !== "type") return { state }
  if (action === "b") return step.kind === "type" ? go(state, { kind: "pick", index: step.index }) : go(state, { kind: "menu" })
  const setting = state.settings[step.index]
  if (setting === undefined || step.kind === "type") return { state }
  if (action === "t" && setting.typed !== undefined) return go(state, { kind: "type", index: step.index }, { kind: "ask", prompt: setting.typed })
  if (action === "r" && setting.source === "here") return go(state, step, { kind: "set", key: setting.key })
  const pick = /^v(\d+)$/.exec(action)
  const choice = pick === null ? undefined : setting.choices[Number(pick[1])]
  if (choice !== undefined) return go(state, step, { kind: "set", key: setting.key, value: choice.value })
  return { state }
}

/** A typed value, while one is asked for. */
export const typed = (state: State, text: string, now: number): Outcome => {
  if (now > state.expires) return go(state, { kind: "expired" })
  const step = state.step
  const setting = step.kind === "type" ? state.settings[step.index] : undefined
  if (step.kind !== "type" || setting === undefined || text.trim() === "") return { state }
  return go(state, { kind: "pick", index: step.index }, { kind: "set", key: setting.key, value: text.trim() })
}

/** The bridge took a change (its answer: all settings) or refused it (why). */
export const applied = (state: State, key: string, answer: { readonly settings: ReadonlyArray<Setting> } | { readonly problem: string }): State => {
  const index = state.settings.findIndex((s) => s.key === key)
  if ("problem" in answer) return { ...state, step: { kind: "pick", index, note: `⚠️ ${answer.problem}` } }
  const setting = answer.settings.find((s) => s.key === key)
  const note = setting === undefined ? undefined : `✅ ${setting.label}: **${shownValue(setting)}**${setting.source === "here" ? "" : ` (${sourceText[setting.source]})`}`
  return { ...state, settings: answer.settings, step: { kind: "menu", ...(note === undefined ? {} : { note }) } }
}
