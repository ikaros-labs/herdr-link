/**
 * The bridge: `herdr-link [run] [config.toml]`. Starts the adapters, connects to
 * herdr-core, listens for agent hooks and runs the bridge core.
 */
import { describe, resolveCoreSocket } from "./core/Socket.ts"
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Duration, Effect, Layer, Schedule, type Stream } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { readFileSync } from "node:fs"
import * as Bridge from "./bridge/Bridge.ts"
import * as Hooks from "./bridge/Hooks.ts"
import * as LocalState from "./bridge/LocalState.ts"
import * as Transcribe from "./bridge/Transcribe.ts"
import * as Adapters from "./chat/Adapters.ts"
import { Chat } from "./chat/Chat.ts"
import * as HookInstall from "./cli/hooks.ts"
import { BridgeConfig, defaultPath } from "./Config.ts"
import * as CoreLayout from "./core/CoreLayout.ts"
import * as HerdrApp from "./core/HerdrApp.ts"
import * as HerdrCore from "./core/HerdrCore.ts"

const version: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version

/**
 * Keeps `status.json` current for the herdr-app mod and `herdr-link status`:
 * checked every 5 s, written on a change and at least every 30 s, and marked
 * stopped when the bridge exits.
 */
const reportStatus = (configPath: string) => Effect.gen(function*() {
  const config = yield* BridgeConfig
  const chat = yield* Chat
  const started = new Date().toISOString()
  let last: LocalState.Status | undefined
  let lastKey = ""
  let lastWrite = 0
  const write = (status: LocalState.Status) =>
    Effect.sync(() => LocalState.writeStatus(status)).pipe(
      Effect.catchDefect((error) => Effect.logWarning(`cannot write status.json: ${String(error)}`))
    )
  const check = Effect.gen(function*() {
    const states = yield* chat.states
    const hooks = yield* Effect.sync(() => HookInstall.status()).pipe(Effect.orElseSucceed(() => ({})))
    const adapters = Object.entries(config.adapters).map(([name, section]): LocalState.AdapterStatus => {
      const state = states.find((s) => s.name === name)
      return {
        name,
        enabled: section.enabled !== false,
        dashboard: section.dashboard !== false,
        connected: state?.connected ?? false,
        ...(state?.error === undefined ? {} : { error: state.error })
      }
    })
    const body = { running: true, pid: process.pid, version, config: configPath, started, desk: LocalState.atDesk(), adapters, hooks }
    const key = JSON.stringify(body)
    if (key === lastKey && Date.now() - lastWrite < 30_000) return
    last = { ...body, updated: new Date().toISOString() }
    lastKey = key
    lastWrite = Date.now()
    yield* write(last)
  })
  yield* Effect.addFinalizer(() =>
    last === undefined ? Effect.void : write({ ...last, running: false, updated: new Date().toISOString() })
  )
  yield* check.pipe(Effect.repeat(Schedule.spaced("5 seconds")), Effect.forkScoped)
})

const run = (hooks: Stream.Stream<Hooks.HookMessage>, configPath: string) => Effect.gen(function*() {
  const config = yield* BridgeConfig
  yield* reportStatus(configPath)
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const withSpawner = Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
  const core = yield* HerdrCore.HerdrCore
  const layout = config.layout === undefined || config.layout === "auto"
    ? (HerdrApp.onPath() ? "app" : "core")
    : config.layout
  yield* Effect.logInfo(`spaces and tabs through ${layout === "app" ? "herdr-app" : "herdr-core alone"}`)
  const app: HerdrApp.HerdrApp = layout === "core" ? yield* CoreLayout.make(core) : {
    closeTab: (id) => HerdrApp.closeTab(id).pipe(withSpawner),
    newTab: (tab) => HerdrApp.newTab(tab).pipe(withSpawner),
    newSpace: (space) => HerdrApp.newSpace(space).pipe(withSpawner),
    closeSpace: (id) => HerdrApp.closeSpace(id).pipe(withSpawner)
  }
  yield* Bridge.run({
    chat: yield* Chat,
    core,
    hooks,
    agents: config.agents ?? {},
    ...(config.machine === undefined ? {} : { machine: config.machine }),
    dashboardEvery: "10 seconds",
    withoutDashboard: Object.entries(config.adapters).filter(([, section]) => section.dashboard === false).map(([name]) => name),
    progressEvery: "15 seconds",
    // Tests shorten the rename window; ten minutes otherwise.
    ...(process.env.HERDR_LINK_RENAME_WINDOW_MS === undefined
      ? {}
      : { renameEvery: Duration.millis(Number(process.env.HERDR_LINK_RENAME_WINDOW_MS)) }),
    atDesk: () => LocalState.atDesk(),
    ...(config.settings === undefined ? {} : { settings: config.settings }),
    // The key from the bridge's own environment (`.env`); adapters never see it.
    transcriber: Transcribe.openai({
      apiKey: process.env.OPENAI_API_KEY,
      ...(config.transcription?.model === undefined ? {} : { model: config.transcription.model })
    }),
    app
  })
})

const main = (configPath: string | undefined) => Effect.gen(function*() {
  const path = configPath ?? (yield* defaultPath)
  yield* Effect.logInfo(`config: ${path}`)
  const socket = resolveCoreSocket()
  yield* (socket.found ? Effect.logInfo(describe(socket)) : Effect.logWarning(describe(socket)))
  // First, so a second bridge stops before it starts adapters.
  const hooks = yield* Hooks.listen(Hooks.defaultSocket())
  return yield* run(hooks, path).pipe(
    Effect.provide(Layer.mergeAll(
      Adapters.layer.pipe(Layer.provideMerge(BridgeConfig.layerFile(path))),
      HerdrCore.layer(socket.path)
    ))
  )
}).pipe(
  Effect.scoped,
  Effect.catchTag(["ConfigError", "HookServerError"], (error) =>
    Effect.logError(`${error.path}: ${error.message}`).pipe(
      Effect.andThen(Effect.sync(() => (process.exitCode = 1)))
    )),
  Effect.provide(NodeServices.layer)
)

/** Runs the bridge until interrupted (Ctrl-C, SIGTERM). */
export const start = (configPath?: string) => NodeRuntime.runMain(main(configPath))
