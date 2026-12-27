/**
 * What is particular to Codex (OpenAI's CLI), seen live on 0.180.0. Pure
 * functions; `Bridge.ts` calls them for Codex tabs only.
 *
 * - Title (OSC 0): `<spinner> <thread name> | <project>`; while it waits for
 *   the owner `[ ! ] Action Required | <thread name> | <project>`, blinking
 *   with `[ . ]`. No thread name yet (a new session, after `/new`): the
 *   project alone. The name is the first prompt, cut, for a few seconds, then
 *   one Codex makes up. Name and project are cut to 48 and 24 characters,
 *   the last three `...`.
 * - Hooks run in Codex's shared app-server daemon, whose environment is that
 *   of whichever tab started it: `HC_TERMINAL_ID` there names the wrong tab.
 *   They carry a session id instead, matched to a terminal by what its screen
 *   shows (`showsPrompt`, `showsReply`).
 * - Approval prompts say their own keys (`1. Yes, proceed (y)`), which vary
 *   by prompt, and the status has no text: both are read from the screen.
 */
import { existsSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import type { Agent } from "../Config.ts"
import type { Terminal } from "../core/Methods.ts"

/** An agent that runs Codex (its program, or its template, is `codex`). */
export const isCodexAgent = (agent: Agent) => (agent.argv?.[0] ?? agent.template ?? "").split("/").at(-1) === "codex"

/** Codex runs in this terminal, configured as an agent or not. */
export const isCodexTerminal = (terminal: Terminal) =>
  terminal.status != null
    ? terminal.status.app === "codex"
    : terminal.foreground?.name === "codex" || Object.values(terminal.records ?? {}).some((record) => record.app === "codex")

// Titles.

const graphemes = (text: string) => [...new Intl.Segmenter().segment(text)].map((s) => s.segment)

/** A project's name as the title shows it: 24 characters at most, the last three `...` when cut. */
export const cutProject = (name: string, max = 24) => {
  const all = graphemes(name)
  return all.length <= max ? name : `${all.slice(0, max - 3).join("")}...`
}

/**
 * The names Codex may give the project of a folder: its git root's, else that
 * of the nearest folder with a `.codex`, else its own.
 */
export const projectNames = (cwd: string, exists: (path: string) => boolean = existsSync): ReadonlyArray<string> => {
  const names = [basename(cwd)]
  for (const marker of [".codex", ".git"]) {
    for (let folder = cwd;; folder = dirname(folder)) {
      if (exists(join(folder, marker))) {
        names.unshift(basename(folder))
        break
      }
      if (dirname(folder) === folder) break
    }
  }
  return [...new Set(names)].filter((name) => name !== "")
}

/** The thread name in a Codex title; undefined while it has none. The last ` | ` part goes only when it is the project. */
export const threadName = (title: string, projects: ReadonlyArray<string>): string | undefined => {
  const cut = new Set(projects.map((name) => cutProject(name).replace(/\s+/g, " ").trim()))
  let rest = title
    .replace(/^[\s●\u2800-\u28FF]+/u, "")
    .replace(/^\[ [!.] \] Action Required(?: \| |$)/, "")
    .replace(/\s+/g, " ")
    .trim()
  const last = rest.lastIndexOf(" | ")
  if (last >= 0 && cut.has(rest.slice(last + 3))) rest = rest.slice(0, last).trim()
  return rest === "" || cut.has(rest) || /^codex$/i.test(rest) ? undefined : rest
}

// Which terminal a session is in: what its screen shows.

/** Letters and digits only: the screen wraps lines and renders Markdown. */
const bare = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")
/** Shorter pieces than this may be on any screen. */
const enough = 12

/** The screen shows this prompt as submitted: a long line of it, or (a short one) exactly it after `›`. */
export const showsPrompt = (screen: string, prompt: string) => {
  const lines = prompt.split("\n").map(bare).filter((line) => line !== "")
  const long = lines.filter((line) => line.length >= enough)
  if (long.length > 0) {
    const shown = bare(screen)
    // Its first lines scroll away and a long line may be cut: any of the outer ones will do.
    return [...long.slice(0, 3), ...long.slice(-3)].some((line) => shown.includes(line.slice(0, 80)) || shown.includes(line.slice(-80)))
  }
  const whole = prompt.replace(/\s+/g, " ").trim()
  return whole !== "" && screen.split("\n").some((line) => /^\s*›/.test(line) && line.replace(/^\s*›/, "").replace(/\s+/g, " ").trim() === whole)
}

/** The screen shows the end of this reply (false for one too short to tell). */
export const showsReply = (screen: string, reply: string) => {
  const end = bare(reply).slice(-60)
  return end.length >= enough && bare(screen).includes(end)
}

// Dialogs.

/** A startup dialog in the terminal's records (`startup/trust`, `startup/hooks`, `startup/update`): Codex has no status yet. */
export const startupDialog = (records: Terminal["records"]): string | undefined =>
  Object.entries(records ?? {}).find(([id, record]) => id.startsWith("startup/") && record.state === "blocked")?.[0].slice("startup/".length)

export const startupText = (dialog: string) => {
  const what = dialog === "hooks"
    ? "review its hooks (herdr-link's among them; without them its replies don't reach the chat): choose **Trust all and continue** if you know them all"
    : dialog === "trust"
    ? "say whether it may work in this folder"
    : dialog === "update"
    ? "say whether to update it"
    : "answer a question"
  return `⚠️ Codex is waiting at startup: it asks you to ${what}. Answer it in herdr; \`/screen\` shows it.`
}

/**
 * A choice on screen in place of the composer. Text sent to it would be lost
 * and its Enter would pick the highlighted choice. `plan` is the one after a
 * plan (`esc` keeps planning).
 */
export const openDialog = (screen: string): "plan" | "other" | undefined => {
  const lines = screen.split("\n").filter((line) => line.trim() !== "").slice(-14)
  const footer = lines.at(-1) ?? ""
  if (!/\benter\b.*\b(select|confirm|continue|submit)\b|\benter to (confirm|submit)/i.test(footer)) return undefined
  return lines.some((line) => /Implement this plan\?/.test(line)) ? "plan" : "other"
}

export interface Approval {
  /** The question, its reason and the command, as on screen. */
  readonly text: string
  readonly allow: string
  readonly always?: string
  readonly deny: string
}

/** The approval prompt on screen, with the key each choice names; undefined unless all of it is there. */
export const approval = (screen: string): Approval | undefined => {
  const lines = screen.split("\n").map((line) => line.trimEnd()).filter((line) => line.trim() !== "")
  let end = lines.length - 1
  while (end >= 0 && !/enter to confirm/i.test(lines[end]!)) end--
  if (end < lines.length - 3 || end < 0) return undefined
  const start = lines.findLastIndex((line, index) => index < end && /^\s*(Would you like to|Do you want to)\b/.test(line))
  if (start < 0) return undefined
  const block = lines.slice(start, end)
  const first = block.findIndex((line) => /^\s*›?\s*1\.\s/.test(line))
  if (first < 0) return undefined
  // A long choice wraps: its key is at the end of its last line.
  const choices: Array<string> = []
  for (const line of block.slice(first)) {
    if (/^\s*›?\s*\d\.\s/.test(line)) choices.push(line.replace(/^\s*›?\s*\d\.\s+/, ""))
    else choices[choices.length - 1] += ` ${line.trim()}`
  }
  const keyed = choices.flatMap((choice) => {
    const match = /^(.*)\s\(([a-z]|esc)\)$/.exec(choice.trim())
    return match === null ? [] : [{ label: match[1]!, key: match[2]! }]
  })
  const allow = keyed.find((choice) => /^Yes\b/.test(choice.label) && !/don't ask again|session|auto review|in the future/i.test(choice.label))
  const always = keyed.find((choice) => /^Yes\b/.test(choice.label) && /don't ask again|for this session/i.test(choice.label))
  const deny = keyed.find((choice) => /^No\b/.test(choice.label) && choice.key === "esc") ?? keyed.find((choice) => /^No\b/.test(choice.label))
  if (allow === undefined || deny === undefined) return undefined
  const asked = block.slice(0, first).map((line) => line.trim()).filter((line) => !/^Environment: local$/.test(line))
  const command = asked.findIndex((line) => line.startsWith("$ "))
  const text = command < 0
    ? asked.join("\n")
    : [...asked.slice(0, command), "```", ...asked.slice(command).map((line) => line.replaceAll("```", "'''")), "```"].join("\n")
  return { text, allow: allow.key, ...(always === undefined ? {} : { always: always.key }), deny: deny.key }
}
