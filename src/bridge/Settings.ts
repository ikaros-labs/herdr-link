/**
 * This machine's settings, changed from the chat (`/settings`): how the
 * owner's messages are acknowledged, whether prompts typed at the computer
 * are shown in the chat, the permission mode and model of new
 * Claude tabs, where new spaces' folders go, (Telegram) whether a forum
 * topic stands for a tab or a space, and whether a closed tab's thread is
 * deleted at once or kept a week in the archive, and whether Claude's
 * background-task notices show as one line each or not at all.
 *
 * Each value comes from `settings.json` in the state folder when the owner
 * set it there ("set here"), else from the config's `[settings]` ("from
 * config"), else the built-in default. The bridge reads the file when it
 * needs a value, so a change applies at once, without a restart.
 */
import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, sep } from "node:path"
import type { Settings as ConfigSettings } from "../Config.ts"
import { stateDir } from "./LocalState.ts"

export type Key = "ack" | "mirror" | "claude_mode" | "claude_model" | "folders" | "topics" | "closed" | "task_notices"
export const keys: ReadonlyArray<Key> = ["ack", "mirror", "claude_mode", "claude_model", "folders", "topics", "closed", "task_notices"]
export type Ack = "message" | "reaction" | "none"
export type Source = "here" | "config" | "default"

export const file = () => join(stateDir(), "settings.json")

const home = () => process.env.HOME ?? homedir()

/** `~` and `~/x` as real paths. */
export const expandHome = (folder: string, base = home()) => folder.trim().replace(/^~(?=\/|$)/, base)

/** A folder for new spaces: `~` or a folder inside it (symlinks resolved); else why not. */
export const checkFolder = (given: string, base = home()): { readonly folder: string } | { readonly problem: string } => {
  const path = expandHome(given, base)
  if (!path.startsWith("/")) return { problem: "give a folder such as ~/Projects" }
  let real: string
  try {
    real = realpathSync(path)
    if (!statSync(real).isDirectory()) return { problem: `${given} is not a folder` }
  } catch {
    return { problem: `${given} does not exist` }
  }
  const realHome = realpathSync(base)
  if (real !== realHome && !real.startsWith(realHome + sep)) return { problem: "it must be ~ or a folder inside it" }
  return { folder: real }
}

/** `/home/me/x` as `~/x`. */
export const shortFolder = (folder: string, base = home()) =>
  folder === base ? "~" : folder.startsWith(base + sep) ? `~/${folder.slice(base.length + 1)}` : folder

interface Def {
  readonly label: string
  readonly fallback: string
  readonly choices: ReadonlyArray<{ readonly value: string; readonly label: string }>
  /** A typed value is taken too; the prompt that asks for it. */
  readonly typed?: string
  /** Why a value is refused, or undefined when it is fine. */
  readonly check: (value: string) => string | undefined
}

const claudeModes = ["default", "bypassPermissions", "acceptEdits", "manual", "plan", "auto", "dontAsk"]

export const defs: Readonly<Record<Key, Def>> = {
  ack: {
    label: "Acknowledgement",
    fallback: "message",
    choices: [
      { value: "message", label: "⏳ A reply that shows progress" },
      { value: "reaction", label: "👀 A reaction" },
      { value: "none", label: "Nothing" }
    ],
    check: (value) => (["message", "reaction", "none"].includes(value) ? undefined : "one of message, reaction, none")
  },
  mirror: {
    label: "Mirror desk prompts",
    fallback: "on",
    choices: [
      { value: "on", label: "On: shown in the tab's thread" },
      { value: "off", label: "Off" }
    ],
    check: (value) => (value === "on" || value === "off" ? undefined : "on or off")
  },
  claude_mode: {
    label: "Mode of new Claude tabs",
    fallback: "default",
    choices: [
      { value: "default", label: "Claude's own settings" },
      { value: "bypassPermissions", label: "Bypass permissions" },
      { value: "acceptEdits", label: "Accept edits" },
      { value: "manual", label: "Manual (asks)" },
      { value: "plan", label: "Plan" }
    ],
    check: (value) => (claudeModes.includes(value) ? undefined : `one of ${claudeModes.join(", ")}`)
  },
  claude_model: {
    label: "Model of new Claude tabs",
    fallback: "default",
    // The aliases `claude --help` documents; any full model name can be typed.
    choices: [
      { value: "default", label: "Claude's own default" },
      { value: "fable", label: "fable" },
      { value: "opus", label: "opus" },
      { value: "sonnet", label: "sonnet" }
    ],
    typed: "Model name? (an alias or a full name, e.g. claude-opus-5-5)",
    check: (value) =>
      /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/u.test(value) ? undefined : "letters, digits and . _ - : [ ] only, such as opus or claude-opus-5-5"
  },
  folders: {
    label: "Folder for new spaces",
    fallback: "~",
    choices: [{ value: "~", label: "~ (home)" }],
    typed: "Folder? (~ or a folder inside it, e.g. ~/Projects)",
    check: (value) => {
      const checked = checkFolder(value)
      return "problem" in checked ? checked.problem : undefined
    }
  },
  topics: {
    label: "Telegram topics",
    fallback: "tab",
    choices: [
      { value: "tab", label: "One per tab" },
      { value: "space", label: "One per space, its tabs inside" }
    ],
    check: (value) => (value === "tab" || value === "space" ? undefined : "tab or space")
  },
  closed: {
    label: "Closed tabs' topics",
    fallback: "delete",
    choices: [
      { value: "delete", label: "🗑 Deleted at once" },
      { value: "archive", label: "📦 Archived, deleted after 7 days" }
    ],
    check: (value) => (value === "delete" || value === "archive" ? undefined : "delete or archive")
  },
  task_notices: {
    label: "Background task notices",
    fallback: "compact",
    choices: [
      { value: "compact", label: "⚙️ One line each" },
      { value: "off", label: "Off" }
    ],
    check: (value) => (value === "compact" || value === "off" ? undefined : "compact or off")
  }
}

/** What the owner set from the chat; anything unreadable or invalid is ignored. */
export const overrides = (path = file()): Partial<Record<Key, string>> => {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return {}
  }
  const out: Partial<Record<Key, string>> = {}
  if (typeof raw !== "object" || raw === null) return out
  for (const key of keys) {
    const value = (raw as Record<string, unknown>)[key]
    if (typeof value === "string" && defs[key].check(value) === undefined) out[key] = value
  }
  return out
}

const write = (values: Partial<Record<Key, string>>, path = file()) => {
  const dir = path.slice(0, path.lastIndexOf("/"))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}`
  writeFileSync(temporary, `${JSON.stringify(values, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, path)
}

export interface Value {
  readonly key: Key
  readonly value: string
  readonly source: Source
}

/** A setting's value now, and where it comes from. */
export const get = (config: ConfigSettings | undefined, key: Key, path = file()): Value => {
  const here = overrides(path)[key]
  if (here !== undefined) return { key, value: here, source: "here" }
  const fromConfig = config?.[key]
  if (fromConfig !== undefined && defs[key].check(fromConfig) === undefined) return { key, value: fromConfig, source: "config" }
  return { key, value: defs[key].fallback, source: "default" }
}

/** Sets a value from the chat, or (`value` undefined) goes back to the config's. A refused value says why. */
export const set = (key: Key, value: string | undefined, path = file()): string | undefined => {
  const values = { ...overrides(path) }
  if (value === undefined) delete values[key]
  else {
    const trimmed = value.trim()
    const problem = defs[key].check(trimmed)
    if (problem !== undefined) return problem
    values[key] = trimmed
  }
  write(values, path)
  return undefined
}

/** The flags a new Claude gets from the settings: `--permission-mode` and `--model`, unless its argv sets them already. */
export const claudeFlags = (argv: ReadonlyArray<string>, mode: string, model: string): Array<string> => {
  const has = (...flags: Array<string>) => argv.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)))
  return [
    ...(mode === "default" || has("--permission-mode", "--dangerously-skip-permissions") ? [] : ["--permission-mode", mode]),
    ...(model === "default" || has("--model") ? [] : ["--model", model])
  ]
}
