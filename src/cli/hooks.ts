/**
 * Installs the shared agent hook for Claude Code (`~/.claude/settings.json`,
 * backed up once), Grok (`~/.grok/hooks/herdr-link.json`) and Codex
 * (`~/.codex/hooks.json`, backed up once). Idempotent; other hooks are left
 * alone.
 *
 * Codex runs a hook only after its user trusted it, in Codex; the trust is of
 * the exact definition at its exact place in the file, so ours is the same in
 * every version (through the `current` link) and never moves. Whether it is
 * trusted is only read here, from Codex's `config.toml`: granting it is the
 * user's to do, never ours.
 */
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { hookFile } from "./paths.ts"
import { onPath } from "./probe.ts"

/** Grok's events; Claude Code also gets UserPromptSubmit (prompts typed at the computer, mirrored to the chat). */
const events = ["Stop", "StopFailure", "Notification", "PreToolUse"] as const
const claudeEvents = [...events, "UserPromptSubmit"] as const
/** Ours, including the name it had before the project was renamed. */
const markers = ["herdr-link-hook.mjs", "herdr-bridge-hook.mjs"]
const claudeSettings = join(homedir(), ".claude", "settings.json")
const grokDir = join(homedir(), ".grok")
const grokHooks = join(grokDir, "hooks", "herdr-link.json")
/** Codex has no Notification or StopFailure; what those say is read from its status. */
const codexEvents = { Stop: "stop", PreToolUse: "pre_tool_use", UserPromptSubmit: "user_prompt_submit" } as const
const codexDir = process.env.CODEX_HOME || join(homedir(), ".codex")
const codexHooks = join(codexDir, "hooks.json")

/** What the user does to let the hook run. */
export const trustSteps: ReadonlyArray<string> = [
  "Codex runs a new hook only once you trust it: start `codex` in a terminal; at \"Hooks need review\", review herdr-link's three (or trust all, if you know them all)",
  "No such question? Type /hooks in Codex and trust them there. Then restart the Codex sessions already open"
]

interface Hook {
  readonly type?: string
  readonly command?: string
}
interface Group {
  readonly hooks?: ReadonlyArray<Hook>
}

const isOurs = (hook: Hook) => markers.some((marker) => String(hook.command ?? "").includes(marker))
const entry = (hook: string) => ({ hooks: [{ type: "command", command: `node '${hook}'`, timeout: 10 }] })

const withoutOurs = (groups: ReadonlyArray<Group> = []) =>
  groups.map((group) => ({ ...group, hooks: (group.hooks ?? []).filter((hook) => !isOurs(hook)) }))
    .filter((group) => group.hooks.length > 0)

/**
 * `hook`: the hook script to run (default: this install's). `create`: write a
 * Claude Code settings file when there is none yet (Claude installed, never
 * configured), instead of skipping it.
 */
export const install = (remove = false, options: { readonly hook?: string; readonly create?: boolean } = {}): Array<string> => {
  const hook = options.hook ?? hookFile
  const done: Array<string> = []
  if (!remove && options.create === true && !existsSync(claudeSettings)) {
    mkdirSync(dirname(claudeSettings), { recursive: true })
    writeFileSync(claudeSettings, "{}\n")
  }
  if (existsSync(claudeSettings)) {
    const settings = JSON.parse(readFileSync(claudeSettings, "utf8"))
    const backup = `${claudeSettings}.before-herdr-link`
    if (!existsSync(backup)) copyFileSync(claudeSettings, backup)
    settings.hooks ??= {}
    for (const event of claudeEvents) {
      const groups: Array<unknown> = withoutOurs(settings.hooks[event])
      if (!remove) groups.push(entry(hook))
      if (groups.length === 0) delete settings.hooks[event]
      else settings.hooks[event] = groups
    }
    writeFileSync(claudeSettings, `${JSON.stringify(settings, null, 2)}\n`)
    done.push(`Claude Code: ${claudeSettings} (backup: settings.json.before-herdr-link)`)
  }
  if (codexInstalled() && (!remove || existsSync(codexHooks)) && writeCodex(hook, remove)) {
    done.push(`Codex: ${codexHooks}${existsSync(`${codexHooks}.before-herdr-link`) ? " (backup: hooks.json.before-herdr-link)" : ""}`)
  }
  rmSync(join(grokDir, "hooks", "herdr-bridge.json"), { force: true }) // the old name
  if (remove) {
    rmSync(grokHooks, { force: true })
    done.push(`Grok: removed ${grokHooks}`)
  } else if (existsSync(grokDir)) {
    mkdirSync(dirname(grokHooks), { recursive: true })
    writeFileSync(grokHooks, `${JSON.stringify({ hooks: Object.fromEntries(events.map((e) => [e, [entry(hook)]])) }, null, 2)}\n`)
    done.push(`Grok: ${grokHooks}`)
  }
  return done
}

export const codexInstalled = () => existsSync(codexDir) || onPath("codex")

const codexEntry = (hook: string) => ({ type: "command", command: `node '${hook}' --codex`, timeout: 10 })

type CodexFile = { hooks?: Record<string, ReadonlyArray<Group>> }
const readCodex = (): CodexFile => existsSync(codexHooks) ? JSON.parse(readFileSync(codexHooks, "utf8")) : {}

/** Our hooks in Codex's file for an event, with their places. */
const ourCodex = (file: CodexFile, event: string) =>
  (file.hooks?.[event] ?? []).flatMap((group, g) =>
    (group.hooks ?? []).flatMap((hook, h) => isOurs(hook) ? [{ group: g, handler: h, hook, matcher: (group as { matcher?: unknown }).matcher }] : [])
  )

/** Exactly our definition, once. */
const codexCurrent = (file: CodexFile, event: string, hook: string) => {
  const ours = ourCodex(file, event)
  return ours.length === 1 && ours[0]!.matcher === undefined && JSON.stringify(ours[0]!.hook) === JSON.stringify(codexEntry(hook))
}

/** Adds or removes ours; false when there was nothing to do. A right one is left where it is (its trust is tied to its place). */
const writeCodex = (hook: string, remove: boolean) => {
  const file = readCodex()
  const names = Object.keys(codexEvents)
  if (names.every((event) => remove ? ourCodex(file, event).length === 0 : codexCurrent(file, event, hook))) return false
  const hooks: Record<string, ReadonlyArray<Group>> = { ...file.hooks }
  for (const event of names) {
    if (!remove && codexCurrent(file, event, hook)) continue
    const groups = [...withoutOurs(hooks[event]), ...(remove ? [] : [{ hooks: [codexEntry(hook)] }])]
    if (groups.length === 0) delete hooks[event]
    else hooks[event] = groups
  }
  mkdirSync(codexDir, { recursive: true })
  const backup = `${codexHooks}.before-herdr-link`
  if (existsSync(codexHooks) && !existsSync(backup)) copyFileSync(codexHooks, backup)
  writeFileSync(codexHooks, `${JSON.stringify({ ...file, hooks }, null, 2)}\n`)
  return true
}

/** The hash Codex records for a trusted hook: of its definition, keys sorted. */
export const codexTrustHash = (event: string, hook: { readonly command: string; readonly timeout: number }) =>
  `sha256:${createHash("sha256").update(JSON.stringify({
    event_name: event,
    hooks: [{ async: false, command: hook.command, timeout: hook.timeout, type: "command" }]
  })).digest("hex")}`

/** Whether Codex's config says the user trusted ours, as it is now. */
const codexTrusted = (file: CodexFile, hook: string) => {
  const config = join(codexDir, "config.toml")
  const text = existsSync(config) ? readFileSync(config, "utf8") : ""
  return Object.entries(codexEvents).every(([event, name]) => {
    const [ours] = ourCodex(file, event)
    if (ours === undefined) return false
    const key = JSON.stringify(`${codexHooks}:${name}:${ours.group}:${ours.handler}`)
    // `[hooks.state."<key>"]` and its lines, or `"<key>" = { … }`.
    const at = [`[hooks.state.${key}]`, `${key} = {`].map((start) => text.indexOf(start)).find((index) => index >= 0)
    if (at === undefined) return false
    const rest = text.slice(at + key.length)
    const state = rest.slice(0, /\n\s*(\[|")/.exec(rest)?.index)
    return state.includes(codexTrustHash(name, codexEntry(hook))) && !/enabled\s*=\s*false/.test(state)
  })
}

const codexStatus = (hook: string) => {
  if (!codexInstalled()) return "absent"
  const file = readCodex()
  const names = Object.keys(codexEvents)
  if (names.every((event) => ourCodex(file, event).length === 0)) return "missing"
  if (!names.every((event) => codexCurrent(file, event, hook))) return "stale"
  return codexTrusted(file, hook) ? "ok" : "untrusted"
}

/** Which agents have the hook, pointing at this install (`untrusted`: Codex has it, its user has not allowed it yet). */
export const status = (hook = hookFile) => {
  const claude = existsSync(claudeSettings)
    ? (() => {
      const settings = JSON.parse(readFileSync(claudeSettings, "utf8"))
      const commands = claudeEvents.flatMap((event) =>
        ((settings.hooks?.[event] ?? []) as ReadonlyArray<Group>).flatMap((g) => g.hooks ?? []).filter(isOurs)
      ).map((hook) => String(hook.command))
      if (commands.length === 0) return "missing"
      const everyEvent = claudeEvents.every((event) =>
        ((settings.hooks?.[event] ?? []) as ReadonlyArray<Group>).some((g) => (g.hooks ?? []).some(isOurs))
      )
      return everyEvent && commands.every((c) => c.includes(hook)) ? "ok" : "stale"
    })()
    : "absent"
  const grok = !existsSync(grokDir)
    ? "absent"
    : !existsSync(grokHooks)
    ? "missing"
    : (() => {
      const text = readFileSync(grokHooks, "utf8")
      return text.includes(hook) && events.every((event) => text.includes(`"${event}"`))
    })()
    ? "ok"
    : "stale"
  return { claude, grok, codex: codexStatus(hook) } as const
}
