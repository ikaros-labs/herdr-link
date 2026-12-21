/**
 * The bridge config: a TOML file, decoded with Schema. Secrets stay in the
 * environment (`.env`); an adapter sees only the variables its section lists
 * in `env`.
 */
import { Context, Effect, FileSystem, Layer, Path, Schema } from "effect"
import * as Toml from "effect/encoding/Toml"

const Argv = Schema.NonEmptyArray(Schema.NonEmptyString)

/** Keys the bridge reads itself; everything else goes to the adapter in `hello`. */
export const bridgeKeys = ["command", "env", "enabled", "dashboard"] as const

export const AdapterSection = Schema.StructWithRest(
  Schema.Struct({
    command: Argv.annotate({ description: "argv of the adapter process." }),
    env: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u))).annotate({
        description: "Names of environment variables passed to the adapter (e.g. its token)."
      })
    ),
    enabled: Schema.optionalKey(Schema.Boolean.annotate({
      description: "false: the adapter is not started; its section is kept for later. Default true."
    })),
    dashboard: Schema.optionalKey(Schema.Boolean.annotate({
      description: "false: no live status message in the direct conversation (/status still answers). Default true."
    }))
  }),
  [Schema.Record(Schema.String, Schema.Json)]
)
export type AdapterSection = typeof AdapterSection.Type

/** The adapters to start: those not turned off with `enabled = false`. */
export const enabledAdapters = (adapters: Readonly<Record<string, AdapterSection>>) =>
  Object.fromEntries(Object.entries(adapters).filter(([, section]) => section.enabled !== false))

export const Agent = Schema.Struct({
  template: Schema.optionalKey(Schema.NonEmptyString),
  argv: Schema.optionalKey(Argv),
  emoji: Schema.NonEmptyString,
  logo: Schema.optionalKey(Schema.NonEmptyString),
  allow: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  deny: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** Keys for "yes, and don't ask again" (Claude Code: `2`). */
  always: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** Keys that answer "trust this folder?" with yes (Grok: `y`). */
  trust: Schema.optionalKey(Schema.Array(Schema.NonEmptyString))
}).check(
  Schema.makeFilter((agent) =>
    (agent.template === undefined) !== (agent.argv === undefined) || "set exactly one of `template` and `argv`"
  )
)
export type Agent = typeof Agent.Type

const Name = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]*$/u))

/**
 * This machine's defaults. The owner can change them from the chat
 * (`/settings`); a value set there is kept in `settings.json` and wins over
 * the one here until it is reset.
 */
export const Settings = Schema.Struct({
  /** How a message the owner sends to an agent is acknowledged: a reply that becomes the turn's progress message, 👀, or nothing. */
  ack: Schema.optionalKey(Schema.Literals(["message", "reaction", "none"])),
  /** `--permission-mode` for new Claude tabs; `default` adds no flag (Claude's own settings decide). */
  claude_mode: Schema.optionalKey(Schema.Literals(["default", "bypassPermissions", "acceptEdits", "manual", "plan", "auto", "dontAsk"])),
  /** `--model` for new Claude tabs (an alias such as `opus`, or a full name); `default` adds no flag. */
  claude_model: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/u))),
  /** Where new spaces' folders go and where the folder picker starts: `~` or a folder inside it. */
  folders: Schema.optionalKey(Schema.NonEmptyString),
  /** Prompts typed into a Claude tab at the computer are shown in its thread (`on`, the default) or not. */
  mirror: Schema.optionalKey(Schema.Literals(["on", "off"])),
  /** Telegram: a forum topic per tab (`tab`, the default) or per space, its tabs inside (`space`). */
  topics: Schema.optionalKey(Schema.Literals(["tab", "space"])),
  /** A closed tab's thread: deleted at once (`delete`, the default) or kept 7 days in the archive (`archive`). */
  closed: Schema.optionalKey(Schema.Literals(["delete", "archive"])),
  /** Claude Code's background-task notices (a finished background command): one line each (`compact`, the default) or nothing (`off`). */
  task_notices: Schema.optionalKey(Schema.Literals(["compact", "off"]))
})
export type Settings = typeof Settings.Type

/**
 * Voice notes turned into text for the agents. The key comes from the
 * environment (`OPENAI_API_KEY` in `.env`), never from this file; without
 * it a voice note gets "Couldn't transcribe".
 */
export const Transcription = Schema.Struct({
  provider: Schema.optionalKey(Schema.Literal("openai").annotate({ description: "Default `openai`." })),
  model: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: "Default `gpt-4o-transcribe`." }))
})
export type Transcription = typeof Transcription.Type

export const Config = Schema.Struct({
  /**
   * This computer's name, added to room names ("api · laptop"). Set it when
   * herdr-link runs on several computers with one chat server.
   */
  machine: Schema.optionalKey(Schema.NonEmptyString),
  /**
   * Who makes and closes spaces and tabs: `app` (the herdr-app window, through
   * its CLI), `core` (herdr-core alone, for a machine without the app) or
   * `auto` (the default: `app` when `herdr-app` is on PATH, else `core`).
   */
  layout: Schema.optionalKey(Schema.Literals(["auto", "core", "app"])),
  settings: Schema.optionalKey(Settings),
  transcription: Schema.optionalKey(Transcription),
  adapters: Schema.Record(Name, AdapterSection),
  agents: Schema.optionalKey(Schema.Record(Name, Agent))
})
export type Config = typeof Config.Type

/** The part of an adapter section that the adapter itself receives. */
export const adapterConfig = (section: AdapterSection): Record<string, Schema.Json> => {
  const rest: Record<string, Schema.Json> = {}
  for (const [key, value] of Object.entries(section)) {
    if (!(bridgeKeys as ReadonlyArray<string>).includes(key)) rest[key] = value as Schema.Json
  }
  return rest
}

export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", {
  path: Schema.String,
  message: Schema.String
}) {}

export const parse = Effect.fnUntraced(function*(text: string, path: string) {
  const raw = yield* Effect.fromResult(Toml.parse(text)).pipe(
    Effect.mapError((error) => new ConfigError({ path, message: error.message }))
  )
  return yield* Schema.decodeUnknownEffect(Config)(raw, { onExcessProperty: "error" }).pipe(
    Effect.mapError((issue) => new ConfigError({ path, message: issue.message }))
  )
})

/** `$HERDR_LINK_CONFIG`, else `~/.config/herdr-link/config.toml`. */
export const defaultPath = Effect.gen(function*() {
  const path = yield* Path.Path
  const fromEnv = process.env.HERDR_LINK_CONFIG
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv
  return path.join(process.env.HOME ?? "~", ".config", "herdr-link", "config.toml")
})

export const load = Effect.fn("Config.load")(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(path).pipe(
    Effect.mapError((error) => new ConfigError({ path, message: error.message }))
  )
  return yield* parse(text, path)
})

/** The loaded config, as a service. */
export class BridgeConfig extends Context.Service<BridgeConfig, Config>()("herdr-link/Config/BridgeConfig") {
  static readonly layerFile = (path: string) => Layer.effect(BridgeConfig, load(path))
}
