/**
 * The Chat port backed by adapter processes: one per `[adapters.*]` section,
 * each restarted with backoff when it exits or fails to start.
 */
import { Deferred, Duration, Effect, Layer, Queue, Schedule, Stream } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import * as Commands from "../bridge/Commands.ts"
import { type AdapterSection, type Agent, BridgeConfig, enabledAdapters } from "../Config.ts"
import type { AgentInfo, CommandSpec } from "../protocol/Chat.ts"
import { ErrorCode } from "../protocol/JsonRpc.ts"
import type { AdapterToBridge, BridgeToAdapter, Params, Result } from "../protocol/Methods.ts"
import { type Handlers, RpcError } from "../protocol/Peer.ts"
import { AdapterFailed, type Connection, connect } from "./AdapterProcess.ts"
import { AdapterUnavailable, Chat, type ChatError, type ChatEvent, type OwnerEvent, type RequestEvent } from "./Chat.ts"

/** How long the bridge waits for one call to an adapter. */
const defaultCallTimeout = Duration.seconds(30)

/** How long an adapter waits for the core to answer a command. */
const commandTimeout = Duration.minutes(1)
/** `space.create` may transcribe voice notes first (up to a minute each). */
const spaceTimeout = Duration.minutes(3)

const restartSchedule = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("1 minute")]).pipe(
  Schedule.jittered,
  Schedule.setInputType<AdapterFailed>(),
  Schedule.while(({ input }) => !input.fatal)
)

export const make = Effect.fnUntraced(function*(options: {
  readonly adapters: Readonly<Record<string, AdapterSection>>
  readonly commands: ReadonlyArray<CommandSpec>
  /** The agents the bridge can start, for `hello`. */
  readonly agents?: ReadonlyArray<AgentInfo>
  /** How long one call may take before it fails, so a stuck adapter can't hold the bridge. */
  readonly callTimeout?: Duration.Input
}) {
  const callTimeout = Duration.fromInputUnsafe(options.callTimeout ?? defaultCallTimeout)
  const events = yield* Queue.unbounded<ChatEvent>()
  const connections = new Map<string, Connection>()
  const errors = new Map<string, string>()

  const handlers = (adapter: string): Handlers<typeof AdapterToBridge> => {
    const forward = <E extends OwnerEvent>(tag: E["_tag"]) => (params: E["params"]) =>
      Queue.offer(events, { _tag: tag, adapter, params } as OwnerEvent).pipe(Effect.asVoid)
    /** A request the bridge core answers: queued with a Deferred, and failed if no answer comes in time. */
    const ask = <K extends RequestEvent["_tag"]>(tag: K) => (params: Extract<RequestEvent, { _tag: K }>["params"]) =>
      Effect.gen(function*() {
        const reply = yield* Deferred.make<Result<typeof AdapterToBridge[K]>, RpcError>()
        yield* Queue.offer(events, { _tag: tag, adapter, params, reply } as unknown as RequestEvent)
        return yield* Deferred.await(reply).pipe(
          Effect.timeoutOrElse({
            duration: tag === "space.create" ? spaceTimeout : commandTimeout,
            orElse: () => Effect.fail(new RpcError({ code: ErrorCode.InternalError, message: "the bridge did not answer" }))
          })
        )
      })
    return {
      "thread.created": forward("thread.created"),
      "thread.deleted": forward("thread.deleted"),
      "room.deleted": forward("room.deleted"),
      "message.received": forward("message.received"),
      "reaction.added": forward("reaction.added"),
      "action.pressed": forward("action.pressed"),
      "command.invoked": ask("command.invoked"),
      "space.create": ask("space.create"),
      "settings.get": ask("settings.get"),
      "settings.set": ask("settings.set")
    }
  }

  const runOnce = (name: string, section: AdapterSection) =>
    Effect.gen(function*() {
      const connection = yield* connect({ name, section, commands: options.commands, agents: options.agents ?? [], handlers: () => handlers(name) })
      connections.set(name, connection)
      errors.delete(name)
      yield* Effect.logInfo(`connected: ${connection.info.name} ${connection.info.version}`)
      yield* Queue.offer(events, {
        _tag: "adapter.connected",
        adapter: name,
        info: connection.info,
        capabilities: connection.capabilities
      })
      const closed = yield* connection.peer.closed
      return yield* new AdapterFailed({ adapter: name, message: closed.message, fatal: false })
    }).pipe(
      Effect.scoped,
      Effect.tapError((error) =>
        Effect.gen(function*() {
          errors.set(name, error.message)
          if (connections.delete(name)) {
            yield* Queue.offer(events, { _tag: "adapter.disconnected", adapter: name, reason: error.message })
          }
          yield* error.fatal
            ? Effect.logError(`stopped: ${error.message}`)
            : Effect.logWarning(`${error.message}; restarting`)
        })
      )
    )

  for (const [name, section] of Object.entries(options.adapters)) {
    yield* runOnce(name, section).pipe(
      Effect.retry(restartSchedule),
      Effect.ignore,
      Effect.annotateLogs({ adapter: name }),
      Effect.forkScoped
    )
  }

  return Chat.of({
    connected: Effect.sync(() =>
      [...connections.values()].map(({ name, info, capabilities }) => ({ name, info, capabilities }))
    ),
    states: Effect.sync(() =>
      Object.keys(options.adapters).map((name) => {
        const error = errors.get(name)
        return { name, connected: connections.has(name), ...(error === undefined ? {} : { error }) }
      })
    ),
    call: (adapter, method, params) =>
      Effect.suspend((): Effect.Effect<Result<typeof BridgeToAdapter[typeof method]>, ChatError> => {
        const connection = connections.get(adapter)
        return connection === undefined
          ? Effect.fail(new AdapterUnavailable({ adapter }))
          : connection.peer.request(method, params).pipe(
            Effect.timeoutOrElse({
              duration: callTimeout,
              orElse: () =>
                Effect.fail(
                  new RpcError({
                    code: ErrorCode.InternalError,
                    message: `${adapter}: ${method} got no answer in ${Duration.format(callTimeout)}`
                  })
                )
            })
          )
      }),
    notify: (adapter, method, params) =>
      Effect.suspend(() => {
        const connection = connections.get(adapter)
        return connection === undefined ? Effect.void : connection.peer.notify(method, params).pipe(Effect.ignore)
      }),
    events: Stream.fromQueue(events)
  })
})

/** The configured agents as adapters see them. */
export const agentInfos = (agents: Readonly<Record<string, Agent>>): ReadonlyArray<AgentInfo> =>
  Object.entries(agents).map(([name, agent]) => ({
    name,
    emoji: agent.emoji,
    ...(agent.logo === undefined ? {} : { logo: agent.logo })
  }))

export const layer: Layer.Layer<Chat, never, BridgeConfig | ChildProcessSpawner.ChildProcessSpawner> = Layer.effect(
  Chat,
  Effect.gen(function*() {
    const config = yield* BridgeConfig
    return yield* make({
      adapters: enabledAdapters(config.adapters),
      commands: Commands.specs(config.agents ?? {}),
      agents: agentInfos(config.agents ?? {})
    })
  })
)
