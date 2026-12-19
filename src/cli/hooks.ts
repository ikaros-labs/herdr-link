/**
 * Installs the shared agent hook for Claude Code (`~/.claude/settings.json`,
 * backed up once) and Grok (`~/.grok/hooks/herdr-link.json`). Idempotent;
 * other hooks are left alone.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { hookFile } from "./paths.ts"

/** Grok's events; Claude Code also gets UserPromptSubmit (prompts typed at the computer, mirrored to the chat). */
const events = ["Stop", "StopFailure", "Notification", "PreToolUse"] as const
const claudeEvents = [...events, "UserPromptSubmit"] as const
/** Ours, including the name it had before the project was renamed. */
const markers = ["herdr-link-hook.mjs", "herdr-bridge-hook.mjs"]
const claudeSettings = join(homedir(), ".claude", "settings.json")
const grokDir = join(homedir(), ".grok")
const grokHooks = join(grokDir, "hooks", "herdr-link.json")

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

/** Which agents have the hook, pointing at this install. */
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
  return { claude, grok } as const
}
