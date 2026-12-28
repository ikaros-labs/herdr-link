/**
 * The `/space` and `/tab` wizards: one bot message, edited step by step, with
 * buttons, so the owner rarely types syntax. A pure state machine (`view`,
 * `press`, `typed`); the adapter keeps one wizard per chat, sends what `view`
 * says, and carries out the effects (`space.create`, closing a space or a
 * tab, a typed answer asked with ForceReply).
 *
 * Buttons carry `w:<id>:<action>` (well under Telegram's 64 bytes); which
 * folder or space a button means is kept here, by its index on the page.
 * Folders: the home folder and what is inside it, nothing outside (symlinks
 * resolved), no hidden ones. The picker starts at the root (the `folders`
 * setting, home by default) and never goes above it; "🆕 New folder…" makes
 * one right in it.
 */
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs"
import { basename, join, relative, sep } from "node:path"
import type { Action } from "../../protocol/Chat.ts"
import { ActionId } from "../../protocol/Chat.ts"
import { folderName } from "../../protocol/Names.ts"

export const perPage = 8
export const lifetime = 10 * 60_000

// Folders

/**
 * `path`'s real location when it is a folder inside `home` (symlinks
 * resolved); `home` itself only with `allowHome` (where the picker is; not
 * among the folders it lists).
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
  /** Where the picker starts and new folders go: home, or a folder inside it. Default: home. */
  readonly root?: string
  readonly spaces: ReadonlyArray<Space>
  /** A link to a topic, or undefined. */
  readonly link: (topic: string) => string | undefined
  /** The tab the owner's next message in a topic goes to (the last addressed), if any. */
  readonly current?: (topic: string) => string | undefined
  readonly now: number
  /** The agents a new tab or space can start with, the default first; a choice is shown only with several. */
  readonly agents?: ReadonlyArray<{ readonly name: string; readonly emoji: string }>
}

/** The agents besides the default one, with their index. */
const others = (ctx: Context) => (ctx.agents ?? []).map((agent, index) => ({ ...agent, index })).slice(1)
/** The agent an action such as `un1` or `tnew1` names. */
const agentIn = (action: string, prefix: string, ctx: Context) => {
  const index = action.startsWith(prefix) ? action.slice(prefix.length) : ""
  return /^\d$/.test(index) ? ctx.agents?.[Number(index)]?.name : undefined
}

export type Step =
  | { readonly kind: "menu" }
  | { readonly kind: "folder"; readonly dir: string; readonly page: number; readonly entries: ReadonlyArray<string> }
  | { readonly kind: "newFolder" }
  | { readonly kind: "name"; readonly folder: string; readonly make: boolean; readonly suggested: string }
  | { readonly kind: "creating"; readonly name: string }
  | { readonly kind: "created"; readonly name: string; readonly folder: string; readonly topic?: string }
  | { readonly kind: "close"; readonly page: number; readonly topics: ReadonlyArray<string> }
  | { readonly kind: "confirm"; readonly topic: string; readonly back: "menu" | "close" }
  | { readonly kind: "closed"; readonly name: string }
  | { readonly kind: "list" }
  | { readonly kind: "tabs"; readonly topic: string }
  | { readonly kind: "tabClose"; readonly topic: string; readonly threads: ReadonlyArray<string> }
  | { readonly kind: "tabList"; readonly topic: string }
  | { readonly kind: "said"; readonly text: string; readonly topic?: string }
  | { readonly kind: "cancelled" }
  | { readonly kind: "expired" }

export interface Wizard {
  readonly id: string
  readonly step: Step
  readonly expires: number
  /** The space topic the wizard was opened in, if any: its menu offers to close that space. */
  readonly here?: string
}

export type Effect =
  | { readonly kind: "ask"; readonly prompt: string }
  /** `make`: the folder is new (`~/<typed>`); the adapter makes it first. No task: the owner starts in the topic. */
  | { readonly kind: "create"; readonly name: string; readonly folder: string; readonly make: boolean; readonly agent?: string }
  | { readonly kind: "closeSpace"; readonly topic: string }
  | { readonly kind: "newTab"; readonly topic: string; readonly agent?: string }
  | { readonly kind: "closeTab"; readonly thread: string }

/** A step that waits for nothing more: its buttons are gone and the wizard can be forgotten. */
export const finished = (step: Step) =>
  ["created", "closed", "said", "cancelled", "expired"].includes(step.kind)

/**
 * A new wizard: `/space` (in a space's topic: `here`) or `/tab` (`tabs`: the
 * topic whose tabs it handles).
 */
export const start = (id: string, now: number, where: { readonly here?: string; readonly tabs?: string } = {}): Wizard => ({
  id,
  step: where.tabs === undefined ? { kind: "menu" } : { kind: "tabs", topic: where.tabs },
  expires: now + lifetime,
  ...(where.here === undefined ? {} : { here: where.here })
})

/** Button labels short enough for a phone, one per row (Telegram cuts longer ones with "…"). */
export const maxLabel = 30
export const short = (text: string, max = maxLabel) => {
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`
}

const button = (wizard: Wizard, action: string, label: string, style?: Action["style"]): Action => ({
  id: ActionId.make(`w:${wizard.id}:${action}`),
  label: short(label),
  ...(style === undefined ? {} : { style })
})

/** Where "🆕 New folder…" puts a typed folder name: right in the root (home by default). */
export const newFolderIn = (home: string, root?: string) => {
  const inside = root === undefined ? undefined : insideHome(root, home, true)
  return inside ?? realpathSync(home)
}
const rootOf = (ctx: Context) => newFolderIn(ctx.home, ctx.root)

/**
 * A space's name for a folder: its own (sanitized), or with `-2`, `-3`… when a
 * space already has it.
 */
export const freeName = (wanted: string, spaces: ReadonlyArray<Space>) => {
  const base = folderName(wanted) || "space"
  const taken = new Set(spaces.map((sp) => sp.name.toLowerCase()))
  if (!taken.has(base.toLowerCase())) return base
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`.toLowerCase())) return `${base}-${n}`
}

const nameStep = (folder: string, make: boolean, ctx: Context): Step => ({
  kind: "name",
  folder,
  make,
  // Home's own name is the login name: call it what it is.
  suggested: freeName(folder === realpathSync(ctx.home) ? "home" : basename(folder), ctx.spaces)
})

/** A folder shown as `~/…`, also one not made yet. */
const where = (folder: string, home: string) => {
  const rel = relative(realpathSync(home), folder)
  return rel === "" ? "~" : `~/${rel}`
}

const stateIcon: Record<string, string> = { working: "⏳", done: "✅", blocked: "⚠️", idle: "💤", error: "❌", gone: "⏹" }
const tabLine = (tab: Tab) => `${tab.label} ${stateIcon[tab.state ?? ""] ?? "•"} ${tab.state ?? "starting"}`

/** A button that opens a URL (a topic), not a callback. */
export interface Link {
  readonly label: string
  readonly url: string
}

export interface View {
  readonly text: string
  readonly actions: ReadonlyArray<Action>
  /** URL buttons, after the actions, one per row. */
  readonly links?: ReadonlyArray<Link>
}

/** At most this many topic buttons under the list. */
export const maxLinks = 20

/** The message for the wizard's step: text (Markdown), buttons, and links to topics. */
export const view = (wizard: Wizard, ctx: Context): View => {
  const step = wizard.step
  const cancel = button(wizard, "x", "Cancel")
  const space = (topic: string) => ctx.spaces.find((sp) => sp.topic === topic)
  const open = (topic: string | undefined, name: string): Array<Link> => {
    const url = topic === undefined ? undefined : ctx.link(topic)
    return url === undefined ? [] : [{ label: `💬 Open ${short(name, 20)}`, url }]
  }
  switch (step.kind) {
    case "menu": {
      const sp = wizard.here === undefined ? undefined : space(wizard.here)
      if (sp !== undefined) {
        // In a space's topic: closing this one comes first; no picker of the others.
        return {
          text: `**${sp.name}**: what would you like to do?`,
          actions: [
            button(wizard, "closehere", `✖️ Close this space (${short(sp.name, 8)})`, "danger"),
            button(wizard, "new", "➕ New space"),
            button(wizard, "list", "📋 List"),
            cancel
          ]
        }
      }
      return {
        text: "**Spaces**: what would you like to do?",
        actions: [button(wizard, "new", "➕ New space"), button(wizard, "close", "✖️ Close a space"), button(wizard, "list", "📋 List"), cancel]
      }
    }
    case "newFolder":
      return { text: `➕ **New space** · new folder in \`${where(rootOf(ctx), ctx.home)}\``, actions: [button(wizard, "new", "⬅ Back"), cancel] }
    case "name":
      return {
        text: `➕ **New space** · \`${where(step.folder, ctx.home)}\``,
        actions: [button(wizard, "un", `✅ Use "${short(step.suggested, 18)}"`, "success"),
          ...others(ctx).map((agent) => button(wizard, `un${agent.index}`, `${agent.emoji} Use it with ${agent.name}`)),
          button(wizard, "new", "⬅ Back"), cancel]
      }
    case "folder": {
      const atRoot = insideHome(step.dir, ctx.home, true) === rootOf(ctx)
      const pages = Math.max(1, Math.ceil(listFolders(step.dir, ctx.home).length / perPage))
      return {
        text: `➕ **New space**: which folder?\n📂 \`${shown(step.dir, ctx.home)}\`${step.entries.length === 0 ? " (no folders inside)" : ""}`,
        actions: [
          button(wizard, "nf", "🆕 New folder…"),
          ...step.entries.map((path, index) => button(wizard, `o${index}`, `📁 ${path.split(sep).at(-1)!}`)),
          ...(step.page > 0 ? [button(wizard, "p-", "◀")] : []),
          ...(step.page < pages - 1 ? [button(wizard, "p+", "▶")] : []),
          button(wizard, "use", "✅ Use this folder", "success"),
          ...(atRoot ? [] : [button(wizard, "up", "⬆ Up")]),
          cancel
        ]
      }
    }
    case "creating":
      return { text: `⏳ Making **${step.name}**…`, actions: [] }
    case "created":
      return { text: `✅ **${step.name}** · \`${step.folder}\``, actions: [], links: open(step.topic, step.name) }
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
        actions: [button(wizard, "yes", "Close it", "danger"), button(wizard, step.back, "⬅ Back")]
      }
    }
    case "closed":
      return { text: `✖️ Closed **${step.name}**.`, actions: [] }
    case "list":
      return {
        text: ctx.spaces.length === 0
          ? "No spaces yet."
          : ["📋 **Spaces**", ...ctx.spaces.map((sp) =>
            `• **${sp.name}**: ${sp.tabs.length === 0 ? "no tabs" : sp.tabs.map(tabLine).join(", ")}`
          )].join("\n"),
        actions: [button(wizard, "menu", "⬅ Back")],
        // One button per space: a tap opens its topic.
        links: ctx.spaces.slice(0, maxLinks).flatMap((sp) => open(sp.topic, sp.name))
      }
    case "tabs": {
      const sp = space(step.topic)
      const tabs = sp?.tabs ?? []
      const now = currentTab(step.topic, ctx)
      return {
        text: `**${sp?.name ?? "This space"}**: tabs`,
        actions: [
          button(wizard, "tnew", "➕ New tab"),
          ...others(ctx).map((agent) => button(wizard, `tnew${agent.index}`, `➕ New ${agent.emoji} ${agent.name} tab`)),
          // The tab the owner talks to is the likely one to close; the others are a tap further.
          ...(now === undefined
            ? tabs.length === 0 ? [] : [button(wizard, "tclose", "✖️ Close a tab")]
            : [button(wizard, "tcur", `✖️ Close tab ${short(now.label, 14)}`, "danger"), ...(tabs.length > 1 ? [button(wizard, "tclose", "Other tab…")] : [])]),
          button(wizard, "tlist", "📋 Tabs"),
          cancel
        ]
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
      return { text: step.text, actions: [], links: open(step.topic, space(step.topic ?? "")?.name ?? "the space") }
    case "cancelled":
      return { text: "Cancelled.", actions: [] }
    case "expired":
      return { text: "⌛ This expired; send /space again.", actions: [] }
  }
}

const currentTab = (topic: string, ctx: Context) => {
  const thread = ctx.current?.(topic)
  return thread === undefined ? undefined : ctx.spaces.find((sp) => sp.topic === topic)?.tabs.find((tab) => tab.thread === thread)
}

const folderStep = (dir: string, page: number, home: string): Step => {
  const all = listFolders(dir, home)
  const last = Math.max(0, Math.ceil(all.length / perPage) - 1)
  const at = Math.min(Math.max(0, page), last)
  return { kind: "folder", dir, page: at, entries: all.slice(at * perPage, (at + 1) * perPage) }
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

const askName: Effect = { kind: "ask", prompt: "Or reply with another name" }
/** After the name, the space is made at once: no first task (the owner writes in its topic). */
const create = (wizard: Wizard, name: string, folder: string, make: boolean, agent?: string): Outcome =>
  go(wizard, { kind: "creating", name }, { kind: "create", name, folder, make, ...(agent === undefined ? {} : { agent }) })

/** A button press. An action that does not fit the step changes nothing. */
export const press = (wizard: Wizard, action: string, ctx: Context): Outcome => {
  if (ctx.now > wizard.expires) return go(wizard, { kind: "expired" })
  const step = wizard.step
  if (action === "x") return go(wizard, { kind: "cancelled" })
  if (action === "menu") return go(wizard, { kind: "menu" })
  switch (step.kind) {
    case "menu":
      if (action === "new") return go(wizard, folderStep(rootOf(ctx), 0, ctx.home))
      if (action === "close") return go(wizard, closeStep(0, ctx))
      if (action === "list") return go(wizard, { kind: "list" })
      if (action === "closehere" && wizard.here !== undefined) {
        // As /exit: at once with one tab, else a confirm that lists them.
        const sp = ctx.spaces.find((s) => s.topic === wizard.here)
        if (sp === undefined) return go(wizard, { kind: "said", text: "That space is gone already." })
        if (sp.tabs.length <= 1) return go(wizard, { kind: "closed", name: sp.name }, { kind: "closeSpace", topic: sp.topic })
        return go(wizard, { kind: "confirm", topic: sp.topic, back: "menu" })
      }
      break
    case "folder": {
      if (action === "nf") return go(wizard, { kind: "newFolder" }, { kind: "ask", prompt: "Name of the new folder?" })
      if (action === "p-" || action === "p+") return go(wizard, folderStep(step.dir, step.page + (action === "p+" ? 1 : -1), ctx.home))
      if (action === "up") {
        // Never above the root.
        const root = rootOf(ctx)
        const parent = insideHome(join(step.dir, ".."), ctx.home, true)
        const fine = parent !== undefined && (parent === root || parent.startsWith(root + sep))
        return fine ? go(wizard, folderStep(parent, 0, ctx.home)) : { wizard }
      }
      if (action === "use") {
        const folder = insideHome(step.dir, ctx.home, true)
        if (folder === undefined) return { wizard }
        return go(wizard, nameStep(folder, false, ctx), askName)
      }
      const open = /^o(\d+)$/.exec(action)
      const target = open === null ? undefined : step.entries[Number(open[1])]
      const folder = target === undefined ? undefined : insideHome(target, ctx.home)
      if (folder !== undefined) return go(wizard, folderStep(folder, 0, ctx.home))
      break
    }
    case "newFolder":
      if (action === "new") return go(wizard, folderStep(rootOf(ctx), 0, ctx.home))
      break
    case "name":
      if (action === "new") return go(wizard, folderStep(rootOf(ctx), 0, ctx.home))
      if (action === "un" || agentIn(action, "un", ctx) !== undefined) {
        return create(wizard, step.suggested, step.folder, step.make, agentIn(action, "un", ctx))
      }
      break
    case "close": {
      if (action === "q-" || action === "q+") return go(wizard, closeStep(Math.max(0, step.page + (action === "q+" ? 1 : -1)), ctx))
      const pick = /^s(\d+)$/.exec(action)
      const topic = pick === null ? undefined : step.topics[Number(pick[1])]
      if (topic !== undefined) return go(wizard, { kind: "confirm", topic, back: "close" })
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
      if (action === "tnew" || agentIn(action, "tnew", ctx) !== undefined) {
        const agent = agentIn(action, "tnew", ctx)
        return go(wizard, { kind: "said", text: "➕ Opening a new tab…", topic: step.topic }, {
          kind: "newTab",
          topic: step.topic,
          ...(agent === undefined ? {} : { agent })
        })
      }
      if (action === "tclose") {
        const tabs = ctx.spaces.find((s) => s.topic === step.topic)?.tabs ?? []
        return go(wizard, { kind: "tabClose", topic: step.topic, threads: tabs.slice(0, 3 * perPage).map((tab) => tab.thread) })
      }
      if (action === "tlist") return go(wizard, { kind: "tabList", topic: step.topic })
      if (action === "tcur") {
        const tab = currentTab(step.topic, ctx)
        if (tab === undefined) return go(wizard, { kind: "said", text: "That tab is gone already." })
        return go(wizard, { kind: "said", text: `✖️ Closed **${tab.label}**.` }, { kind: "closeTab", thread: tab.thread })
      }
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
export const waitsForText = (wizard: Wizard) => ["newFolder", "name"].includes(wizard.step.kind)

/** The owner's typed answer: a new folder's name, or the space's name. */
export const typed = (wizard: Wizard, text: string, ctx: Context): Outcome => {
  if (ctx.now > wizard.expires) return go(wizard, { kind: "expired" })
  const step = wizard.step
  if (step.kind === "newFolder" || step.kind === "name") {
    const name = folderName(text)
    if (name === "") return go(wizard, step, { kind: "ask", prompt: "That has no letters or digits; another?" })
    if (step.kind === "newFolder") {
      // <root>/<name>: an existing folder is used as it is; a file of that name is no folder.
      const folder = join(rootOf(ctx), name)
      if (existsSync(folder) && insideHome(folder, ctx.home) === undefined) {
        return go(wizard, step, { kind: "ask", prompt: `${where(folder, ctx.home)} is not a folder; another name?` })
      }
      return go(wizard, nameStep(folder, !existsSync(folder), ctx), askName)
    }
    return create(wizard, freeName(name, ctx.spaces), step.folder, step.make)
  }
  return { wizard }
}
