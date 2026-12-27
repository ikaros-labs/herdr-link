/**
 * `herdr-link setup | upgrade | rollback | uninstall`: an install a coding
 * agent can do for its owner, without sudo, everything under `$HOME`.
 *
 * `setup` (run as `npx -y @ikaros-labs/herdr-link@latest setup`) checks the
 * Telegram bot and group, pins a copy into `~/.local/share/herdr-link/<version>`
 * with shims in `~/.local/bin`, writes `.env` and `config.toml`, installs the
 * Claude hook and the user service, waits for the bridge to log in and says
 * so in the group. Re-running it repairs; nothing is ever added twice.
 * `upgrade` and `rollback` pin or pick another version and run that
 * version's `setup`, which switches `current` (the old one becomes `previous`).
 *
 * Non-interactive with flags and env, `--json` for step results, exit codes
 * below (documented in INSTALL.md); a hidden token prompt with a terminal.
 */
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { hostname, homedir } from "node:os"
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path"
import { parseArgs, type ParseArgsOptionsConfig } from "node:util"
import { Effect } from "effect"
import * as LocalState from "../bridge/LocalState.ts"
import * as BridgeConfig from "../Config.ts"
import * as Config from "./config.ts"
import * as Hooks from "./hooks.ts"
import {
  configDir,
  configFile,
  envFile,
  installDir,
  packageIn,
  packageName,
  packageRoot,
  pinned,
  shimDir,
  version
} from "./paths.ts"
import * as Probe from "./probe.ts"
import { ask, secret } from "./prompt.ts"
import * as Service from "./service.ts"
import * as Telegram from "./telegram.ts"

export const exitCodes = {
  ok: 0,
  error: 1,
  usage: 2,
  /** No token: no terminal to ask in, none in env, `--token-stdin` or `.env`. */
  needToken: 3,
  /** Telegram refused the token. */
  badToken: 4,
  /** The owner must do something in Telegram first (group, Topics, admin, a message). */
  needHuman: 5,
  /** Node older than 24, or not Linux / macOS. */
  unsupported: 6,
  /** `npm install` of the pinned copy failed. */
  installFailed: 7,
  /** The service didn't start, or the bridge didn't log in to Telegram in time. */
  notConnected: 8,
  /** Installed and connected, but `herdr-link doctor` still reports problems. */
  doctor: 9
} as const

type StepStatus = "ok" | "changed" | "planned" | "warn" | "fail"

export interface Step {
  readonly step: string
  readonly status: StepStatus
  readonly detail: string
  /** What the owner (or their agent) does about it, one action per line. */
  readonly fix?: ReadonlyArray<string>
}

class Stop extends Error {
  constructor(readonly code: number, readonly step: string, message: string, readonly fix?: ReadonlyArray<string>) {
    super(message)
  }
}

/** Secrets that must never be printed: every detail is cleaned of them. */
const secrets = new Set<string>()
export const redact = (text: string) => {
  let out = text
  for (const s of secrets) if (s.length >= 8) out = out.replaceAll(s, "<redacted>")
  return out
}

const reporter = (json: boolean) => {
  const steps: Array<Step> = []
  const mark: Record<StepStatus, string> = { ok: "✓", changed: "✓", planned: "→", warn: "!", fail: "✗" }
  return {
    steps,
    add: (step: Step) => {
      const clean: Step = {
        ...step,
        detail: redact(step.detail),
        ...(step.fix === undefined ? {} : { fix: step.fix.map(redact) })
      }
      steps.push(clean)
      if (json) return
      console.log(`  ${mark[clean.status]} ${clean.step}: ${clean.detail}`)
      clean.fix?.forEach((line, i) => console.log(`      ${clean.fix!.length > 1 ? `${i + 1}. ` : ""}${line}`))
    },
    /** Human mode: free text (doctor's output, a final note). JSON mode: nothing. */
    say: (text: string) => {
      if (!json) console.log(redact(text))
    },
    finish: (code: number, extra: Record<string, unknown> = {}) => {
      if (json) console.log(redact(JSON.stringify({ ok: code === 0, code, version, steps, ...extra }, null, 2)))
      return code
    }
  }
}
type Reporter = ReturnType<typeof reporter>

const run = (file: string, args: ReadonlyArray<string>, options: { env?: NodeJS.ProcessEnv; input?: string } = {}) => {
  const result = spawnSync(file, args, {
    encoding: "utf8",
    env: options.env ?? process.env,
    ...(options.input === undefined ? { stdio: ["ignore", "pipe", "pipe"] } : { input: options.input })
  })
  return { ok: result.status === 0, code: result.status ?? 1, output: `${result.stdout ?? ""}${result.stderr ?? ""}` }
}

// --- Node -------------------------------------------------------------------

/**
 * The Node the service will run: this one, through symlinks. fnm's per-shell
 * folders are temporary, so the real path is used; nvm / fnm / volta paths are
 * tied to one Node version, which is fine until it's removed.
 */
export const stableNode = (execPath: string, real: (p: string) => string = realpathSync) => {
  const path = real(execPath)
  const manager = /[\\/]\.nvm[\\/]/.test(path)
    ? "nvm"
    : /[\\/]fnm[\\/]|fnm_multishells/.test(path)
    ? "fnm"
    : /[\\/]\.volta[\\/]/.test(path)
    ? "volta"
    : /[\\/]_npx[\\/]|^\/tmp[\\/]/.test(path)
    ? "temporary"
    : undefined
  return { path, manager }
}

const nodeMajor = (node: string) => {
  const out = run(node, ["--version"])
  return out.ok ? Number(out.output.trim().replace(/^v/, "").split(".")[0]) : 0
}

// --- The pinned install -----------------------------------------------------

const npmFor = (node: string) => {
  const beside = join(dirname(node), "npm")
  return existsSync(beside) ? beside : "npm"
}

const installedVersion = (folder: string) => {
  try {
    return (JSON.parse(readFileSync(join(packageIn(folder), "package.json"), "utf8")) as { version: string }).version
  } catch {
    return undefined
  }
}

/** Installs a spec (registry spec or tarball) into `<installDir>/<its version>`; returns the version. */
export const installVersion = (spec: string, node: string): string => {
  mkdirSync(installDir, { recursive: true })
  const staging = join(installDir, `.staging-${process.pid}`)
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging)
  writeFileSync(join(staging, "package.json"), "{\"private\": true}\n")
  const target = existsSync(spec) ? resolve(spec) : spec
  const env = { ...process.env, PATH: `${dirname(node)}${delimiter}${process.env.PATH ?? ""}` }
  const out = run(npmFor(node), ["install", "--prefix", staging, "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error", target], { env })
  if (!out.ok) {
    rmSync(staging, { recursive: true, force: true })
    throw new Stop(exitCodes.installFailed, "install", `npm install ${target} failed: ${out.output.trim().split("\n").slice(-6).join(" | ")}`)
  }
  const installed = installedVersion(join(`.staging-${process.pid}`))
  if (installed === undefined) {
    rmSync(staging, { recursive: true, force: true })
    throw new Stop(exitCodes.installFailed, "install", `${target} did not install ${packageName}`)
  }
  const final = join(installDir, installed)
  if (existsSync(final)) {
    const old = join(installDir, `.old-${process.pid}`)
    renameSync(final, old)
    renameSync(staging, final)
    rmSync(old, { recursive: true, force: true })
  } else renameSync(staging, final)
  return installed
}

/**
 * What npx ran setup from, when that was a tarball or a folder: npx's cache
 * folder (the one holding this package's node_modules) records it as a
 * `file:` dependency. A registry spec is pinned to this version instead.
 */
export const npxSource = (root = packageRoot): string | undefined => {
  const folder = resolve(root, ...packageName.split("/").map(() => ".."), "..")
  try {
    const manifest = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as {
      _npx?: unknown
      dependencies?: Record<string, string>
    }
    const spec = manifest.dependencies?.[packageName]
    if (manifest._npx === undefined || spec === undefined || !spec.startsWith("file:")) return undefined
    const path = resolve(folder, spec.slice("file:".length))
    return existsSync(path) ? path : undefined
  } catch {
    return undefined
  }
}

const linkTarget = (name: string) => {
  try {
    return readlinkSync(join(installDir, name))
  } catch {
    return undefined
  }
}

/** Points `<installDir>/<name>` at a version folder, atomically. */
const link = (name: string, to: string) => {
  const temporary = join(installDir, `.${name}-${process.pid}`)
  rmSync(temporary, { force: true })
  symlinkSync(to, temporary)
  renameSync(temporary, join(installDir, name))
}

export const installs = () => ({ current: linkTarget("current"), previous: linkTarget("previous") })

const shimMarker = "# herdr-link shim, written by herdr-link setup"
export const shim = (node: string, bin: string) =>
  `#!/bin/sh\n${shimMarker}\nexec '${node.replaceAll("'", `'\\''`)}' '${bin.replaceAll("'", `'\\''`)}' "$@"\n`
const bins = ["herdr-link", "herdr-link-telegram", "herdr-link-discord"]

// --- Config -----------------------------------------------------------------

export interface ConfigInput {
  readonly owner: string
  readonly group: string
  /** Only with several machines in one group: unset, an existing `machine` is kept. */
  readonly machine?: string | undefined
  readonly env: ReadonlyArray<string>
  readonly transcription: boolean
  /** Codex is installed: it gets a section too. */
  readonly codex?: boolean
}

const header = `# herdr-link config, written by \`herdr-link setup\` (re-run it to repair).
# Secrets live in .env next to this file, never here. Options: config.example.toml.
`

const claudeAgent = `[agents.claude]
template = "claude"
emoji = "✳️"
logo = "claude"
allow = ["1"]          # Claude Code: 1 = Yes
always = ["2"]         # 2 = Yes, and don't ask again
deny = ["esc"]         # esc = No; Claude then asks what to do instead
`

/**
 * The config with setup's keys set, everything else in `before` kept:
 * `machine` (when given), `layout` (core, unless set), the Telegram section, `[transcription]`
 * and the Claude agent (and Codex, when installed) when missing. The same input gives the same text.
 */
export const mergeConfig = (before: string | undefined, input: ConfigInput): string => {
  let text = before ?? header
  if (input.machine !== undefined) text = Config.setKey(text, undefined, "machine", input.machine)
  if (!/^\s*layout\s*=/m.test(text.split(/^\s*\[/m)[0] ?? "")) text = Config.setKey(text, undefined, "layout", "core")
  const section = "adapters.telegram"
  const keys: ReadonlyArray<[string, Config.TomlValue]> = [
    ["command", ["herdr-link-telegram"]],
    ["env", input.env],
    ["owner", input.owner],
    ["group", input.group]
  ]
  if (!Config.hasSection(text, section)) {
    text = `${text.replace(/\n*$/, "")}\n\n[${section}]\n${keys.map(([k, v]) => `${k} = ${Config.tomlValue(v)}`).join("\n")}\n`
  } else for (const [key, value] of keys) text = Config.setKey(text, section, key, value)
  if (input.transcription && !Config.hasSection(text, "transcription")) {
    text = Config.setKey(text, "transcription", "provider", "openai")
  }
  if (!Config.hasSection(text, "agents.claude")) text = `${text.replace(/\n*$/, "")}\n\n${claudeAgent}`
  if (input.codex === true && !Config.hasSection(text, "agents.codex")) text = `${text.replace(/\n*$/, "")}\n\n${Config.codexAgent}\n`
  return text.endsWith("\n") ? text : `${text}\n`
}

const parseConfig = (text: string) =>
  Effect.runSync(
    Effect.match(BridgeConfig.parse(text, configFile), {
      onFailure: (error) => ({ ok: false as const, error: error.message }),
      onSuccess: (config) => ({ ok: true as const, config })
    })
  )

/** Writes a file readable by the owner only, if its text changed. */
const writePrivate = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const same = existsSync(file) && readFileSync(file, "utf8") === text
  if (!same) writeFileSync(file, text, { mode: 0o600 })
  chmodSync(file, 0o600)
  return !same
}

// --- Telegram ---------------------------------------------------------------

const tokenShape = /^\d+:[A-Za-z0-9_-]{30,64}$/

const botFatherSteps = [
  "In Telegram, open @BotFather and send /newbot; pick a name and a username ending in \"bot\".",
  "Copy the token it shows (it looks like 123456789:AA…).",
  "Run setup again in a terminal and paste it at the hidden prompt (or: TELEGRAM_TOKEN=… / --token-stdin)."
]

const groupSteps = (bot: string) => [
  "In Telegram: New Group, add your bot @" + bot + ", create it (a group only you are in is best).",
  "Open the group → its name → Edit (pencil) → turn on Topics → Save.",
  "Group → Administrators → Add Admin → @" + bot + " → keep Manage Topics on → Save.",
  "Write any message in the group (so the bot sees it and you).",
  "Open your private chat with @" + bot + " and press Start (your control room).",
  "Run setup again."
]

const problemSteps = (bot: string): Record<Telegram.GroupProblem, string> => ({
  topics: "Open the group → its name → Edit (pencil) → turn on Topics → Save.",
  admin: `Group → Administrators → Add Admin (or tap @${bot}) → turn on Manage Topics → Save.`
})

interface TelegramResult {
  readonly bot: Telegram.Bot
  readonly group: Telegram.Chat
  readonly owner: string
}

/** Checks the bot, finds the group and the owner. Throws `Stop` with the owner's steps. */
const checkTelegram = async (
  report: Reporter,
  token: string,
  options: { group?: string | undefined; owner?: string | undefined }
): Promise<TelegramResult> => {
  const call = Telegram.api(token)
  let bot: Telegram.Bot
  try {
    bot = await call<Telegram.Bot>("getMe")
  } catch (error) {
    if (error instanceof Telegram.TelegramError && (error.code === 401 || error.code === 404)) {
      throw new Stop(exitCodes.badToken, "token", "Telegram rejects this token (revoked or mistyped)", [
        "In @BotFather: /mybots → your bot → API Token → copy it (or Revoke to get a new one).",
        "Run setup again with the new token."
      ])
    }
    throw new Stop(exitCodes.error, "token", (error as Error).message)
  }
  report.add({ step: "bot", status: "ok", detail: `@${bot.username}` })

  let updates: Awaited<ReturnType<typeof Telegram.seen>> | undefined
  const fromUpdates = async () => (updates ??= await Telegram.seen(call))

  let group: Telegram.Chat | undefined
  if (options.group !== undefined) {
    group = await call<Telegram.Chat>("getChat", { chat_id: options.group }).catch(() => undefined)
    if (group === undefined) {
      throw new Stop(exitCodes.needHuman, "group", `the bot is not in group ${options.group} (or it doesn't exist)`, groupSteps(bot.username))
    }
  } else {
    const { groups } = await fromUpdates()
    if (groups.size === 0) throw new Stop(exitCodes.needHuman, "group", "the bot hasn't seen a group yet", groupSteps(bot.username))
    const checked = await Promise.all([...groups.values()].map(async (g) => ({ g, problems: await Telegram.checkGroup(call, bot, g) })))
    const good = checked.filter((c) => c.problems.length === 0)
    if (good.length > 1) {
      throw new Stop(
        exitCodes.needHuman,
        "group",
        "the bot is in several usable groups",
        [`Pick one with --group: ${good.map((c) => `${c.g.title ?? "?"} (${c.g.id})`).join(", ")}`]
      )
    }
    // Several groups but none usable: the newest one is the one to fix.
    group = (good[0] ?? checked.at(-1))!.g
    if (group.type === "supergroup") group = await call<Telegram.Chat>("getChat", { chat_id: group.id }).catch(() => group!)
  }
  const problems = await Telegram.checkGroup(call, bot, group)
  if (problems.length > 0) {
    const steps = problemSteps(bot.username)
    throw new Stop(
      exitCodes.needHuman,
      "group",
      `group ${group.title ?? group.id} (${group.id}): ${problems.map((p) => Telegram.problemText[p]).join("; ")}`,
      [...problems.map((p) => steps[p]), "Run setup again."]
    )
  }
  report.add({ step: "group", status: "ok", detail: `${group.title ?? group.id} (${group.id}): Topics on, the bot an admin with Manage Topics` })

  let owner = options.owner
  if (owner === undefined) {
    const { people } = await fromUpdates()
    if (people.size === 0) {
      throw new Stop(exitCodes.needHuman, "owner", "nobody has written to the bot yet", [
        "Write any message in the group.",
        `Open your private chat with @${bot.username} and press Start.`,
        "Run setup again."
      ])
    }
    if (people.size > 1) {
      throw new Stop(exitCodes.needHuman, "owner", "several people wrote to the bot", [
        `Pick yourself with --owner: ${[...people].map(([id, name]) => `${name} = ${id}`).join(", ")}`
      ])
    }
    owner = String([...people.keys()][0])
  }
  report.add({ step: "owner", status: "ok", detail: `user ${owner} (only they can drive the agents)` })

  // The control room is the owner's private chat: the bot can write there only after Start.
  const reachable = await call("sendChatAction", { chat_id: owner, action: "typing" }).then(() => true, () => false)
  if (!reachable) {
    report.add({
      step: "private chat",
      status: "warn",
      detail: "the bot can't write to you privately yet (the control room and the dashboard)",
      fix: [`Open your private chat with @${bot.username} and press Start.`]
    })
  }
  return { bot, group, owner }
}

// --- Options ----------------------------------------------------------------

const readStdin = () => readFileSync(0, "utf8").trim()

const parse = (args: ReadonlyArray<string>, options: ParseArgsOptionsConfig) => {
  try {
    return parseArgs({ args: [...args], options, allowPositionals: false, strict: true }).values as Record<
      string,
      string | boolean | undefined
    >
  } catch (error) {
    throw new Stop(exitCodes.usage, "usage", (error as Error).message)
  }
}

const string = (value: string | boolean | undefined) => (typeof value === "string" ? value : undefined)

const setupFlags = {
  from: { type: "string" },
  "token-stdin": { type: "boolean" },
  group: { type: "string" },
  owner: { type: "string" },
  machine: { type: "string" },
  "openai-key-env": { type: "string" },
  node: { type: "string" },
  "dry-run": { type: "boolean" },
  json: { type: "boolean" },
  timeout: { type: "string" }
} as const

// --- setup ------------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export const setupUsage = `herdr-link setup: install herdr-link for Telegram, no sudo (INSTALL.md)

  --json                    step results as one JSON object (exit codes in INSTALL.md)
  --dry-run                 show what would change, change nothing
  --token-stdin             read the bot token from stdin (else TELEGRAM_TOKEN, .env, or a hidden prompt)
  --group <id>              the Telegram group (else found from the bot's updates or the config)
  --owner <id>              your Telegram user id (likewise)
  --machine <name>          this computer's name in the chat, only for several machines
                            in one group (default: none, or the one in the config)
  --openai-key-env <NAME>   voice notes transcribed with the key in $NAME (OPENAI_API_KEY is used when set)
  --from <tarball|spec>     what to pin (default: what npx ran, else @ikaros-labs/herdr-link@<this version>)
  --node <path>             the Node 24 the service runs (default: this one)
  --timeout <seconds>       how long to wait for the bridge to log in (default 90)`

export const setup = async (args: ReadonlyArray<string>): Promise<number> => {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(setupUsage)
    return exitCodes.ok
  }
  const json = args.includes("--json")
  const report = reporter(json)
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true && !json
  try {
    return await setupSteps(report, parse(args, setupFlags), interactive)
  } catch (error) {
    if (!(error instanceof Stop)) {
      report.add({ step: "error", status: "fail", detail: (error as Error).message })
      return report.finish(exitCodes.error)
    }
    report.add({ step: error.step, status: "fail", detail: error.message, ...(error.fix === undefined ? {} : { fix: error.fix }) })
    return report.finish(error.code)
  }
}

const setupSteps = async (report: Reporter, flags: Record<string, string | boolean | undefined>, interactive: boolean) => {
  const dry = flags["dry-run"] === true
  const change = (step: string, changed: boolean, detail: string) =>
    report.add({ step, status: dry ? (changed ? "planned" : "ok") : changed ? "changed" : "ok", detail: changed ? detail : `${detail} (unchanged)` })
  report.say(`herdr-link ${version} setup${dry ? " (dry run: nothing is changed)" : ""}`)

  // 1. This computer
  if (process.platform !== "linux" && process.platform !== "darwin") {
    throw new Stop(exitCodes.unsupported, "system", `${process.platform} is not supported (Linux or macOS)`)
  }
  const node = stableNode(string(flags.node) ?? process.execPath)
  const major = nodeMajor(node.path)
  if (major < 24) {
    throw new Stop(exitCodes.unsupported, "node", `${node.path} is Node ${major || "?"}; herdr-link needs 24 or newer`, [
      "Install Node 24 without sudo: curl -fsSL https://fnm.vercel.app/install | bash, then: fnm install 24 && fnm default 24",
      "Open a new shell and run setup again."
    ])
  }
  report.add({
    step: "node",
    status: node.manager === undefined ? "ok" : "warn",
    detail: `Node ${major} at ${node.path}`,
    ...(node.manager === undefined ? {} : {
      fix: [
        node.manager === "temporary"
          ? "This Node lives in a temporary folder: install Node 24 for good (fnm, nvm) and run setup again with it."
          : `The service runs this exact ${node.manager} Node. If you remove it, run herdr-link setup again.`
      ]
    })
  })

  // 2. The token (read before anything is written)
  const existing = existsSync(configFile) ? readFileSync(configFile, "utf8") : undefined
  const parsed = existing === undefined ? undefined : parseConfig(existing)
  if (parsed !== undefined && !parsed.ok) {
    throw new Stop(exitCodes.error, "config", `${configFile} doesn't load: ${parsed.error}`, ["Fix it, or move it away and run setup again."])
  }
  const section = parsed?.ok ? parsed.config.adapters.telegram : undefined
  let token: string | undefined = flags["token-stdin"] === true
    ? readStdin()
    : process.env.TELEGRAM_TOKEN || Config.readEnv(envFile, "TELEGRAM_TOKEN") || undefined
  if (token === undefined && interactive) {
    for (const line of botFatherSteps.slice(0, 2)) report.say(`    ${line}`)
    token = await secret("  Bot token (hidden):")
  }
  if (token === undefined || token === "") throw new Stop(exitCodes.needToken, "token", "no bot token", botFatherSteps)
  secrets.add(token)
  if (!tokenShape.test(token)) {
    throw new Stop(exitCodes.badToken, "token", "that isn't a bot token (expected 123456789:AA… from @BotFather)", botFatherSteps.slice(1))
  }
  const openaiName = string(flags["openai-key-env"]) ?? "OPENAI_API_KEY"
  const openai = process.env[openaiName] || Config.readEnv(envFile, "OPENAI_API_KEY") || undefined
  if (flags["openai-key-env"] !== undefined && process.env[openaiName] === undefined) {
    throw new Stop(exitCodes.usage, "transcription", `--openai-key-env ${openaiName}: that variable is not set`)
  }
  if (openai !== undefined) secrets.add(openai)

  // 3. Telegram: the bot, the group, the owner
  const telegramOptions = {
    group: string(flags.group) ?? (section?.group === undefined ? undefined : String(section.group)),
    owner: string(flags.owner) ?? (section?.owner === undefined ? undefined : String(section.owner))
  }
  let tg: TelegramResult | undefined
  while (tg === undefined) {
    try {
      tg = await checkTelegram(report, token, telegramOptions)
    } catch (error) {
      if (!(error instanceof Stop) || error.code !== exitCodes.needHuman || !interactive) throw error
      report.add({ step: error.step, status: "fail", detail: error.message, ...(error.fix ? { fix: error.fix.filter((l) => l !== "Run setup again.") } : {}) })
      const answer = await ask("  Press Enter once that's done (q to stop):")
      if (answer.toLowerCase() === "q") throw new Stop(error.code, error.step, error.message)
    }
  }
  // Only with several machines in one group: the bridge adds it to every topic name.
  const machine = string(flags.machine) ?? (parsed?.ok ? parsed.config.machine : undefined)
  const shownAs = machine ?? hostname().split(".")[0]!

  // 4. The pinned install
  const ownVersion = pinned && flags.from === undefined
  let installed = ownVersion ? version : string(flags.from) === undefined && installedVersion(version) === version ? version : undefined
  if (installed !== undefined) report.add({ step: "install", status: "ok", detail: `${packageName} ${installed} in ${join(installDir, installed)}` })
  else {
    const spec = string(flags.from) ?? npxSource() ?? `${packageName}@${version}`
    if (dry) report.add({ step: "install", status: "planned", detail: `npm install ${spec} into ${installDir}/<version>` })
    else {
      installed = installVersion(spec, node.path)
      report.add({ step: "install", status: "changed", detail: `${packageName} ${installed} in ${join(installDir, installed)}` })
    }
  }
  const pinnedVersion = installed ?? version
  const root = packageIn(pinnedVersion)
  const { current } = installs()
  if (current !== pinnedVersion) {
    if (!dry) {
      if (current !== undefined) link("previous", current)
      link("current", pinnedVersion)
    }
    change("current", true, `${pinnedVersion}${current === undefined ? "" : ` (previous: ${current}, for herdr-link rollback)`}`)
  } else change("current", false, pinnedVersion)

  let shimsChanged = false
  for (const bin of bins) {
    const file = join(shimDir, bin)
    const text = shim(node.path, join(packageIn("current"), "bin", `${bin}.mjs`))
    const before = existsSync(file) ? readFileSync(file, "utf8") : undefined
    if (before === text) continue
    shimsChanged = true
    if (dry) continue
    mkdirSync(shimDir, { recursive: true })
    if (before !== undefined && !before.includes(shimMarker)) renameSync(file, `${file}.before-herdr-link`)
    writeFileSync(file, text, { mode: 0o755 })
    chmodSync(file, 0o755)
  }
  change("commands", shimsChanged, `${bins.join(", ")} in ${shimDir}`)
  const onPath = (process.env.PATH ?? "").split(delimiter).some((dir) => dir.replace(/\/+$/, "") === shimDir)
  if (!onPath) {
    report.add({
      step: "PATH",
      status: "warn",
      detail: `${shimDir} is not on PATH, so \`herdr-link\` isn't found in new shells`,
      fix: [`Add to your shell profile: export PATH="$HOME/.local/bin:$PATH"`]
    })
  }

  // 5. Secrets and config
  const apiBase = process.env.TELEGRAM_API_BASE
  const envValues: Array<[string, string]> = [
    ["TELEGRAM_TOKEN", token],
    ...(openai === undefined ? [] : [["OPENAI_API_KEY", openai] as [string, string]]),
    ...(apiBase === undefined ? [] : [["TELEGRAM_API_BASE", apiBase] as [string, string]])
  ]
  const envChanged = envValues.filter(([key, value]) => Config.readEnv(envFile, key) !== value)
  if (!dry) {
    mkdirSync(configDir, { recursive: true, mode: 0o700 })
    chmodSync(configDir, 0o700)
    for (const [key, value] of envChanged) Config.writeEnv(envFile, key, value)
  }
  change("secrets", envChanged.length > 0, `${envValues.map(([key]) => key).join(", ")} in ${envFile} (only you can read it)`)

  const keepEnv = section?.env ?? []
  const want = ["TELEGRAM_TOKEN", ...(apiBase === undefined ? [] : ["TELEGRAM_API_BASE"])]
  const text = mergeConfig(existing, {
    owner: tg.owner,
    group: String(tg.group.id),
    machine,
    env: [...want, ...keepEnv.filter((e) => !want.includes(e))],
    transcription: openai !== undefined,
    codex: Hooks.codexInstalled()
  })
  const check = parseConfig(text)
  if (!check.ok) throw new Stop(exitCodes.error, "config", `the new config wouldn't load: ${check.error}`)
  const configChanged = text !== existing
  if (!dry && configChanged) {
    if (existing !== undefined) writeFileSync(`${configFile}.bak`, existing, { mode: 0o600 })
    writePrivate(configFile, text)
  }
  change("config", configChanged, `${configFile} (${machine === undefined ? "no machine name" : `machine "${machine}"`}, layout core, Claude${Hooks.codexInstalled() ? " and Codex" : ""}${openai === undefined ? "" : ", voice transcription"})`)

  // 6. The reply hooks
  const hook = join(packageIn("current"), "hooks", "herdr-link-hook.mjs")
  const claude = Probe.onPath("claude") || existsSync(join(homedir(), ".claude"))
  const hookState = Hooks.status(hook)
  if (!claude) {
    report.add({
      step: "hook",
      status: "warn",
      detail: "Claude Code not found: its replies need the hook",
      fix: ["After installing Claude Code: herdr-link hooks install"]
    })
  } else if (hookState.claude === "ok" && hookState.grok !== "missing" && hookState.grok !== "stale") change("hook", false, "Claude Code")
  else {
    if (!dry) Hooks.install(false, { hook, create: true })
    change("hook", true, `Claude Code${hookState.grok === "absent" ? "" : " and Grok"} (restart running agent sessions to pick it up)`)
  }

  if (hookState.codex !== "absent") {
    const right = hookState.codex === "ok" || hookState.codex === "untrusted"
    if (!right && !dry) Hooks.install(false, { hook })
    const state = right || dry ? hookState.codex : Hooks.status(hook).codex
    if (state === "ok") change("hook", !right, "Codex")
    else {
      report.add({
        step: "hook",
        status: "warn",
        detail: `Codex: ${right ? "installed" : dry ? "to be installed" : "installed now"}, not trusted yet: until you do, its replies don't reach the chat`,
        fix: Hooks.trustSteps
      })
    }
  }

  // 7. herdr-core (the bridge waits for it, so a missing one is a warning). Started
  // here when installed, so the service gets its socket (the bridge looks once, at start).
  let core = await Probe.core()
  const started = !core.ok && Probe.onPath("hc") && !dry && run("hc", ["server", "start"]).ok
  if (started) core = await Probe.core()
  if (core.ok) {
    report.add({
      step: "herdr-core",
      status: started ? "changed" : "ok",
      detail: `${started ? "started (hc server start) " : ""}${core.version} at ${core.socket.path}`
    })
  }
  else {
    report.add({
      step: "herdr-core",
      status: "warn",
      detail: `not reachable (${core.error}); herdr-link connects when it runs`,
      fix: [Probe.onPath("hc") ? "Start it: hc server start" : `Install it (asks nothing, no sudo): ${Probe.coreInstall}`]
    })
  }

  // 8. The service
  let service: ReturnType<typeof Service.manager>
  try {
    service = Service.manager()
  } catch (error) {
    throw new Stop(exitCodes.unsupported, "service", (error as Error).message)
  }
  const target = Service.currentTarget({ node: node.path, bin: join(root, "bin", "herdr-link.mjs") })
  const unit = service.render(target)
  const unitChanged = !existsSync(service.file) || readFileSync(service.file, "utf8") !== unit
  if (dry) {
    change("service", unitChanged, `${service.name}: ${service.file}`)
    return report.finish(exitCodes.ok, { dryRun: true })
  }
  const restartedAt = Date.now()
  try {
    service.install(target)
  } catch (error) {
    throw new Stop(exitCodes.notConnected, "service", (error as Error).message, [
      process.platform === "linux"
        ? "Run setup from a login session (ssh or a desktop terminal): systemctl --user needs XDG_RUNTIME_DIR and a user bus."
        : "Check: launchctl print gui/$(id -u)/local.herdr-link"
    ])
  }
  report.add({
    step: "service",
    status: "changed",
    detail: `${service.name}: ${service.file}${unitChanged ? " written" : " (unchanged)"}, restarted`
  })
  const linger = service.linger()
  report.add({
    step: "after logout",
    status: linger.ok ? (linger.changed ? "changed" : "ok") : "warn",
    detail: linger.text,
    ...(linger.fix === undefined ? {} : { fix: [`Ask the owner to run: ${linger.fix}`] })
  })

  // 9. Logged in?
  const timeout = Number(string(flags.timeout) ?? 90) * 1000
  let connected = false
  while (!connected && Date.now() - restartedAt < timeout) {
    await sleep(1000)
    const status = LocalState.readStatus()
    connected = status !== undefined && Date.parse(status.started) >= restartedAt - 1000 &&
      status.adapters.some((a) => a.name === "telegram" && a.connected)
  }
  if (!connected) {
    const logs = service.logs().split("\n").slice(-8)
    throw new Stop(exitCodes.notConnected, "bridge", `didn't log in to Telegram within ${timeout / 1000} s`, [
      "Look at: herdr-link status (and herdr-link service logs)",
      ...logs.map((l) => `log: ${l}`)
    ])
  }
  report.add({ step: "bridge", status: "ok", detail: "running and logged in to Telegram" })

  // 10. doctor, through the installed copy
  const doctor = run(node.path, [join(root, "bin", "herdr-link.mjs"), "doctor"])
  report.add({
    step: "doctor",
    status: doctor.ok ? "ok" : "warn",
    detail: doctor.ok ? "all good" : doctor.output.trim().split("\n").at(-1) ?? "problems",
    ...(doctor.ok ? {} : { fix: doctor.output.split("\n").filter((l) => l.includes("✗") || l.trimStart().startsWith("Run") || l.includes("Start it")).map((l) => l.trim()) })
  })

  // 11. Say so in the group
  const posted = await Telegram.api(token)("sendMessage", { chat_id: tg.group.id, text: `✅ herdr-link is connected on ${shownAs}` })
    .then(() => true, (error: Error) => {
      report.add({ step: "hello", status: "warn", detail: `couldn't post in the group: ${error.message}` })
      return false
    })
  if (posted) report.add({ step: "hello", status: "ok", detail: `posted "✅ herdr-link is connected on ${shownAs}" in ${tg.group.title ?? tg.group.id}` })
  report.say(`\nDone. Your herdr spaces and tabs show up as topics in ${tg.group.title ?? "the group"}.`)
  return report.finish(doctor.ok ? exitCodes.ok : exitCodes.doctor)
}

// --- upgrade / rollback ----------------------------------------------------

/** Runs `setup` of the installed version `folder`, passing --json; its exit code. */
const setupOf = (folder: string, json: boolean, node: string) => {
  const bin = join(packageIn(folder), "bin", "herdr-link.mjs")
  const result = spawnSync(node, [bin, "setup", ...(json ? ["--json"] : [])], { stdio: ["ignore", "inherit", "inherit"] })
  return result.status ?? exitCodes.error
}

const stopWith = (json: boolean, error: unknown) => {
  const report = reporter(json)
  if (error instanceof Stop) {
    report.add({ step: error.step, status: "fail", detail: error.message, ...(error.fix ? { fix: error.fix } : {}) })
    return report.finish(error.code)
  }
  report.add({ step: "error", status: "fail", detail: (error as Error).message })
  return report.finish(exitCodes.error)
}

export const upgrade = (args: ReadonlyArray<string>): number => {
  const json = args.includes("--json")
  try {
    const flags = parse(args, { to: { type: "string" }, json: { type: "boolean" } })
    const node = stableNode(process.execPath).path
    if (!json) console.log(`herdr-link upgrade from ${installs().current ?? version}`)
    const next = installVersion(string(flags.to) ?? `${packageName}@latest`, node)
    if (!json) console.log(`  ✓ install: ${packageName} ${next} in ${join(installDir, next)}`)
    // The new version's own setup switches `current` and rewrites the service.
    return setupOf(next, json, node)
  } catch (error) {
    return stopWith(json, error)
  }
}

export const rollback = (args: ReadonlyArray<string>): number => {
  const json = args.includes("--json")
  try {
    parse(args, { json: { type: "boolean" } })
    const { previous } = installs()
    if (previous === undefined || installedVersion(previous) === undefined) {
      throw new Stop(exitCodes.error, "rollback", "no previous version to go back to")
    }
    if (!json) console.log(`herdr-link rollback to ${previous}`)
    return setupOf(previous, json, stableNode(process.execPath).path)
  } catch (error) {
    return stopWith(json, error)
  }
}

// --- uninstall --------------------------------------------------------------

export const uninstall = (args: ReadonlyArray<string>): number => {
  const json = args.includes("--json")
  const report = reporter(json)
  try {
    const flags = parse(args, { purge: { type: "boolean" }, json: { type: "boolean" } })
    try {
      const service = Service.manager()
      if (service.status().installed) {
        service.uninstall()
        report.add({ step: "service", status: "changed", detail: `removed ${service.file}` })
      } else report.add({ step: "service", status: "ok", detail: "none" })
    } catch (error) {
      report.add({ step: "service", status: "warn", detail: (error as Error).message })
    }
    for (const line of Hooks.install(true)) report.add({ step: "hooks", status: "changed", detail: line })
    for (const bin of bins) {
      const file = join(shimDir, bin)
      if (existsSync(file) && readFileSync(file, "utf8").includes(shimMarker)) {
        rmSync(file)
        if (existsSync(`${file}.before-herdr-link`)) renameSync(`${file}.before-herdr-link`, file)
        report.add({ step: "commands", status: "changed", detail: `removed ${file}` })
      }
    }
    if (existsSync(installDir)) {
      rmSync(installDir, { recursive: true, force: true })
      report.add({ step: "install", status: "changed", detail: `removed ${installDir}` })
    }
    if (flags.purge === true) {
      for (const dir of [configDir, LocalState.stateDir()]) {
        if (!existsSync(dir)) continue
        rmSync(dir, { recursive: true, force: true })
        report.add({ step: "purge", status: "changed", detail: `removed ${dir}` })
      }
    } else if (existsSync(configDir)) {
      report.add({ step: "config", status: "ok", detail: `kept ${configDir} (your config and token; --purge removes it)` })
    }
    return report.finish(exitCodes.ok)
  } catch (error) {
    return stopWith(json, error)
  }
}

/** The pinned versions, for `herdr-link status`. */
export const installInfo = () => {
  const { current, previous } = installs()
  return {
    running: version,
    pinned,
    ...(current === undefined ? {} : { current }),
    ...(previous === undefined ? {} : { previous }),
    root: isAbsolute(packageRoot) ? packageRoot : resolve(packageRoot)
  }
}

