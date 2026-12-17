/**
 * The `/space` and `/tab` wizards: one bot message, edited step by step, with
 * buttons, so the owner rarely types syntax. A pure state machine (`view`,
 * `press`, `typed`); the adapter keeps one wizard per chat, sends what `view`
 * says, and carries out the effects (`space.create`, closing a space or a
 * tab, a typed answer asked with ForceReply).
 *
 * Buttons carry `w:<id>:<action>` (well under Telegram's 64 bytes); which
 * folder or space a button means is kept here, by its index on the page.
 * Folders: never the home folder itself, nothing outside it (symlinks
 * resolved), no hidden ones.
 */
import { readdirSync, realpathSync, statSync } from "node:fs"
import { join, relative, sep } from "node:path"
import type { Action } from "../../protocol/Chat.ts"
import { ActionId } from "../../protocol/Chat.ts"
import { folderName } from "../../protocol/Names.ts"

export const perPage = 8
export const lifetime = 10 * 60_000

// Folders

/**
 * `path`'s real location when it is a folder inside `home` (symlinks
 * resolved); `home` itself only with `allowHome` (to browse it, never to use it).
 */
export const insideHome = (path: string, home: string, allowHome = false): string | undefined => {
  try {
    const real = realpathSync(path)
    const realHome = realpathSync(home)
    if (!statSync(real).isDirectory()) return undefined
    if (real === realHome) return allowHome ? real : undefined
    return real.startsWith(realHome + sep) ? real : undefined
  } catch {
    return undefined
  }
}

/** The folders in `dir` worth offering: not hidden, inside home, most recently changed first. */
export const listFolders = (dir: string, home: string): Array<string> => {
  const base = insideHome(dir, home, true)
  if (base === undefined) return []
  let names: Array<string>
  try {
    names = readdirSync(base).filter((name) => !name.startsWith("."))
  } catch {
    return []
  }
  const found = new Map<string, number>()
  for (const name of names) {
    const real = insideHome(join(base, name), home)
    if (real === undefined || found.has(real)) continue
    found.set(real, statSync(real).mtimeMs)
  }
  return [...found].sort((a, b) => b[1] - a[1]).map(([path]) => path)
}

/** `~/a/b` for a folder inside home. */
export const shown = (path: string, home: string) => {
  const rel = relative(realpathSync(home), path)
  return rel === "" ? "~" : `~/${rel}`
}

// The state machine

export interface Tab {
  readonly thread: string
  readonly label: string
  readonly state?: string
}
export interface Space {
  readonly topic: string
  readonly name: string
  readonly tabs: ReadonlyArray<Tab>
}

/** What the wizard sees of the world when it acts. */
export interface Context {
  readonly home: string
  readonly spaces: ReadonlyArray<Space>
  /** A link to a topic, or undefined. */
  readonly link: (topic: string) => string | undefined
  readonly now: number
}

export type Step =
  | { readonly kind: "menu" }
  | { readonly kind: "name" }
  | { readonly kind: "folder"; readonly name: string; readonly dir: string; readonly page: number; readonly entries: ReadonlyArray<string> }
  | { readonly kind: "task"; readonly name: string; readonly folder?: string }
  | { readonly kind: "creating"; readonly name: string }
  | { readonly kind: "created"; readonly name: string; readonly folder: string; readonly topic?: string }
  | { readonly kind: "close"; readonly page: number; readonly topics: ReadonlyArray<string> }
  | { readonly kind: "confirm"; readonly topic: string }
  | { readonly kind: "closed"; readonly name: string }
  | { readonly kind: "list" }
  | { readonly kind: "tabs"; readonly topic: string }
  | { readonly kind: "tabClose"; readonly topic: string; readonly threads: ReadonlyArray<string> }
  | { readonly kind: "tabList"; readonly topic: string }
  | { readonly kind: "said"; readonly text: string }
  | { readonly kind: "cancelled" }
  | { readonly kind: "expired" }

export interface Wizard {
  readonly id: string
  readonly step: Step
  readonly expires: number
}

export type Effect =
  | { readonly kind: "ask"; readonly prompt: string }
  | { readonly kind: "create"; readonly name: string; readonly folder?: string; readonly task?: string }
  | { readonly kind: "closeSpace"; readonly topic: string }
  | { readonly kind: "newTab"; readonly topic: string }
  | { readonly kind: "closeTab"; readonly thread: string }

/** A step that waits for nothing more: its buttons are gone and the wizard can be forgotten. */
export const finished = (step: Step) =>
  ["created", "closed", "said", "cancelled", "expired"].includes(step.kind)

export const start = (id: string, now: number, topic?: string): Wizard => ({
  id,
  step: topic === undefined ? { kind: "menu" } : { kind: "tabs", topic },
  expires: now + lifetime
})

const button = (wizard: Wizard, action: string, label: string, style?: Action["style"]): Action => ({
  id: ActionId.make(`w:${wizard.id}:${action}`),
  label,
  ...(style === undefined ? {} : { style })
})

/** The default folder for a name, as the bridge picks it: `~/<name>` if it exists, else `~/spaces/<name>` (made). */
export const defaultFolder = (name: string, home: string) => {
  const own = insideHome(join(home, folderName(name)), home)
  return own === undefined ? { label: `🆕 New folder ~/spaces/${folderName(name)}`, path: undefined } : { label: `📁 ~/${folderName(name)}`, path: own }
}

const stateIcon: Record<string, string> = { working: "⏳", done: "✅", blocked: "⚠️", idle: "💤", error: "❌", gone: "⏹" }
const tabLine = (tab: Tab) => `${tab.label} ${stateIcon[tab.state ?? ""] ?? "•"} ${tab.state ?? "starting"}`

/** The message for the wizard's step: text (Markdown) and buttons. */
export const view = (wizard: Wizard, ctx: Context): { readonly text: string; readonly actions: ReadonlyArray<Action> } => {
  const step = wizard.step
  const cancel = button(wizard, "x", "Cancel")
  const space = (topic: string) => ctx.spaces.find((sp) => sp.topic === topic)
  const named = (topic: string, name: string) => {
    const link = ctx.link(topic)
    return link === undefined ? `**${name}**` : `[${name}](${link})`
  }
  switch (step.kind) {
    case "menu":
      return {
        text: "**Spaces**: what would you like to do?",
        actions: [button(wizard, "new", "➕ New space"), button(wizard, "close", "✖️ Close a space"), button(wizard, "list", "📋 List"), cancel]
      }
    case "name":
      return { text: "➕ **New space**\nSend its name as your next message.", actions: [cancel] }
    case "folder": {
      const fallback = defaultFolder(step.name, ctx.home)
      const atHome = insideHome(step.dir, ctx.home) === undefined
      const pages = Math.max(1, Math.ceil(listFolders(step.dir, ctx.home).length / perPage))
      return {
        text: `➕ **${step.name}**: which folder?\n📂 \`${shown(step.dir, ctx.home)}\`${step.entries.length === 0 ? " (no folders inside)" : ""}`,
        actions: [
          button(wizard, "d", fallback.label),
          ...step.entries.map((path, index) => button(wizard, `o${index}`, `📁 ${path.split(sep).at(-1)!.slice(0, 28)}`)),
          ...(step.page > 0 ? [button(wizard, "p-", "◀")] : []),
          ...(step.page < pages - 1 ? [button(wizard, "p+", "▶")] : []),
          ...(atHome ? [] : [button(wizard, "use", "✅ Use this folder", "success"), button(wizard, "up", "⬆ Up")]),
          cancel
        ]
      }
    }
    case "task":
      return {
        text: `➕ **${step.name}** in \`${step.folder === undefined ? `~/spaces/${folderName(step.name)}` : shown(step.folder, ctx.home)}\`\nA first task for Claude? Send it as your next message, or skip.`,
        actions: [button(wizard, "skip", "Skip"), cancel]
      }
    case "creating":
      return { text: `⏳ Making **${step.name}**…`, actions: [] }
    case "created":
      return {
        text: `✅ space **${step.name}** in \`${step.folder}\`${step.topic === undefined ? "" : `: ${named(step.topic, "open its topic")}`}`,
        actions: []
      }
    case "close":
      return {
        text: step.topics.length === 0 ? "No spaces to close." : "✖️ **Close which space?**",
        actions: [
          ...step.topics.map((topic, index) => button(wizard, `s${index}`, space(topic)?.name ?? topic)),
          ...(step.page > 0 ? [button(wizard, "q-", "◀")] : []),
          ...((step.page + 1) * perPage < ctx.spaces.length ? [button(wizard, "q+", "▶")] : []),
          button(wizard, "menu", "⬅ Back"),
          cancel
        ]
      }
    case "confirm": {
      const sp = space(step.topic)
      if (sp === undefined) return { text: "That space is gone already.", actions: [button(wizard, "menu", "⬅ Back")] }
      return {
        text: [`Close **${sp.name}**${sp.tabs.length === 0 ? "" : ` and end its ${sp.tabs.length === 1 ? "tab" : `${sp.tabs.length} tabs`}`}?`, ...sp.tabs.map((tab) => `• ${tabLine(tab)}`)].join("\n"),
        actions: [button(wizard, "yes", "Close it", "danger"), button(wizard, "close", "⬅ Back")]
      }
    }
    case "closed":
      return { text: `✖️ Closed **${step.name}**.`, actions: [] }
    case "list":
      return {
        text: ctx.spaces.length === 0
          ? "No spaces yet."
          : ["📋 **Spaces**", ...ctx.spaces.map((sp) =>
            `• ${named(sp.topic, sp.name)}: ${sp.tabs.length === 0 ? "no tabs" : sp.tabs.map(tabLine).join(", ")}`
          )].join("\n"),
        actions: [button(wizard, "menu", "⬅ Back")]
      }
    case "tabs": {
      const sp = space(step.topic)
      return {
        text: `**${sp?.name ?? "This space"}**: tabs`,
        actions: [button(wizard, "tnew", "➕ New tab"), button(wizard, "tclose", "✖️ Close a tab"), button(wizard, "tlist", "📋 Tabs"), cancel]
      }
    }
    case "tabClose":
      return {
        text: step.threads.length === 0 ? "No tabs to close." : "✖️ **Close which tab?** Its agent ends.",
        actions: [
          ...step.threads.map((thread, index) =>
            button(wizard, `t${index}`, space(step.topic)?.tabs.find((tab) => tab.thread === thread)?.label ?? thread)
          ),
          button(wizard, "tabs", "⬅ Back")
        ]
      }
    case "tabList": {
      const sp = space(step.topic)
      return {
        text: sp === undefined || sp.tabs.length === 0 ? "No tabs here." : [`**${sp.name}**`, ...sp.tabs.map((tab) => `• ${tabLine(tab)}`)].join("\n"),
        actions: [button(wizard, "tabs", "⬅ Back")]
      }
    }
    case "said":
      return { text: step.text, actions: [] }
    case "cancelled":
      return { text: "Cancelled.", actions: [] }
    case "expired":
      return { text: "⌛ This expired; send /space again.", actions: [] }
  }
}

const folderStep = (name: string, dir: string, page: number, home: string): Step => {
  const all = listFolders(dir, home)
  const last = Math.max(0, Math.ceil(all.length / perPage) - 1)
  const at = Math.min(Math.max(0, page), last)
  return { kind: "folder", name, dir, page: at, entries: all.slice(at * perPage, (at + 1) * perPage) }
}

const closeStep = (page: number, ctx: Context): Step => ({
  kind: "close",
  page,
  topics: ctx.spaces.slice(page * perPage, (page + 1) * perPage).map((sp) => sp.topic)
})

interface Outcome {
  readonly wizard: Wizard
  readonly effect?: Effect
}

const go = (wizard: Wizard, step: Step, effect?: Effect): Outcome => ({
  wizard: { ...wizard, step },
  ...(effect === undefined ? {} : { effect })
})

/** A button press. An action that does not fit the step changes nothing. */
export const press = (wizard: Wizard, action: string, ctx: Context): Outcome => {
  if (ctx.now > wizard.expires) return go(wizard, { kind: "expired" })
  const step = wizard.step
  if (action === "x") return go(wizard, { kind: "cancelled" })
  if (action === "menu") return go(wizard, { kind: "menu" })
  switch (step.kind) {
    case "menu":
      if (action === "new") return go(wizard, { kind: "name" }, { kind: "ask", prompt: "Name of the new space?" })
      if (action === "close") return go(wizard, closeStep(0, ctx))
      if (action === "list") return go(wizard, { kind: "list" })
      break
    case "folder": {
      if (action === "d") {
        const fallback = defaultFolder(step.name, ctx.home)
        return go(wizard, { kind: "task", name: step.name, ...(fallback.path === undefined ? {} : { folder: fallback.path }) }, {
          kind: "ask",
          prompt: `First task for Claude in ${step.name}? (or tap Skip)`
        })
      }
      if (action === "p-" || action === "p+") return go(wizard, folderStep(step.name, step.dir, step.page + (action === "p+" ? 1 : -1), ctx.home))
      if (action === "up") {
        const parent = insideHome(join(step.dir, ".."), ctx.home, true)
        return parent === undefined ? { wizard } : go(wizard, folderStep(step.name, parent, 0, ctx.home))
      }
      if (action === "use") {
        const folder = insideHome(step.dir, ctx.home)
        if (folder === undefined) return { wizard }
        return go(wizard, { kind: "task", name: step.name, folder }, { kind: "ask", prompt: `First task for Claude in ${step.name}? (or tap Skip)` })
      }
      const open = /^o(\d+)$/.exec(action)
      const target = open === null ? undefined : step.entries[Number(open[1])]
      const folder = target === undefined ? undefined : insideHome(target, ctx.home)
      if (folder !== undefined) return go(wizard, folderStep(step.name, folder, 0, ctx.home))
      break
    }
    case "task":
      if (action === "skip") {
        return go(wizard, { kind: "creating", name: step.name }, {
          kind: "create",
          name: step.name,
          ...(step.folder === undefined ? {} : { folder: step.folder })
        })
      }
      break
    case "close": {
      if (action === "q-" || action === "q+") return go(wizard, closeStep(Math.max(0, step.page + (action === "q+" ? 1 : -1)), ctx))
      const pick = /^s(\d+)$/.exec(action)
      const topic = pick === null ? undefined : step.topics[Number(pick[1])]
      if (topic !== undefined) return go(wizard, { kind: "confirm", topic })
      break
    }
    case "confirm":
      if (action === "close") return go(wizard, closeStep(0, ctx))
      if (action === "yes") {
        const sp = ctx.spaces.find((s) => s.topic === step.topic)
        if (sp === undefined) return go(wizard, { kind: "said", text: "That space is gone already." })
        return go(wizard, { kind: "closed", name: sp.name }, { kind: "closeSpace", topic: sp.topic })
      }
      break
    case "tabs":
      if (action === "tnew") return go(wizard, { kind: "said", text: "➕ Opening a new tab…" }, { kind: "newTab", topic: step.topic })
      if (action === "tclose") {
        const tabs = ctx.spaces.find((s) => s.topic === step.topic)?.tabs ?? []
        return go(wizard, { kind: "tabClose", topic: step.topic, threads: tabs.slice(0, 3 * perPage).map((tab) => tab.thread) })
      }
      if (action === "tlist") return go(wizard, { kind: "tabList", topic: step.topic })
      break
    case "tabClose": {
      if (action === "tabs") return go(wizard, { kind: "tabs", topic: step.topic })
      const pick = /^t(\d+)$/.exec(action)
      const thread = pick === null ? undefined : step.threads[Number(pick[1])]
      const tab = ctx.spaces.find((s) => s.topic === step.topic)?.tabs.find((t) => t.thread === thread)
      if (tab !== undefined) return go(wizard, { kind: "said", text: `✖️ Closed **${tab.label}**.` }, { kind: "closeTab", thread: tab.thread })
      break
    }
    case "tabList":
      if (action === "tabs") return go(wizard, { kind: "tabs", topic: step.topic })
      break
    default:
      break
  }
  return { wizard }
}

/** Whether the wizard waits for a typed answer (the owner's next message in its chat). */
export const waitsForText = (wizard: Wizard) => wizard.step.kind === "name" || wizard.step.kind === "task"

/** The owner's typed answer: a space's name, or its first task. */
export const typed = (wizard: Wizard, text: string, ctx: Context): Outcome => {
  if (ctx.now > wizard.expires) return go(wizard, { kind: "expired" })
  const step = wizard.step
  if (step.kind === "name") {
    const name = folderName(text)
    if (name === "") return go(wizard, step, { kind: "ask", prompt: "That name has no letters or digits; another one?" })
    return go(wizard, folderStep(name, ctx.home, 0, ctx.home))
  }
  if (step.kind === "task") {
    const task = text.trim()
    return go(wizard, { kind: "creating", name: step.name }, {
      kind: "create",
      name: step.name,
      ...(step.folder === undefined ? {} : { folder: step.folder }),
      ...(task === "" ? {} : { task })
    })
  }
  return { wizard }
}
