import { assert, describe, it } from "@effect/vitest"
import { Deferred, type Duration, Effect, Queue, Result, Stream } from "effect"
import { TestClock } from "effect/testing"
import * as Store from "../src/bridge/Store.ts"
import * as Bridge from "../src/bridge/Bridge.ts"
import * as TaskNotices from "../src/bridge/TaskNotices.ts"
import type { HookMessage } from "../src/bridge/Hooks.ts"
import { openai, type Transcriber, voicePrefix } from "../src/bridge/Transcribe.ts"
import { chunk } from "../src/bridge/Text.ts"
import type { Chat, ChatEvent } from "../src/chat/Chat.ts"
import type { Agent, Settings as ConfigSettings } from "../src/Config.ts"
import type { CoreEvent } from "../src/core/Events.ts"
import { CoreError, type HerdrCore } from "../src/core/HerdrCore.ts"
import type { Terminal } from "../src/core/Methods.ts"
import { ActionId, MessageId, RoomId, ThreadId } from "../src/protocol/Chat.ts"
import { RpcError } from "../src/protocol/Peer.ts"
import { createServer } from "node:http"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const agents: Record<string, Agent> = {
  claude: { template: "claude", emoji: "✳️", allow: ["1"], always: ["2"], deny: ["esc"], trust: ["y"] },
  shell: { argv: ["zsh", "-l"], emoji: "🐚" }
}

const terminal = (address: string, extra: Partial<Terminal> = {}): Terminal => ({
  address,
  labels: {},
  argv: ["zsh"],
  cwd: "/tmp",
  state: "live",
  created_ms: 0,
  ...extra
})

const layout = {
  spaces: [{
    id: "sp1",
    name: "api",
    folder: "/p/api",
    tabs: [
      { id: "tb1", name: "main", root: { type: "block", id: "p1", content: { terminal: "t1" } } },
      { id: "tb2", name: "Shell Tab", root: { type: "block", id: "p2", content: { terminal: "t2" } } }
    ]
  }]
}

const capabilities = {
  rooms: true,
  direct: true,
  threadCreation: true,
  actions: true,
  reactions: true,
  customEmoji: true,
  commands: false,
  edit: true,
  files: true,
  maxText: 2000,
  maxActions: 25
}

const setupWith = (
  extra: {
    readonly dashboardEvery?: Duration.Input
    readonly progressEvery?: Duration.Input
    readonly withoutDashboard?: ReadonlyArray<string>
    readonly machine?: string
    readonly atDesk?: () => boolean
    /** The first `room.delete` calls fail (the network). */
    readonly roomDeleteFailures?: number
    /** The config's `[settings]`; default: acknowledge with 👀, as before the setting existed. */
    readonly settings?: ConfigSettings
    /** What `terminal.read` shows, and what a key does to it (`/mode`). */
    readonly screen?: (terminal: string) => string
    readonly agents?: Record<string, Agent>
    readonly onKeys?: (keys: ReadonlyArray<string>) => void
    /** `message.delete` answers MethodNotFound (an adapter that cannot delete). */
    readonly noDelete?: boolean
    readonly transcriber?: Transcriber
    /** The adapter's own answer to a call (else the default one); an Error fails the call. */
    readonly answer?: (method: string, params: any) => unknown
  } = {}
) => Effect.gen(function*() {
  let roomDeleteFailures = extra.roomDeleteFailures ?? 0
  const settingsFile = join(mkdtempSync(join(tmpdir(), "hl-settings-")), "settings.json")
  const docs = new Map<string, { value: unknown; version: number }>([["herdr-app", { value: layout, version: 1 }]])
  const coreEvents = yield* Queue.unbounded<CoreEvent>()
  const chatEvents = yield* Queue.unbounded<ChatEvent>()
  const calls = yield* Queue.unbounded<{ method: string; params: any }>()
  const hooks = yield* Queue.unbounded<HookMessage>()
  const coreCalls = yield* Queue.unbounded<{ method: string; params: any }>()

  const core = {
    call: (method: string, params: any) =>
      Effect.suspend((): Effect.Effect<unknown, CoreError> => {
        if (method === "doc.get") return Effect.succeed(docs.get(params.name) ?? { value: null, version: 0 })
        if (method === "doc.set") {
          const version = (docs.get(params.name)?.version ?? 0) + 1
          docs.set(params.name, { value: params.value, version })
          return Effect.succeed({ version })
        }
        if (method === "terminal.read") {
          return Effect.succeed({ text: extra.screen?.(params.terminal) ?? "line 1   \n```code```\n$ ready\n\n\n", complete: true, how: "screen" })
        }
        if (method === "terminal.put") {
          return Queue.offer(coreCalls, { method, params }).pipe(
            Effect.as({ path: `/state/files/${params.terminal}/${params.name}`, bytes: Buffer.from(params.data, "base64").length })
          )
        }
        if (method === "terminal.keys") {
          extra.onKeys?.(params.keys)
          return Queue.offer(coreCalls, { method, params }).pipe(Effect.as({ turn: 1 }))
        }
        if (method === "terminal.send") {
          return Queue.offer(coreCalls, { method, params }).pipe(
            Effect.andThen(params.text === "blocked" ? Effect.fail(new CoreError({ method, kind: "blocked", message: "blocked" })) : Effect.succeed({ turn: 1 }))
          )
        }
        return Effect.fail(new CoreError({ method, kind: "not_found", message: method }))
      }),
    events: Stream.fromQueue(coreEvents)
  } as unknown as HerdrCore["Service"]

  const chat = {
    connected: Effect.succeed([]),
    states: Effect.succeed([]),
    call: (_adapter: string, method: string, params: any) =>
      Queue.offer(calls, { method, params }).pipe(
        Effect.andThen(
          method === "room.delete" && roomDeleteFailures-- > 0
            ? Effect.fail(new RpcError({ code: -32603, message: "network: ECONNRESET" }))
            : method === "message.delete" && extra.noDelete === true
            ? Effect.fail(new RpcError({ code: -32601, message: "no such method" }))
            : Effect.void
        ),
        Effect.andThen(() => {
          const own = extra.answer?.(method, params)
          return own instanceof Error ? Effect.fail(new RpcError({ code: -32603, message: own.message })) : Effect.succeed(own)
        }),
        Effect.map((own) => own !== undefined ? own :
        method === "room.ensure"
          ? { room: params.room ?? RoomId.make(`room-${params.name}`), created: params.room === undefined }
          : method === "thread.ensure"
          ? { thread: params.thread ?? ThreadId.make(`thread-${params.name}`), created: params.thread === undefined }
          : { message: "m1" }
        )
      ),
    notify: (_adapter: string, method: string, params: any) => Queue.offer(calls, { method, params }).pipe(Effect.asVoid),
    events: Stream.fromQueue(chatEvents)
  } as unknown as Chat["Service"]

  const closedTabs = yield* Queue.unbounded<string>()
  const appCalls = yield* Queue.unbounded<{ method: string; params: any }>()
  yield* Bridge.run({
    chat,
    core,
    agents,
    hooks: Stream.fromQueue(hooks),
    ...(({ roomDeleteFailures: _, screen: _s, onKeys: _k, noDelete: _n, settings: _st, answer: _a, ...rest }) => rest)(extra),
    settings: extra.settings ?? { ack: "reaction" },
    settingsFile,
    app: {
      closeTab: (id) => Queue.offer(closedTabs, id).pipe(Effect.asVoid),
      newTab: (tab) =>
        Queue.offer(appCalls, { method: "tab.new", params: tab }).pipe(Effect.as({ space: tab.space, tab: "tb-new", terminal: "t9" })),
      newSpace: (space) =>
        Queue.offer(appCalls, { method: "space.new", params: space }).pipe(
          Effect.as(space.tab === undefined ? { space: "sp-new" } : { space: "sp-new", tab: "tb-first", terminal: "t8" })
        ),
      closeSpace: (id) => Queue.offer(appCalls, { method: "space.close", params: { id } }).pipe(Effect.asVoid)
    }
  }).pipe(Effect.forkScoped)
  const take = Queue.take(calls)
  return { docs, coreEvents, chatEvents, take, calls, hooks, coreCalls, closedTabs, appCalls, settingsFile }
})
const setup = setupWith()

/** A new thread's tab starts a moment later: move the clock until it does. */
const untilTab = (env: { readonly appCalls: Queue.Queue<{ method: string; params: any }> }) =>
  Effect.gen(function*() {
    for (let i = 0; i < 20 && (yield* Queue.size(env.appCalls)) === 0; i++) yield* TestClock.adjust("500 millis")
  })

describe("Bridge", () => {
  it.effect("creates a room per space and a thread per tab, named with the agent's emoji", () =>
    Effect.gen(function*() {
      const { docs, coreEvents, chatEvents, take } = yield* setup
      yield* Queue.offer(coreEvents, {
        _tag: "snapshot",
        seq: 1,
        terminals: [terminal("t1", { template: "claude" }), terminal("t2", { foreground: { pid: 1, name: "zsh", argv: ["zsh"], cwd: "/" } })]
      })
      yield* Queue.offer(chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })

      const room = yield* take
      assert.deepStrictEqual(room, { method: "room.ensure", params: { name: "api" } })
      const t1 = yield* take
      assert.strictEqual(t1.params.name, "✳️ main")
      assert.strictEqual(t1.params.room, "room-api")
      const t2 = yield* take
      assert.strictEqual(t2.params.name, "🐚 Shell Tab")

      yield* Effect.yieldNow
      const saved = docs.get(Store.docName)?.value as Store.State
      assert.deepStrictEqual(saved.adapters.discord, {
        rooms: { sp1: "room-api" },
        threads: { tb1: { thread: "thread-✳️ main", emoji: "✳️" }, tb2: { thread: "thread-🐚 Shell Tab", emoji: "🐚" } }
      })

      // A layout change resyncs, reusing the stored ids.
      yield* Queue.offer(coreEvents, { _tag: "doc", seq: 2, name: "herdr-app", version: 2 })
      assert.strictEqual((yield* take).params.room, "room-api")
      assert.strictEqual((yield* take).params.thread, "thread-✳️ main")
      yield* take
    }))

  it.effect("names an unnamed space as herdr-app does, following its terminal; an unnamed tab by its place", () =>
    Effect.gen(function*() {
      const { docs, coreEvents, chatEvents, take } = yield* setup
      docs.set("herdr-app", {
        value: {
          spaces: [{
            id: "sp9",
            name: "",
            folder: process.env.HOME,
            tabs: [{ id: "tb9", name: "", root: { type: "block", id: "p9", content: { terminal: "t9" } } }]
          }]
        },
        version: 1
      })
      yield* Queue.offer(coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t9")] })
      yield* Queue.offer(chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      assert.deepStrictEqual((yield* take).params, { name: "~" })
      assert.strictEqual((yield* take).params.name, "1")

      // `cd ~/Projects/ram` in its terminal: herdr-app relabels it and the room follows.
      yield* Queue.offer(coreEvents, { _tag: "labels", seq: 2, address: "t9", labels: { where: "ram / 1" } })
      assert.deepStrictEqual((yield* take).params, { room: "room-~", name: "ram" })
      assert.strictEqual((yield* take).params.topic, "ram / 1 — " + process.env.HOME)
    }))

  it.effect("names an unnamed tab after its terminal's title: one rename per window, a given name at once", () =>
    Effect.gen(function*() {
      const { docs, coreEvents, chatEvents, take, calls } = yield* setup
      const tab = (name: string) => ({ id: "tb9", name, root: { type: "block", id: "p9", content: { terminal: "t9" } } })
      const doc = (name: string) => ({ spaces: [{ id: "sp9", name: "tend", folder: "/p/tend", tabs: [tab(name)] }] })
      docs.set("herdr-app", { value: doc(""), version: 1 })
      yield* Queue.offer(coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t9", { template: "claude", title: "✳ Claude Code" })] })
      yield* Queue.offer(chatEvents, { _tag: "adapter.connected", adapter: "telegram", info: { name: "t", version: "0" }, capabilities })
      yield* take // room
      assert.strictEqual((yield* take).params.name, "✳️ 1")
      const quiet = Effect.gen(function*() {
        for (let i = 0; i < 5; i++) yield* Effect.yieldNow
        return (yield* Queue.clear(calls)).filter((c) => c.method === "thread.ensure").map((c) => c.params.name)
      })
      const title = (seq: number, text: string) => Queue.offer(coreEvents, { _tag: "title", seq, address: "t9", title: text })

      // The thread was just made: its first real title renames it at once.
      yield* title(2, "✳ Tend missing resource types")
      assert.deepStrictEqual(yield* quiet, ["✳️ Tend missing resource types"])
      // Spinner frames change the title, not the label.
      yield* title(3, "⠂ Tend missing resource types")
      assert.deepStrictEqual(yield* quiet, [])
      // Another title inside the window waits; the latest goes when it ends.
      yield* title(4, "✳ Second title")
      yield* title(5, "✳ Third title")
      assert.deepStrictEqual(yield* quiet, [])
      yield* TestClock.adjust("9 minutes")
      assert.deepStrictEqual(yield* quiet, [])
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(yield* quiet, ["✳️ Third title"])
      // A name given in herdr goes at once, inside the window.
      docs.set("herdr-app", { value: doc("api-fix"), version: 2 })
      yield* Queue.offer(coreEvents, { _tag: "doc", seq: 6, name: "herdr-app", version: 2 })
      assert.deepStrictEqual(yield* quiet, ["✳️ api-fix"])
      // And a title no longer counts.
      yield* title(7, "✳ Fourth title")
      yield* TestClock.adjust("20 minutes")
      assert.deepStrictEqual(yield* quiet, [])
    }))

  it.effect("posts when an agent turns done or blocked, once per change", () =>
    Effect.gen(function*() {
      const { coreEvents, chatEvents, take, calls } = yield* setup
      yield* Queue.offer(coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
      yield* Queue.offer(chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      yield* Effect.all([take, take, take])

      const status = (seq: number, state: string, extra: object = {}): CoreEvent => ({
        _tag: "status",
        seq,
        address: "t1",
        status: { state, app: "claude-code", ...extra }
      })
      yield* Queue.offer(coreEvents, status(2, "working"))
      yield* Queue.offer(coreEvents, status(3, "done", { msg: "tests pass" }))
      yield* Queue.offer(coreEvents, status(4, "done", { msg: "again" }))
      yield* Queue.offer(coreEvents, status(5, "blocked", { kind: "auth", msg: "Sign in to Grok" }))

      // `blocked` goes out at once; `done` waits for a hook reply first.
      assert.strictEqual((yield* take).params.text, "⚠️ Needs you (auth): Sign in to Grok")
      yield* TestClock.adjust("5 seconds")
      const done = yield* take
      assert.deepStrictEqual(done, {
        method: "message.post",
        params: { place: { kind: "thread", thread: "thread-✳️ main" }, text: "✅ Done: tests pass" }
      })
      yield* TestClock.adjust("5 seconds")
      assert.strictEqual(yield* Queue.size(calls), 0)
    }))

  it.effect("posts without a push while the owner is at the desk", () =>
    Effect.gen(function*() {
      let desk = true
      const { coreEvents, chatEvents, take } = yield* setupWith({ atDesk: () => desk })
      yield* Queue.offer(coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
      yield* Queue.offer(chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      const sync = yield* Effect.all([take, take, take])
      assert.isTrue(sync.every((call) => call.params.silent === undefined)) // only posts and questions

      const blocked = (seq: number): CoreEvent => ({
        _tag: "status",
        seq,
        address: "t1",
        status: { state: "blocked", app: "claude-code", kind: "auth", msg: "Sign in" }
      })
      yield* Queue.offer(coreEvents, blocked(2))
      assert.strictEqual((yield* take).params.silent, true)
      desk = false
      yield* Queue.offer(coreEvents, { _tag: "status", seq: 3, address: "t1", status: { state: "working", app: "claude-code" } })
      yield* Queue.offer(coreEvents, blocked(4))
      assert.strictEqual((yield* take).params.silent, undefined)
    }))

  it.effect("posts the hook's reply instead of a bare Done, split to the adapter's limit", () =>
    Effect.gen(function*() {
      const { coreEvents, chatEvents, take, calls, hooks } = yield* setup
      yield* Queue.offer(coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
      yield* Queue.offer(chatEvents, {
        _tag: "adapter.connected",
        adapter: "discord",
        info: { name: "d", version: "0" },
        capabilities: { ...capabilities, maxText: 100 }
      })
      yield* Effect.all([take, take, take])

      yield* Queue.offer(coreEvents, { _tag: "status", seq: 2, address: "t1", status: { state: "working" } })
      yield* Queue.offer(coreEvents, { _tag: "status", seq: 3, address: "t1", status: { state: "done" } })
      const reply = Array.from({ length: 12 }, (_, i) => `line ${i} of the answer`).join("\n")
      yield* Queue.offer(hooks, { terminal: "t1", event: "Stop", text: reply })
      const parts = chunk(reply, 100)
      assert.isAbove(parts.length, 1)
      for (const part of parts) {
        const posted = yield* take
        assert.strictEqual(posted.params.place.thread, "thread-✳️ main")
        assert.strictEqual(posted.params.text, part)
      }
      yield* TestClock.adjust("5 seconds")
      assert.strictEqual(yield* Queue.size(calls), 0) // no bare "Done"
    }))

  it.effect("shows a long turn's progress in one message, edited, then shrunk to one line", () =>
    Effect.gen(function*() {
      const { coreEvents, chatEvents, take, calls, hooks } = yield* setupWith({ progressEvery: "15 seconds" })
      yield* Queue.offer(coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
      yield* Queue.offer(chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      yield* Effect.all([take, take, take])

      yield* Queue.offer(coreEvents, { _tag: "status", seq: 2, address: "t1", status: { state: "working" } })
      yield* Queue.offer(hooks, { terminal: "t1", event: "PreToolUse", text: "Reading the code.\nmore detail" })
      yield* TestClock.adjust("30 seconds")
      assert.strictEqual(yield* Queue.size(calls), 0) // a quick turn gets no status message

      yield* TestClock.adjust("30 seconds")
      const posted = yield* take
      assert.deepStrictEqual(posted.params, {
        place: { kind: "thread", thread: "thread-✳️ main" },
        text: "⏳ working · 1 min\n› Reading the code."
      })
      yield* Queue.offer(hooks, { terminal: "t1", event: "PreToolUse", text: "Reading the code." }) // same note: nothing new
      yield* Queue.offer(hooks, { terminal: "t1", event: "PreToolUse", text: "Tests pass; writing docs." })
      yield* TestClock.adjust("15 seconds")
      const edited = yield* take
      assert.deepStrictEqual([edited.method, edited.params.text], [
        "message.edit",
        "⏳ working · 1 min\n› Reading the code.\n› Tests pass; writing docs."
      ])
      yield* TestClock.adjust("15 seconds")
      assert.strictEqual(yield* Queue.size(calls), 0) // nothing changed: no edit

      yield* TestClock.adjust("60 seconds")
      yield* take // "2 min"
      yield* Queue.offer(coreEvents, { _tag: "status", seq: 3, address: "t1", status: { state: "done" } })
      const last = yield* take
      assert.deepStrictEqual([last.method, last.params.message, last.params.text], ["message.edit", "m1", "✅ worked 2 min"])
    }))

  it.effect("types the owner's message into the tab's agent and marks it seen", () =>
    Effect.gen(function*() {
      const { coreEvents, chatEvents, take, coreCalls } = yield* setup
      yield* Queue.offer(coreEvents, {
        _tag: "snapshot",
        seq: 1,
        terminals: [terminal("t1", { template: "claude" }), terminal("t2")]
      })
      yield* Queue.offer(chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      yield* Effect.all([take, take, take])

      const received = (thread: string, text: string): ChatEvent => ({
        _tag: "message.received",
        adapter: "discord",
        params: {
          place: { kind: "thread", thread: ThreadId.make(thread) },
          message: MessageId.make("m9"),
          text,
          attachments: []
        }
      })
      yield* Queue.offer(chatEvents, received("thread-✳️ main", "run the tests"))
      assert.deepStrictEqual(yield* Queue.take(coreCalls), {
        method: "terminal.send",
        params: { terminal: "t1", text: "run the tests" }
      })
      const seen = yield* take
      assert.strictEqual(seen.method, "react")
      assert.deepStrictEqual(seen.params.emoji, { kind: "unicode", value: "👀" })

      yield* Queue.offer(chatEvents, received("thread-✳️ main", "blocked"))
      yield* Queue.take(coreCalls)
      const refused = yield* take
      assert.strictEqual(refused.method, "message.post")
      assert.include(refused.params.text, "waiting on a prompt")
      assert.strictEqual(refused.params.replyTo, "m9")

      // A channel the bridge did not make: ignored.
      yield* Queue.offer(chatEvents, received("someone-elses-channel", "hi"))
      yield* Effect.yieldNow
      assert.strictEqual(yield* Queue.size(coreCalls), 0)
    }))
})

describe("permission prompts", () => {
  const connect = (setupValue: Effect.Success<typeof setup>) =>
    Effect.gen(function*() {
      const { coreEvents, chatEvents, take } = setupValue
      yield* Queue.offer(coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
      yield* Queue.offer(chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      yield* Effect.all([take, take, take])
    })
  const blocked = (seq: number, msg: string): CoreEvent => ({
    _tag: "status",
    seq,
    address: "t1",
    status: { state: "blocked", kind: "permission", msg, app: "claude-code" }
  })
  const pressed = (action: string): ChatEvent => ({
    _tag: "action.pressed",
    adapter: "discord",
    params: { place: { kind: "thread", thread: ThreadId.make("thread-✳️ main") }, message: MessageId.make("m1"), action: ActionId.make(action) }
  })

  it.effect("shows Allow / Allow always / Deny and types the agent's keys", () =>
    Effect.gen(function*() {
      const env = yield* setup
      yield* connect(env)
      yield* Queue.offer(env.coreEvents, blocked(2, "approve Bash: pnpm test"))
      const prompt = yield* env.take
      assert.strictEqual(prompt.params.text, "🔐 Permission: approve Bash: pnpm test")
      assert.deepStrictEqual(prompt.params.actions.map((a: any) => [a.id, a.label]), [
        ["prompt:1:allow", "Allow"],
        ["prompt:1:always", "Allow always"],
        ["prompt:1:deny", "Deny"]
      ])

      yield* Queue.offer(env.chatEvents, pressed("prompt:1:allow"))
      assert.deepStrictEqual(yield* Queue.take(env.coreCalls), { method: "terminal.keys", params: { terminal: "t1", keys: ["1"] } })
      const edited = yield* env.take
      assert.deepStrictEqual(edited, {
        method: "message.edit",
        params: {
          place: { kind: "thread", thread: "thread-✳️ main" },
          message: "m1",
          text: "🔐 Permission: approve Bash: pnpm test\n→ ✅ Allowed",
          actions: []
        }
      })

      // The agent moves on; a second press on the old buttons only clears them.
      yield* Queue.offer(env.coreEvents, { _tag: "status", seq: 3, address: "t1", status: { state: "working" } })
      yield* Queue.offer(env.chatEvents, pressed("prompt:1:deny"))
      assert.deepStrictEqual((yield* env.take).params, {
        place: { kind: "thread", thread: "thread-✳️ main" },
        message: "m1",
        actions: []
      })
      assert.strictEqual(yield* Queue.size(env.coreCalls), 0)
    }))

  it.effect("offers only Trust for Grok's trust-this-folder question", () =>
    Effect.gen(function*() {
      const env = yield* setup
      yield* connect(env)
      const asking = blocked(2, "Trust this folder?") as Extract<CoreEvent, { _tag: "status" }>
      yield* Queue.offer(env.coreEvents, { ...asking, status: { ...asking.status!, app: "grok" } })
      const prompt = yield* env.take
      assert.strictEqual(prompt.params.text, "🔐 Permission: Trust this folder?\n(to refuse, answer it in herdr)")
      assert.deepStrictEqual(prompt.params.actions.map((a: any) => [a.id, a.label]), [["prompt:1:allow", "Trust"]])
      yield* Queue.offer(env.chatEvents, pressed("prompt:1:allow"))
      assert.deepStrictEqual((yield* Queue.take(env.coreCalls)).params.keys, ["y"])
    }))

  const no = "Trust this folder?\n/home/me\n ❯ No, exit\n   Yes, I trust this folder"
  const yes = "Trust this folder?\n/home/me\n   No, exit\n ❯ Yes, I trust this folder"

  it.effect("Claude's folder question: Trust moves the cursor to Yes, then enter; a second tap presses nothing", () =>
    Effect.gen(function*() {
      let screen = no
      const env = yield* setupWith({ screen: () => screen, onKeys: (keys) => void (screen = keys[0] === "down" ? yes : screen) })
      yield* connect(env)
      yield* Queue.offer(env.coreEvents, blocked(2, "trust this folder"))
      const prompt = yield* env.take
      assert.match(prompt.params.text, /^🔐 Trust this folder\? `\/tmp`/)
      assert.deepStrictEqual(prompt.params.actions.map((a: any) => [a.id, a.label]), [["prompt:1:allow", "Trust"], ["prompt:1:deny", "Don't trust"]])
      yield* Queue.offer(env.chatEvents, pressed("prompt:1:allow"))
      assert.deepStrictEqual((yield* Queue.take(env.coreCalls)).params.keys, ["down"])
      yield* Queue.offer(env.chatEvents, pressed("prompt:1:allow"))
      assert.deepStrictEqual((yield* env.take).params.actions, []) // the second tap: only its buttons go
      yield* TestClock.adjust("400 millis")
      assert.deepStrictEqual((yield* Queue.take(env.coreCalls)).params.keys, ["enter"])
      assert.match((yield* env.take).params.text, /→ ✅ Trusted$/)
      yield* TestClock.adjust("5 seconds")
      assert.strictEqual(yield* Queue.size(env.coreCalls), 0)
    }))

  it.effect("Claude's folder question: Don't trust is esc; an unreadable screen says so and keeps the prompt", () =>
    Effect.gen(function*() {
      let screen = "drawing"
      const env = yield* setupWith({ screen: () => screen })
      yield* connect(env)
      yield* Queue.offer(env.coreEvents, blocked(2, "trust this folder"))
      yield* env.take
      yield* Queue.offer(env.chatEvents, pressed("prompt:1:allow"))
      for (let i = 0; i < 12; i++) yield* TestClock.adjust("400 millis")
      assert.match((yield* env.take).params.text, /^⚠️ Couldn't answer/)
      assert.strictEqual(yield* Queue.size(env.coreCalls), 0)
      screen = no
      yield* Queue.offer(env.chatEvents, pressed("prompt:1:deny"))
      assert.deepStrictEqual((yield* Queue.take(env.coreCalls)).params.keys, ["esc"])
      assert.match((yield* env.take).params.text, /→ ❌ Not trusted: Claude closed$/)
    }))

  it.effect("a question asked before the tab is in the layout is posted once its thread exists", () =>
    Effect.gen(function*() {
      const env = yield* setupWith({ screen: () => no })
      yield* connect(env)
      yield* Queue.offer(env.coreEvents, { _tag: "created", seq: 2, terminal: terminal("t7", { template: "claude", cwd: "/home/me" }) })
      const asking = blocked(3, "trust this folder") as Extract<CoreEvent, { _tag: "status" }>
      yield* Queue.offer(env.coreEvents, { ...asking, address: "t7" })
      for (let i = 0; i < 10; i++) yield* Effect.yieldNow
      assert.strictEqual(yield* Queue.size(env.calls), 0)
      const tab = { id: "tb7", name: "seven", root: { type: "block", id: "p7", content: { terminal: "t7" } } }
      env.docs.set("herdr-app", { value: { spaces: [{ ...layout.spaces[0]!, tabs: [...layout.spaces[0]!.tabs, tab] }] }, version: 2 })
      const posts = Effect.gen(function*() {
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow
        return (yield* Queue.clear(env.calls)).filter((c) => c.method === "message.post")
      })
      yield* Queue.offer(env.coreEvents, { _tag: "doc", seq: 4, name: "herdr-app", version: 2 })
      const first = yield* posts
      assert.strictEqual(first.length, 1)
      assert.strictEqual(first[0]!.params.place.thread, "thread-✳️ seven")
      // Once is enough: the next layout change posts nothing more.
      yield* Queue.offer(env.coreEvents, { _tag: "doc", seq: 5, name: "herdr-app", version: 2 })
      assert.deepStrictEqual(yield* posts, [])
    }))

  it.effect("clears the buttons when the prompt is answered in herdr", () =>
    Effect.gen(function*() {
      const env = yield* setup
      yield* connect(env)
      yield* Queue.offer(env.coreEvents, blocked(2, "approve Edit: src/a.ts"))
      yield* env.take
      yield* Queue.offer(env.coreEvents, { _tag: "status", seq: 3, address: "t1", status: { state: "working" } })
      const edited = yield* env.take
      assert.strictEqual(edited.method, "message.edit")
      assert.strictEqual(edited.params.text, "🔐 Permission: approve Edit: src/a.ts\n→ answered in herdr")
      assert.deepStrictEqual(edited.params.actions, [])
    }))
})

describe("question forms", () => {
  const thread = { kind: "thread", thread: ThreadId.make("thread-✳️ main") } as const
  const connect = (env: Effect.Success<typeof setup>) =>
    Effect.gen(function*() {
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
      yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      yield* Effect.all([env.take, env.take, env.take])
    })
  const color = { question: "Pick a color", header: "Color", multiSelect: false, options: [{ label: "Red" }, { label: "Green", description: "calm" }] } as const
  const pets = { question: "Pick pets", header: "Pets", multiSelect: true, options: [{ label: "Cat" }, { label: "Dog" }, { label: "Fish" }] } as const
  const ask = (env: Effect.Success<typeof setup>, questions: ReadonlyArray<any>) =>
    Queue.offer(env.hooks, { terminal: "t1", event: "PreToolUse", questions } as any)
  const onScreen = (seq: number): CoreEvent => ({
    _tag: "status",
    seq,
    address: "t1",
    status: { state: "blocked", kind: "question", msg: "answer: Pick a color?", app: "claude-code" }
  })
  const pressed = (action: string): ChatEvent => ({
    _tag: "action.pressed",
    adapter: "discord",
    params: { place: thread, message: MessageId.make("m1"), action: ActionId.make(action) }
  })
  const keys = (env: Effect.Success<typeof setup>) => Queue.take(env.coreCalls).pipe(Effect.map((call) => call.params.keys ?? call.params))

  it.effect("posts a question with its options as buttons; a press types the option's digit", () =>
    Effect.gen(function*() {
      const env = yield* setup
      yield* connect(env)
      yield* ask(env, [color])
      yield* Queue.offer(env.coreEvents, onScreen(2))
      const posted = yield* env.take
      assert.strictEqual(posted.method, "message.post")
      assert.strictEqual(
        posted.params.text,
        "❓ Question · Color\nPick a color\n\n1. **Red**\n2. **Green** — calm\n\n-# Tap one, or write your own answer here."
      )
      assert.deepStrictEqual(posted.params.actions.map((a: any) => [a.id, a.label]), [["q:1:0:0", "Red"], ["q:1:0:1", "Green"]])

      yield* Queue.offer(env.chatEvents, pressed("q:1:0:1"))
      const edited = yield* env.take
      assert.strictEqual(edited.params.text, "❓ Question · Color\nPick a color\n\n1. **Red**\n2. **Green** — calm\n→ Green")
      assert.deepStrictEqual(edited.params.actions, [])
      assert.deepStrictEqual(yield* keys(env), ["2"])
      // One single-select question: the digit submits it; nothing else is typed.
      yield* TestClock.adjust("2 seconds")
      assert.strictEqual(yield* Queue.size(env.coreCalls), 0)
    }))

  it.effect("walks a form of several questions, toggles a multi select, then submits", () =>
    Effect.gen(function*() {
      const env = yield* setup
      yield* connect(env)
      yield* ask(env, [color, pets])
      yield* Queue.offer(env.coreEvents, onScreen(2))
      assert.include((yield* env.take).params.text, "❓ Question 1/2 · Color")
      yield* Queue.offer(env.chatEvents, pressed("q:1:0:0"))
      yield* env.take // the answered question
      assert.deepStrictEqual(yield* keys(env), ["1"])
      const second = yield* env.take
      assert.include(second.params.text, "❓ Question 2/2 · Pets")
      assert.deepStrictEqual(second.params.actions.map((a: any) => a.label), ["Cat", "Dog", "Fish", "Submit ➡"])

      yield* Queue.offer(env.chatEvents, pressed("q:1:1:2"))
      assert.deepStrictEqual(yield* keys(env), ["3"])
      assert.deepStrictEqual((yield* env.take).params.actions.map((a: any) => a.label), ["Cat", "Dog", "✓ Fish", "Submit ➡"])
      yield* Queue.offer(env.chatEvents, pressed("q:1:1:0"))
      yield* keys(env)
      yield* env.take
      yield* Queue.offer(env.chatEvents, pressed("q:1:1:next"))
      assert.include((yield* env.take).params.text, "→ Cat, Fish")
      assert.deepStrictEqual(yield* keys(env), ["tab"])
      yield* TestClock.adjust("1 second")
      assert.deepStrictEqual(yield* keys(env), ["1"]) // the review screen's Submit
    }))

  it.effect("takes the owner's own words: Type something, then the text", () =>
    Effect.gen(function*() {
      const env = yield* setup
      yield* connect(env)
      yield* ask(env, [color])
      yield* Queue.offer(env.coreEvents, onScreen(2))
      yield* env.take
      yield* Queue.offer(env.chatEvents, {
        _tag: "message.received",
        adapter: "discord",
        params: { place: thread, message: MessageId.make("m9"), text: "whatever you recommend", attachments: [] }
      })
      assert.include((yield* env.take).params.text, "→ whatever you recommend")
      assert.deepStrictEqual(yield* keys(env), ["3"])
      yield* TestClock.adjust("1 second")
      assert.deepStrictEqual(yield* Queue.take(env.coreCalls), {
        method: "terminal.send",
        params: { terminal: "t1", text: "whatever you recommend", force: true }
      })
    }))

  it.effect("picks an option with a preview by its digit, then Enter; words close such a form", () =>
    Effect.gen(function*() {
      const env = yield* setup
      yield* connect(env)
      const layout = { ...color, preview: true }
      yield* ask(env, [layout])
      yield* Queue.offer(env.coreEvents, onScreen(2))
      assert.include((yield* env.take).params.text, "-# Tap one. Or write here instead (that closes the form).")
      yield* Queue.offer(env.chatEvents, pressed("q:1:0:1"))
      assert.include((yield* env.take).params.text, "→ Green")
      assert.deepStrictEqual(yield* keys(env), ["2"]) // moves the cursor only
      yield* TestClock.adjust("1 second")
      assert.deepStrictEqual(yield* keys(env), ["enter"])

    }))

  it.effect("closes a form with previews when the owner writes: no Type something there", () =>
    Effect.gen(function*() {
      const env = yield* setup
      yield* connect(env)
      yield* ask(env, [{ ...color, preview: true }])
      yield* Queue.offer(env.coreEvents, onScreen(2))
      yield* env.take
      yield* Queue.offer(env.chatEvents, {
        _tag: "message.received",
        adapter: "discord",
        params: { place: thread, message: MessageId.make("m9"), text: "neither, a grid", attachments: [] }
      })
      assert.include((yield* env.take).params.text, "→ closed; your message went to the agent")
      assert.deepStrictEqual(yield* keys(env), ["esc"])
      yield* TestClock.adjust("1 second")
      assert.deepStrictEqual(yield* Queue.take(env.coreCalls), {
        method: "terminal.send",
        params: { terminal: "t1", text: "neither, a grid", force: true }
      })
    }))

  it.effect("waits a moment for the hook's copy; without one it posts the plain status", () =>
    Effect.gen(function*() {
      const env = yield* setup
      yield* connect(env)
      // The status first, the hook a moment later: still a form.
      yield* Queue.offer(env.coreEvents, onScreen(2))
      yield* Effect.yieldNow
      yield* ask(env, [color])
      assert.include((yield* env.take).params.text, "❓ Question · Color")
      yield* TestClock.adjust("2 seconds")
      // Answered in herdr: the buttons go.
      yield* Queue.offer(env.coreEvents, { _tag: "status", seq: 3, address: "t1", status: { state: "working", app: "claude-code" } })
      const closed = yield* env.take
      assert.include(closed.params.text, "→ answered in herdr")
      assert.deepStrictEqual(closed.params.actions, [])

      // No hook copy at all (another agent): the plain status after the grace.
      yield* Queue.offer(env.coreEvents, onScreen(4))
      for (let i = 0; i < 4; i++) yield* TestClock.adjust("500 millis")
      assert.strictEqual((yield* env.take).params.text, "⚠️ Needs you (question): answer: Pick a color?")
    }))
})

describe("closed tabs and deleted threads", () => {
  const twoSpaces = {
    spaces: [
      layout.spaces[0]!,
      { id: "sp2", name: "web", folder: "/p/web", tabs: [{ id: "tb3", name: "ui", root: { type: "block", id: "p3", content: { terminal: "t3" } } }] }
    ]
  }

  const archiving = { ack: "reaction", closed: "archive" } as const
  const startWith = (settings?: ConfigSettings) => Effect.gen(function*() {
    const env = yield* setupWith(settings === undefined ? {} : { settings })
    env.docs.set("herdr-app", { value: twoSpaces, version: 1 })
    yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
    yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
    yield* Effect.all(Array.from({ length: 5 }, () => env.take)) // 2 rooms, 3 threads
    yield* Effect.yieldNow
    return env
  })
  const start = startWith()

  const relayout = (env: Effect.Success<typeof setup>, value: unknown, version: number) =>
    Effect.gen(function*() {
      env.docs.set("herdr-app", { value, version })
      yield* Queue.offer(env.coreEvents, { _tag: "doc", seq: version, name: "herdr-app", version })
    })

  const drain = (env: Effect.Success<typeof setup>) =>
    Effect.gen(function*() {
      yield* Effect.yieldNow
      const calls = []
      while ((yield* Queue.size(env.calls)) > 0) calls.push(yield* env.take)
      return calls
    })

  it.effect("keeps a closed space's room when deleting it fails, and the next sync deletes it", () =>
    Effect.gen(function*() {
      const env = yield* setupWith({ roomDeleteFailures: 1 })
      env.docs.set("herdr-app", { value: twoSpaces, version: 1 })
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
      yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      yield* Effect.all(Array.from({ length: 5 }, () => env.take)) // 2 rooms, 3 threads
      yield* Effect.yieldNow
      const rooms = () => Object.keys((env.docs.get(Store.docName)?.value as Store.State).adapters.discord!.rooms).sort()
      assert.deepStrictEqual(rooms(), ["sp1", "sp2"])
      // sp2 closes; its room.delete fails: the room stays in the store.
      const roomDelete = Effect.gen(function*() {
        while (true) {
          const call = yield* env.take
          if (call.method === "room.delete") return call.params.room
        }
      })
      yield* relayout(env, { spaces: [layout.spaces[0]!] }, 2)
      assert.strictEqual(yield* roomDelete, "room-web")
      yield* drain(env)
      assert.deepStrictEqual(rooms(), ["sp1", "sp2"])
      // The next sync tries again, and then it is gone.
      yield* relayout(env, { spaces: [layout.spaces[0]!] }, 3)
      assert.strictEqual(yield* roomDelete, "room-web")
      yield* drain(env)
      assert.deepStrictEqual(rooms(), ["sp1"])
    }))

  it.effect("deletes a closed tab's thread at once by default (closed = delete): no archive room", () =>
    Effect.gen(function*() {
      const env = yield* start
      // Closed at the desk: tab tb2 ("Shell Tab") and the whole space sp2.
      yield* relayout(env, { spaces: [{ ...layout.spaces[0]!, tabs: [layout.spaces[0]!.tabs[0]!] }] }, 2)
      yield* env.take // room.ensure api
      yield* env.take // thread.ensure main
      const calls = yield* drain(env)
      assert.deepStrictEqual(calls.map((c) => [c.method, c.params]), [
        ["thread.delete", { thread: "thread-Shell Tab" }],
        ["thread.delete", { thread: "thread-ui" }],
        ["room.delete", { room: "room-web" }]
      ])
      const saved = (env.docs.get(Store.docName)?.value as Store.State).adapters.discord!
      assert.deepStrictEqual(Object.keys(saved.threads), ["tb1"])
      assert.isUndefined(saved.archive)
    }))

  it.effect("archives the threads of closed tabs (closed = archive), deletes the room of a closed space, and sweeps after a week", () =>
    Effect.gen(function*() {
      const env = yield* startWith(archiving)
      // Close tab tb2 ("Shell Tab") and the whole space sp2.
      yield* relayout(env, { spaces: [{ ...layout.spaces[0]!, tabs: [layout.spaces[0]!.tabs[0]!] }] }, 2)
      yield* env.take // room.ensure api
      yield* env.take // thread.ensure main
      const calls = yield* drain(env)
      assert.deepStrictEqual(calls.map((c) => [c.method, c.params]), [
        ["room.ensure", { name: "📦 archive" }],
        ["thread.ensure", { room: "room-📦 archive", thread: "thread-Shell Tab", topic: "closed in herdr; deleted after 7 days" }],
        ["room.ensure", { name: "📦 archive", room: "room-📦 archive" }],
        ["thread.ensure", { room: "room-📦 archive", thread: "thread-ui", topic: "closed in herdr; deleted after 7 days" }],
        ["room.delete", { room: "room-web" }]
      ])
      const saved = (env.docs.get(Store.docName)?.value as Store.State).adapters.discord!
      assert.deepStrictEqual(Object.keys(saved.threads), ["tb1"])
      assert.deepStrictEqual(Object.keys(saved.rooms), ["sp1"])
      assert.deepStrictEqual(Object.keys(saved.archive?.threads ?? {}).sort(), ["thread-Shell Tab", "thread-ui"])

      yield* TestClock.adjust("8 days")
      const swept = yield* drain(env)
      assert.deepStrictEqual(swept.map((c) => [c.method, c.params.thread]).sort(), [
        ["thread.delete", "thread-Shell Tab"],
        ["thread.delete", "thread-ui"]
      ])
      const after = (env.docs.get(Store.docName)?.value as Store.State).adapters.discord!
      assert.deepStrictEqual(after.archive?.threads, {})
    }))

  it.effect("keeps an archived thread through day 6 with closed = archive", () =>
    Effect.gen(function*() {
      const env = yield* startWith(archiving)
      yield* relayout(env, { spaces: [layout.spaces[0]!] }, 2)
      yield* Effect.all(Array.from({ length: 3 }, () => env.take)) // the room and threads left
      yield* drain(env)
      yield* TestClock.adjust("6 days")
      const calls = yield* drain(env)
      assert.isFalse(calls.some((c) => c.method === "thread.delete"))
      const saved = (env.docs.get(Store.docName)?.value as Store.State).adapters.discord!
      assert.deepStrictEqual(Object.keys(saved.archive?.threads ?? {}), ["thread-ui"])
    }))

  it.effect("switching to closed = delete empties the archive at once: its threads, then its room; nothing else", () =>
    Effect.gen(function*() {
      const env = yield* startWith(archiving)
      yield* relayout(env, { spaces: [layout.spaces[0]!] }, 2)
      yield* Effect.all(Array.from({ length: 3 }, () => env.take)) // the room and threads left
      yield* drain(env)
      const before = (env.docs.get(Store.docName)?.value as Store.State).adapters.discord!
      assert.deepStrictEqual(Object.keys(before.archive?.threads ?? {}), ["thread-ui"])

      const reply = yield* Deferred.make<any, any>()
      yield* Queue.offer(env.chatEvents, { _tag: "settings.set", adapter: "discord", params: { key: "closed", value: "delete" }, reply } as any)
      yield* Deferred.await(reply)
      for (let i = 0; i < 5; i++) yield* Effect.yieldNow
      const calls = (yield* drain(env)).filter((c) => c.method.endsWith(".delete"))
      assert.deepStrictEqual(calls.map((c) => [c.method, c.params]), [
        ["thread.delete", { thread: "thread-ui" }],
        ["room.delete", { room: "room-📦 archive" }]
      ])
      const after = (env.docs.get(Store.docName)?.value as Store.State).adapters.discord!
      assert.isUndefined(after.archive)
      assert.deepStrictEqual(Object.keys(after.threads).sort(), ["tb1", "tb2"])

      // Idempotent: the next sync deletes nothing.
      yield* relayout(env, { spaces: [layout.spaces[0]!] }, 3)
      assert.isFalse((yield* drain(env)).some((c) => c.method.endsWith(".delete")))
    }))

  it.effect("the first start with closed = delete empties an archive left from before", () =>
    Effect.gen(function*() {
      const env = yield* setup
      env.docs.set(Store.docName, {
        value: {
          adapters: {
            discord: {
              rooms: { sp1: "room-api" },
              threads: { tb1: { thread: "thread-main" }, tb2: { thread: "thread-Shell Tab" } },
              archive: { room: "arch", threads: { old: { tab: "tb0", archivedAt: 0 } } }
            }
          }
        },
        version: 1
      })
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
      yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      for (let i = 0; i < 5; i++) yield* Effect.yieldNow
      const calls = (yield* drain(env)).filter((c) => c.method.endsWith(".delete"))
      assert.deepStrictEqual(calls.map((c) => [c.method, c.params]), [
        ["thread.delete", { thread: "old" }],
        ["room.delete", { room: "arch" }]
      ])
      assert.isUndefined((env.docs.get(Store.docName)?.value as Store.State).adapters.discord!.archive)
    }))

  it.effect("archives nothing when the layout comes back empty", () =>
    Effect.gen(function*() {
      const env = yield* start
      yield* relayout(env, { spaces: [] }, 2)
      const calls = yield* drain(env)
      assert.deepStrictEqual(calls, [])
      const saved = (env.docs.get(Store.docName)?.value as Store.State).adapters.discord!
      assert.deepStrictEqual(Object.keys(saved.threads).sort(), ["tb1", "tb2", "tb3"])
    }))

  it.effect("deletes a closed tab's thread at once for an adapter without an archive", () =>
    Effect.gen(function*() {
      const env = yield* setup
      env.docs.set("herdr-app", { value: twoSpaces, version: 1 })
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
      yield* Queue.offer(env.chatEvents, {
        _tag: "adapter.connected",
        adapter: "discord",
        info: { name: "d", version: "0" },
        capabilities: { ...capabilities, archive: false }
      })
      yield* Effect.all(Array.from({ length: 5 }, () => env.take))
      yield* relayout(env, { spaces: [{ ...layout.spaces[0]!, tabs: [layout.spaces[0]!.tabs[0]!] }, twoSpaces.spaces[1]!] }, 2)
      yield* Effect.all(Array.from({ length: 4 }, () => env.take)) // the two rooms and tabs left
      const calls = yield* drain(env)
      assert.deepStrictEqual(calls.map((c) => [c.method, c.params]), [["thread.delete", { thread: "thread-Shell Tab" }]])
    }))

  it.effect("closes the tab when the owner deletes its thread", () =>
    Effect.gen(function*() {
      const env = yield* start
      yield* Queue.offer(env.chatEvents, { _tag: "thread.deleted", adapter: "discord", params: { thread: ThreadId.make("thread-ui") } })
      assert.strictEqual(yield* Queue.take(env.closedTabs), "tb3")
      const saved = (env.docs.get(Store.docName)?.value as Store.State).adapters.discord!
      assert.isUndefined(saved.threads.tb3)

      // A thread the bridge does not know: nothing happens.
      yield* Queue.offer(env.chatEvents, { _tag: "thread.deleted", adapter: "discord", params: { thread: ThreadId.make("not-ours") } })
      yield* Effect.yieldNow
      assert.strictEqual(yield* Queue.size(env.closedTabs), 0)
    }))
})

describe("rooms the adapter replaces (Telegram's topics setting)", () => {
  const saved = (env: { readonly docs: Map<string, { value: unknown; version: number }> }) =>
    (env.docs.get(Store.docName)?.value as Store.State).adapters.telegram!
  const connect = (env: Effect.Success<typeof setup>, stored: Store.AdapterState) =>
    Effect.gen(function*() {
      env.docs.set(Store.docName, { value: { adapters: { telegram: stored } }, version: 1 })
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
      yield* Queue.offer(env.chatEvents, {
        _tag: "adapter.connected",
        adapter: "telegram",
        info: { name: "telegram", version: "0" },
        capabilities: { ...capabilities, archive: true }
      })
    })
  const drain = (env: Effect.Success<typeof setup>) =>
    Effect.gen(function*() {
      for (let i = 0; i < 5; i++) yield* Effect.yieldNow
      const calls: Array<[string, unknown]> = []
      while ((yield* Queue.size(env.calls)) > 0) {
        const call = yield* env.take
        // A thread by the id it had, or the room it goes to when new.
        calls.push([call.method, call.method === "thread.ensure" ? (call.params.thread ?? `new in ${call.params.room}`) : call.params.room])
      }
      return calls
    })
  const relayout = (env: Effect.Success<typeof setup>, version: number) =>
    Effect.gen(function*() {
      env.docs.set("herdr-app", { value: layout, version })
      yield* Queue.offer(env.coreEvents, { _tag: "doc", seq: version, name: "herdr-app", version })
    })

  /** A topic per tab: a space's topic gives way to a room of its own, each tab gets a topic. */
  const perTab = (failOnce: { tab?: string }) => (method: string, params: any) => {
    if (method === "room.ensure") return { room: params.room === undefined || /^\d+$/.test(params.room) ? "sA" : params.room, created: false }
    if (method !== "thread.ensure") return undefined
    if (params.thread !== undefined && !params.thread.includes(":")) return { thread: params.thread, created: false }
    if (failOnce.tab !== undefined && params.thread === failOnce.tab) {
      delete failOnce.tab
      return new Error("network: ECONNRESET")
    }
    return { thread: params.thread === "10:a" ? "100" : "101", created: true }
  }

  it.effect("moves every tab into its own thread first, then deletes the space's old room", () =>
    Effect.gen(function*() {
      const env = yield* setupWith({ answer: perTab({}) })
      yield* connect(env, { rooms: { sp1: "10" }, threads: { tb1: { thread: "10:a" }, tb2: { thread: "10:b" } } })
      assert.deepStrictEqual(yield* drain(env), [
        ["room.ensure", "10"],
        ["thread.ensure", "10:a"],
        ["thread.ensure", "10:b"],
        ["room.delete", "10"]
      ])
      const after = saved(env)
      assert.deepStrictEqual(after.rooms, { sp1: "sA" })
      assert.deepStrictEqual(Object.values(after.threads).map((entry) => entry.thread), ["100", "101"])
      assert.isUndefined(after.retired)
      // Done: the next sync changes nothing and deletes nothing.
      yield* relayout(env, 2)
      assert.deepStrictEqual((yield* drain(env)).map(([method]) => method), ["room.ensure", "thread.ensure", "thread.ensure"])
    }))

  it.effect("survives a failure half-way: what moved is saved, the old room waits until every tab has moved", () =>
    Effect.gen(function*() {
      const env = yield* setupWith({ answer: perTab({ tab: "10:b" }), roomDeleteFailures: 1 })
      yield* connect(env, { rooms: { sp1: "10" }, threads: { tb1: { thread: "10:a" }, tb2: { thread: "10:b" } } })
      assert.deepStrictEqual(yield* drain(env), [["room.ensure", "10"], ["thread.ensure", "10:a"], ["thread.ensure", "10:b"]])
      const half = saved(env)
      assert.deepStrictEqual(half.rooms, { sp1: "sA" })
      assert.deepStrictEqual([half.threads.tb1?.thread, half.threads.tb2?.thread], ["100", "10:b"])
      assert.deepStrictEqual(half.retired, ["10"])
      // The next sync moves the rest; deleting the old room fails once (the network) and is kept for later.
      yield* relayout(env, 2)
      assert.deepStrictEqual(yield* drain(env), [["room.ensure", "sA"], ["thread.ensure", "100"], ["thread.ensure", "10:b"], ["room.delete", "10"]])
      assert.deepStrictEqual(saved(env).retired, ["10"])
      assert.strictEqual(saved(env).threads.tb2?.thread, "101")
      yield* relayout(env, 3)
      assert.deepStrictEqual((yield* drain(env)).at(-1), ["room.delete", "10"])
      assert.isUndefined(saved(env).retired)
    }))

  it.effect("goes back: a topic per space again, the tabs' threads moved into it, the old room deleted", () =>
    Effect.gen(function*() {
      const env = yield* setupWith({
        answer: (method, params) =>
          method === "room.ensure"
            ? { room: "20", created: true }
            : method === "thread.ensure"
            ? { thread: params.thread?.startsWith("20:") ? params.thread : `20:${params.thread}`, created: true }
            : undefined
      })
      yield* connect(env, { rooms: { sp1: "sA" }, threads: { tb1: { thread: "100" }, tb2: { thread: "101" } } })
      assert.deepStrictEqual(yield* drain(env), [["room.ensure", "sA"], ["thread.ensure", "100"], ["thread.ensure", "101"], ["room.delete", "sA"]])
      assert.deepStrictEqual(saved(env).rooms, { sp1: "20" })
      assert.deepStrictEqual(Object.values(saved(env).threads).map((entry) => entry.thread), ["20:100", "20:101"])
    }))

  it.effect("a tab closed from the chat (closed = delete): its thread is deleted once the tab is gone", () =>
    Effect.gen(function*() {
      const env = yield* setup
      yield* connect(env, { rooms: {}, threads: {} })
      yield* drain(env)
      const thread = saved(env).threads.tb2!.thread
      yield* Queue.offer(env.chatEvents, { _tag: "thread.deleted", adapter: "telegram", params: { thread: ThreadId.make(thread), archive: true } })
      assert.strictEqual(yield* Queue.take(env.closedTabs), "tb2")
      env.docs.set("herdr-app", { value: { spaces: [{ ...layout.spaces[0]!, tabs: [layout.spaces[0]!.tabs[0]!] }] }, version: 2 })
      yield* Queue.offer(env.coreEvents, { _tag: "doc", seq: 2, name: "herdr-app", version: 2 })
      const calls = yield* drain(env)
      assert.deepStrictEqual(calls.at(-1), ["thread.delete", undefined])
      assert.isUndefined(saved(env).archive)
      assert.isUndefined(saved(env).threads.tb2)
    }))

  it.effect("a tab closed from the chat keeps its thread, archived once the tab is gone (closed = archive)", () =>
    Effect.gen(function*() {
      const env = yield* setupWith({ settings: { ack: "reaction", closed: "archive" } })
      yield* connect(env, { rooms: {}, threads: {} })
      yield* drain(env)
      const thread = saved(env).threads.tb2!.thread
      yield* Queue.offer(env.chatEvents, { _tag: "thread.deleted", adapter: "telegram", params: { thread: ThreadId.make(thread), archive: true } })
      assert.strictEqual(yield* Queue.take(env.closedTabs), "tb2")
      assert.strictEqual(saved(env).threads.tb2?.thread, thread) // kept for the archive
      env.docs.set("herdr-app", { value: { spaces: [{ ...layout.spaces[0]!, tabs: [layout.spaces[0]!.tabs[0]!] }] }, version: 2 })
      yield* Queue.offer(env.coreEvents, { _tag: "doc", seq: 2, name: "herdr-app", version: 2 })
      const calls = yield* drain(env)
      assert.deepStrictEqual(calls.slice(-2), [["room.ensure", undefined], ["thread.ensure", thread]])
      assert.deepStrictEqual(Object.keys(saved(env).archive?.threads ?? {}), [thread])
    }))
})

describe("new tabs from the platform and commands", () => {
  const start = Effect.gen(function*() {
    const env = yield* setup
    yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
    yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
    yield* Effect.all([env.take, env.take, env.take])
    yield* Effect.yieldNow
    return env
  })
  const created = (name: string, room = "room-api", thread = "th-new"): ChatEvent => ({
    _tag: "thread.created",
    adapter: "discord",
    params: { room: RoomId.make(room), thread: ThreadId.make(thread), name }
  })

  it.effect("opens a tab when the name starts with an agent's emoji", () =>
    Effect.gen(function*() {
      const env = yield* start
      yield* Queue.offer(env.chatEvents, created("✳api"))
      yield* untilTab(env)
      assert.deepStrictEqual(yield* Queue.take(env.appCalls), {
        method: "tab.new",
        params: { space: "sp1", name: "api", folder: "/p/api", argv: ["claude"] }
      })
      const posted = yield* env.take
      assert.strictEqual(posted.params.text, "✳️ claude is starting in api / api.")
      const saved = (env.docs.get(Store.docName)?.value as Store.State).adapters.discord!
      assert.deepStrictEqual(saved.threads["tb-new"], { thread: "th-new", emoji: "✳️" })
    }))

  it.effect("makes a message written with the new thread its agent's first task", () =>
    Effect.gen(function*() {
      const env = yield* start
      const message = (text: string, id: string, thread = "th-new"): ChatEvent => ({
        _tag: "message.received",
        adapter: "discord",
        params: { place: { kind: "thread", thread: ThreadId.make(thread) }, message: MessageId.make(id), text, attachments: [] }
      })
      yield* Queue.offer(env.chatEvents, created("✳️fix"))
      yield* Queue.offer(env.chatEvents, message("fix the login form", "u1"))
      assert.deepStrictEqual((yield* env.take).params, {
        place: { kind: "thread", thread: "th-new" },
        message: "u1",
        emoji: { kind: "unicode", value: "👀" }
      })
      yield* TestClock.adjust("2 seconds")
      assert.deepStrictEqual((yield* Queue.take(env.appCalls)).params, {
        space: "sp1",
        name: "fix",
        folder: "/p/api",
        argv: ["claude"],
        task: "fix the login form"
      })

      // While the bot asks who works there, messages wait too.
      yield* Queue.offer(env.chatEvents, created("notes", "room-api", "th-2"))
      yield* env.take // the "starting" post of the first tab
      const ask = yield* env.take
      assert.strictEqual(ask.params.text, "Who works here?")
      yield* Queue.offer(env.chatEvents, message("write it down", "u2", "th-2"))
      yield* env.take // 👀
      yield* Queue.offer(env.chatEvents, {
        _tag: "action.pressed",
        adapter: "discord",
        params: { place: { kind: "thread", thread: ThreadId.make("th-2") }, message: MessageId.make("q1"), action: ActionId.make("newtab:1:shell") }
      })
      yield* env.take // the edited question
      assert.strictEqual((yield* Queue.take(env.appCalls)).params.task, "write it down")
    }))

  it.effect("asks who works here, then opens the tab with the chosen agent", () =>
    Effect.gen(function*() {
      const env = yield* start
      yield* Queue.offer(env.chatEvents, created("notes"))
      const ask = yield* env.take
      assert.strictEqual(ask.method, "ask")
      assert.deepStrictEqual(ask.params.choices.map((c: any) => [c.id, c.label]), [["newtab:1:claude", "claude"], ["newtab:1:shell", "shell"]])

      yield* Queue.offer(env.chatEvents, {
        _tag: "action.pressed",
        adapter: "discord",
        params: { place: { kind: "thread", thread: ThreadId.make("th-new") }, message: MessageId.make("q1"), action: ActionId.make("newtab:1:shell") }
      })
      const edited = yield* env.take
      assert.strictEqual(edited.params.text, "Who works here? → 🐚 shell")
      assert.deepStrictEqual((yield* Queue.take(env.appCalls)).params.argv, ["zsh", "-l"])
    }))

  it.effect("ignores threads outside its rooms and its own threads", () =>
    Effect.gen(function*() {
      const env = yield* start
      yield* Queue.offer(env.chatEvents, created("✳️x", "someone-elses-category"))
      yield* Queue.offer(env.chatEvents, created("✳️ main", "room-api", "thread-✳️ main"))
      yield* Effect.yieldNow
      assert.strictEqual(yield* Queue.size(env.appCalls), 0)
      assert.strictEqual(yield* Queue.size(env.calls), 0)
    }))

  it.effect("answers /screen, /status and /space new", () =>
    Effect.gen(function*() {
      const env = yield* start
      const command = (command: string, args: Record<string, string> = {}, thread = "thread-✳️ main") =>
        Effect.gen(function*() {
          const reply = yield* Deferred.make<{ text: string }, any>()
          yield* Queue.offer(env.chatEvents, {
            _tag: "command.invoked",
            adapter: "discord",
            params: { place: { kind: "thread", thread: ThreadId.make(thread) }, command, args },
            reply
          })
          return (yield* Deferred.await(reply)).text
        })
      assert.strictEqual(yield* command("screen"), "```\nline 1\nˋˋˋcodeˋˋˋ\n$ ready\n```")
      assert.strictEqual(yield* command("status"), "**api**\n  main — ✳️ live\n  Shell Tab — ▫️ gone")
      assert.include(yield* command("space new", { name: "web", folder: "~/p/web", agent: "claude", task: "hi" }), "being made")
      assert.deepStrictEqual(yield* Queue.take(env.appCalls), {
        method: "space.new",
        params: { name: "web", folder: `${process.env.HOME}/p/web`, tab: "claude", argv: ["claude"], task: "hi" }
      })
   

      // No folder: ~/<name>, used if it exists, made if not; a word that is no path is the agent or the task.
      // Real path: new spaces' folders come back with symlinks resolved (macOS's /var → /private/var).
      const home = yield* Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), "home-"))))
      const realHome = process.env.HOME
      process.env.HOME = home
      try {
        yield* command("space new", { name: "zz-x", folder: "claude", task: "go" })
        assert.deepStrictEqual((yield* Queue.take(env.appCalls)).params, {
          name: "zz-x",
          folder: join(home, "zz-x"),
          tab: "claude",
          argv: ["claude"],
          task: "go"
        })
        assert.isTrue(statSync(join(home, "zz-x")).isDirectory())
        // Sanitized: nothing hidden, nothing outside home, never home itself; a file is refused.
        assert.strictEqual(yield* Bridge.defaultFolder(".hidden", home), join(home, "hidden"))
        assert.strictEqual(yield* Bridge.defaultFolder("../../etc", home), join(home, "etc"))
        assert.strictEqual(yield* Bridge.defaultFolder("..", home), join(home, "space"))
        writeFileSync(join(home, "afile"), "")
        assert.match((yield* Effect.flip(Bridge.defaultFolder("afile", home))).message, /exists and is not a folder/)
        mkdirSync(join(home, "mine"))
        yield* command("space new", { name: "mine", folder: "fix", task: "it" })
        assert.deepStrictEqual((yield* Queue.take(env.appCalls)).params, { name: "mine", folder: join(home, "mine"), task: "fix it" })
      } finally {
        process.env.HOME = realHome
        rmSync(home, { recursive: true, force: true })
      }
    }))
})

describe("adapters that drive herdr (protocol for programs)", () => {
  const start = (extra: Partial<typeof capabilities> & { status?: boolean } = {}) =>
    Effect.gen(function*() {
      const env = yield* setup
      yield* Queue.offer(env.coreEvents, {
        _tag: "snapshot",
        seq: 1,
        terminals: [terminal("t1", { template: "claude", status: { state: "idle", app: "claude-code" } })]
      })
      yield* Queue.offer(env.chatEvents, {
        _tag: "adapter.connected",
        adapter: "pipe",
        info: { name: "pipe", version: "0" },
        capabilities: { ...capabilities, ...extra }
      })
      yield* Effect.all([env.take, env.take, env.take])
      yield* Effect.yieldNow
      return env
    })

  it.effect("opens a tab at once with the adapter's agent and task", () =>
    Effect.gen(function*() {
      const env = yield* start()
      yield* Queue.offer(env.chatEvents, {
        _tag: "thread.created",
        adapter: "pipe",
        params: { room: RoomId.make("room-api"), thread: ThreadId.make("th-spec"), name: "spec", agent: "claude", task: "write the spec" }
      })
      assert.deepStrictEqual(yield* Queue.take(env.appCalls), {
        method: "tab.new",
        params: { space: "sp1", name: "spec", folder: "/p/api", argv: ["claude"], task: "write the spec" }
      })
      // No "is starting" post: the program asked for that agent itself (the next post is the refusal below).

      yield* Queue.offer(env.chatEvents, {
        _tag: "thread.created",
        adapter: "pipe",
        params: { room: RoomId.make("room-api"), thread: ThreadId.make("th-x"), name: "x", agent: "nobody" }
      })
      assert.strictEqual((yield* env.take).params.text, "⚠️ No agent named nobody here; the agents are claude, shell.")
      assert.strictEqual(yield* Queue.size(env.appCalls), 0)
    }))

  it.effect("makes a space with its room and first thread, linked for the sync", () =>
    Effect.gen(function*() {
      const env = yield* start()
      const create = (params: any) =>
        Effect.gen(function*() {
          const reply = yield* Deferred.make<any, any>()
          yield* Queue.offer(env.chatEvents, { _tag: "space.create", adapter: "pipe", params, reply })
          return yield* Deferred.await(reply).pipe(Effect.result)
        })
      const made = yield* create({ name: "SD-1234", folder: "~/wt/sd1234", agent: "claude", tab: "spec", task: "read the ticket" })
      assert.deepStrictEqual((yield* Queue.take(env.appCalls)).params, {
        name: "SD-1234",
        folder: `${process.env.HOME}/wt/sd1234`,
        tab: "spec",
        argv: ["claude"],
        task: "read the ticket"
      })
      assert.deepStrictEqual(yield* env.take, { method: "room.ensure", params: { name: "SD-1234" } })
      assert.deepStrictEqual(yield* env.take, {
        method: "thread.ensure",
        params: { room: "room-SD-1234", name: "✳️ spec", topic: `SD-1234 / spec — ${process.env.HOME}/wt/sd1234` }
      })
      assert.deepStrictEqual(made, Result.succeed({ room: "room-SD-1234", thread: "thread-✳️ spec" }))
      const saved = (env.docs.get(Store.docName)?.value as Store.State).adapters.pipe!
      assert.strictEqual(saved.rooms["sp-new"], "room-SD-1234")
      assert.deepStrictEqual(saved.threads["tb-first"], { thread: "thread-✳️ spec", emoji: "✳️" })

      const refused = yield* create({ name: "x", folder: "/x", agent: "nobody" })
      assert.isTrue(Result.isFailure(refused) && refused.failure.code === -32602)
    }))

  it.effect("closes the space when the owner deletes its room", () =>
    Effect.gen(function*() {
      const env = yield* start()
      yield* Queue.offer(env.chatEvents, { _tag: "room.deleted", adapter: "pipe", params: { room: RoomId.make("room-api") } })
      assert.deepStrictEqual(yield* Queue.take(env.appCalls), { method: "space.close", params: { id: "sp1" } })
      yield* Queue.offer(env.chatEvents, { _tag: "room.deleted", adapter: "pipe", params: { room: RoomId.make("not-ours") } })
      yield* Effect.yieldNow
      assert.strictEqual(yield* Queue.size(env.appCalls), 0)
    }))

  it.effect("sends agents' states as data to an adapter that asks for them", () =>
    Effect.gen(function*() {
      const env = yield* start({ status: true })
      // On connect: the current state of every agent in its threads.
      assert.deepStrictEqual(yield* env.take, {
        method: "thread.status",
        params: { thread: "thread-✳️ main", terminal: "t1", state: "idle" }
      })
      yield* Queue.offer(env.coreEvents, { _tag: "status", seq: 2, address: "t1", status: { state: "working", app: "claude-code" } })
      assert.deepStrictEqual((yield* env.take).params.state, "working")
      yield* Queue.offer(env.coreEvents, {
        _tag: "status",
        seq: 3,
        address: "t1",
        status: { state: "blocked", app: "claude-code", kind: "auth", msg: "Sign in" }
      })
      assert.deepStrictEqual(yield* env.take, {
        method: "thread.status",
        params: { thread: "thread-✳️ main", terminal: "t1", state: "blocked", kind: "auth", text: "Sign in" }
      })
      yield* env.take // "⚠️ Needs you" for the chat side
      yield* Queue.offer(env.coreEvents, { _tag: "removed", seq: 4, address: "t1" })
      assert.deepStrictEqual((yield* env.take).params.state, "gone")
    }))
})

describe("the control room (direct conversation)", () => {
  const direct = { kind: "direct" as const }
  it.effect("turns a message into a task: asks where, then opens a tab with it", () =>
    Effect.gen(function*() {
      const env = yield* setup
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [] })
      yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      yield* Effect.all([env.take, env.take, env.take])

      yield* Queue.offer(env.chatEvents, {
        _tag: "message.received",
        adapter: "discord",
        params: { place: direct, message: MessageId.make("d1"), text: "🐚 Run the nightly backup check", attachments: [] }
      })
      const ask = yield* env.take
      assert.strictEqual(ask.method, "ask")
      assert.strictEqual(ask.params.text, "🐚 shell, where?")
      assert.deepStrictEqual(ask.params.choices, [{ id: "task:1:sp1", label: "api" }])

      yield* Queue.offer(env.chatEvents, {
        _tag: "action.pressed",
        adapter: "discord",
        params: { place: direct, message: MessageId.make("q1"), action: ActionId.make("task:1:sp1") }
      })
      assert.deepStrictEqual(yield* Queue.take(env.appCalls), {
        method: "tab.new",
        params: { space: "sp1", name: "run-the-nightly", folder: "/p/api", argv: ["zsh", "-l"], task: "Run the nightly backup check" }
      })
      assert.strictEqual((yield* env.take).params.text, "🐚 shell, where?\n→ started in api / run-the-nightly; follow it in its channel.")

      // "help" gets the help text.
      yield* Queue.offer(env.chatEvents, {
        _tag: "message.received",
        adapter: "discord",
        params: { place: direct, message: MessageId.make("d2"), text: "help", attachments: [] }
      })
      assert.include((yield* env.take).params.text, "control room")
    }))
})

describe("dashboard", () => {
  it.effect("posts one status message in the direct conversation, then edits it as agents change", () =>
    Effect.gen(function*() {
      const env = yield* setupWith({ dashboardEvery: "10 seconds" })
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
      yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      yield* Effect.all([env.take, env.take, env.take])

      yield* TestClock.adjust("10 seconds")
      const posted = yield* env.take
      assert.strictEqual(posted.method, "message.post")
      assert.deepStrictEqual(posted.params.place, { kind: "direct" })
      assert.isTrue(posted.params.text.startsWith("**api**\n  main — ✳️ live"))
      yield* Effect.yieldNow
      assert.strictEqual((env.docs.get(Store.docName)?.value as Store.State).adapters.discord!.dashboard, "m1")

      // A layout change syncs the threads; the dashboard is still that message.
      yield* Queue.offer(env.coreEvents, { _tag: "doc", seq: 2, name: "herdr-app", version: 1 })
      yield* Effect.all([env.take, env.take, env.take])
      yield* Effect.yieldNow
      assert.strictEqual((env.docs.get(Store.docName)?.value as Store.State).adapters.discord!.dashboard, "m1")

      yield* Queue.offer(env.coreEvents, {
        _tag: "status",
        seq: 2,
        address: "t1",
        status: { state: "working", msg: "Running tests" }
      })
      yield* TestClock.adjust("10 seconds")
      const edited = yield* env.take
      assert.strictEqual(edited.method, "message.edit")
      assert.strictEqual(edited.params.message, "m1")
      assert.include(edited.params.text, "main — ✳️ ⏳ working: Running tests")

      // Nothing changed: no edit.
      yield* TestClock.adjust("30 seconds")
      assert.strictEqual(yield* Queue.size(env.calls), 0)
    }))
})

describe("dashboard off", () => {
  it.effect("posts no live status; an old one says so once and is forgotten", () =>
    Effect.gen(function*() {
      const env = yield* setupWith({ dashboardEvery: "10 seconds", withoutDashboard: ["discord"] })
      env.docs.set(Store.docName, { value: { adapters: { discord: { rooms: {}, threads: {}, dashboard: "old" } } }, version: 1 })
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
      yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      yield* Effect.all([env.take, env.take, env.take])
      yield* TestClock.adjust("10 seconds")
      const edited = yield* env.take
      assert.deepStrictEqual([edited.method, edited.params.message, edited.params.text], [
        "message.edit",
        "old",
        "The live status is off here; `/status` shows it."
      ])
      yield* Queue.offer(env.coreEvents, { _tag: "status", seq: 2, address: "t1", status: { state: "idle" } })
      yield* TestClock.adjust("30 seconds")
      yield* Effect.yieldNow
      assert.strictEqual((env.docs.get(Store.docName)?.value as Store.State).adapters.discord!.dashboard, undefined)
      const left: Array<{ method: string; params: any }> = []
      for (let next = yield* Queue.poll(env.calls); next._tag === "Some"; next = yield* Queue.poll(env.calls)) left.push(next.value)
      assert.isFalse(left.some((call) => call.params?.place?.kind === "direct"))
    }))
})

describe("split tabs", () => {
  const split = {
    spaces: [{
      id: "sp1",
      name: "api",
      folder: "/p/api",
      tabs: [{
        id: "tb1",
        name: "main",
        root: {
          type: "row",
          id: "tb1",
          children: [
            { type: "block", id: "p1", content: { terminal: "t1" } },
            { type: "block", id: "p2", content: { terminal: "t2" } }
          ]
        }
      }]
    }]
  }
  const start = Effect.gen(function*() {
    const env = yield* setup
    env.docs.set("herdr-app", { value: split, version: 1 })
    yield* Queue.offer(env.coreEvents, {
      _tag: "snapshot",
      seq: 1,
      terminals: [
        terminal("t1", { template: "claude" }),
        terminal("t2", { foreground: { pid: 2, name: "zsh", argv: ["zsh", "-l"], cwd: "/" } })
      ]
    })
    yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
    yield* Effect.all([env.take, env.take]) // room, thread
    yield* Effect.yieldNow
    return env
  })
  const place = { kind: "thread" as const, thread: ThreadId.make("thread-✳️ main") }
  const message = (text: string, replyTo?: string): ChatEvent => ({
    _tag: "message.received",
    adapter: "discord",
    params: {
      place,
      message: MessageId.make("o1"),
      text,
      attachments: [],
      ...(replyTo === undefined ? {} : { replyTo: MessageId.make(replyTo) })
    }
  })

  it.effect("asks who a plain message is for, then sends it there", () =>
    Effect.gen(function*() {
      const env = yield* start
      yield* Queue.offer(env.chatEvents, message("run the tests"))
      const ask = yield* env.take
      assert.strictEqual(ask.params.text, "Who is this for?")
      assert.deepStrictEqual(ask.params.choices, [
        { id: "send:1:t1", label: "✳️ claude" },
        { id: "send:1:t2", label: "🐚 shell" }
      ])
      yield* Queue.offer(env.chatEvents, {
        _tag: "action.pressed",
        adapter: "discord",
        params: { place, message: MessageId.make("q1"), action: ActionId.make("send:1:t2") }
      })
      assert.strictEqual((yield* env.take).params.text, "Who is this for? → 🐚 shell")
      assert.deepStrictEqual(yield* Queue.take(env.coreCalls), {
        method: "terminal.send",
        params: { terminal: "t2", text: "run the tests" }
      })
      const seen = yield* env.take
      assert.deepStrictEqual([seen.method, seen.params.message], ["react", "o1"])
    }))

  it.effect("signs the panes' messages, and a reply goes back to the pane that wrote it", () =>
    Effect.gen(function*() {
      const env = yield* start
      yield* Queue.offer(env.hooks, { terminal: "t1", event: "Stop", text: "All green." })
      const posted = yield* env.take
      assert.strictEqual(posted.params.text, "✳️ claude · All green.")
      yield* Queue.offer(env.chatEvents, message("now commit", "m1")) // the fake chat names every post m1
      assert.deepStrictEqual((yield* Queue.take(env.coreCalls)).params, { terminal: "t1", text: "now commit" })
    }))

  it.effect("sends to the agent named by a leading emoji, without the emoji", () =>
    Effect.gen(function*() {
      const env = yield* start
      yield* Queue.offer(env.chatEvents, message("🐚 ls -la"))
      assert.deepStrictEqual((yield* Queue.take(env.coreCalls)).params, { terminal: "t2", text: "ls -la" })
    }))
})

describe("attachments", () => {
  it.live("puts a screenshot beside the agent and tells it where", () =>
    Effect.gen(function*() {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
      const server = createServer((_, response) => response.end(png))
      yield* Effect.acquireRelease(
        Effect.callback<void>((resume) => {
          server.listen(0, "127.0.0.1", () => resume(Effect.void))
        }),
        () => Effect.sync(() => server.close())
      )
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/image.png`

      const env = yield* setup
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
      yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      yield* Effect.all([env.take, env.take, env.take])
      yield* Queue.offer(env.chatEvents, {
        _tag: "message.received",
        adapter: "discord",
        params: {
          place: { kind: "thread", thread: ThreadId.make("thread-✳️ main") },
          message: MessageId.make("o1"),
          text: "",
          attachments: [{ name: "image.png", url, size: png.length, contentType: "image/png" }]
        }
      })
      const put = yield* Queue.take(env.coreCalls)
      assert.strictEqual(put.method, "terminal.put")
      assert.deepStrictEqual([put.params.terminal, put.params.name], ["t1", "image.png"])
      assert.deepStrictEqual(Buffer.from(put.params.data, "base64"), png)
      assert.deepStrictEqual((yield* Queue.take(env.coreCalls)).params, {
        terminal: "t1",
        text: "[file: /state/files/t1/image.png]"
      })
    }).pipe(Effect.scoped))

  it.live("refuses files over 8 MB without downloading them", () =>
    Effect.gen(function*() {
      const env = yield* setup
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
      yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      yield* Effect.all([env.take, env.take, env.take])
      yield* Queue.offer(env.chatEvents, {
        _tag: "message.received",
        adapter: "discord",
        params: {
          place: { kind: "thread", thread: ThreadId.make("thread-✳️ main") },
          message: MessageId.make("o1"),
          text: "look",
          attachments: [{ name: "big.mov", url: "http://127.0.0.1:9/never", size: 9 * 1024 * 1024 }]
        }
      })
      assert.deepStrictEqual((yield* Queue.take(env.coreCalls)).params, {
        terminal: "t1",
        text: "look\n[file: big.mov: too large (max 8 MB)]"
      })
    }).pipe(Effect.scoped))
})

describe("files from the agent", () => {
  const replyWith = (adapterCapabilities: typeof capabilities, text: (path: string) => string) =>
    Effect.gen(function*() {
      const folder = mkdtempSync(join(tmpdir(), "herdr-link-"))
      const path = join(folder, "chart.png")
      writeFileSync(path, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      const env = yield* setup
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
      yield* Queue.offer(env.chatEvents, {
        _tag: "adapter.connected",
        adapter: "discord",
        info: { name: "d", version: "0" },
        capabilities: adapterCapabilities
      })
      yield* Effect.all([env.take, env.take, env.take])
      yield* Queue.offer(env.hooks, { terminal: "t1", event: "Stop", text: text(path) })
      return { posted: (yield* env.take).params, path }
    })

  it.live("sends the files a reply names, and says which could not go", () =>
    Effect.gen(function*() {
      const { posted, path } = yield* replyWith(capabilities, (path) => `Here it is.\n[file: ${path}]\n[file: /no/such.png]`)
      assert.strictEqual(posted.text, "Here it is.\n📎 /no/such.png: no such file")
      assert.deepStrictEqual(posted.files, [{ path, name: "chart.png" }])
    }).pipe(Effect.scoped))

  it.live("gives an adapter that takes no files the paths, and a reply of files only a line", () =>
    Effect.gen(function*() {
      const { posted, path } = yield* replyWith({ ...capabilities, files: false }, (path) => `[file: ${path}]`)
      assert.strictEqual(posted.text, `📎 chart.png\n📎 \`${path}\``)
      assert.isUndefined(posted.files)
    }).pipe(Effect.scoped))
})

describe("adapters without rooms", () => {
  it.effect("makes top-level threads named after space and tab, and deletes them when the tab closes", () =>
    Effect.gen(function*() {
      const env = yield* setup
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
      yield* Queue.offer(env.chatEvents, {
        _tag: "adapter.connected",
        adapter: "plain",
        info: { name: "plain", version: "0" },
        capabilities: { ...capabilities, rooms: false }
      })
      const first = yield* env.take
      assert.deepStrictEqual([first.method, first.params.name, first.params.room], ["thread.ensure", "✳️api / main", undefined])
      yield* env.take
      env.docs.set("herdr-app", { value: { spaces: [{ ...layout.spaces[0]!, tabs: [layout.spaces[0]!.tabs[0]!] }] }, version: 2 })
      yield* Queue.offer(env.coreEvents, { _tag: "doc", seq: 2, name: "herdr-app", version: 2 })
      yield* env.take // the remaining tab
      assert.deepStrictEqual(yield* env.take, { method: "thread.delete", params: { thread: "thread-api / Shell Tab" } })
    }))

  const startPlain = Effect.gen(function*() {
    const env = yield* setup
    yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
    yield* Queue.offer(env.chatEvents, {
      _tag: "adapter.connected",
      adapter: "plain",
      info: { name: "plain", version: "0" },
      capabilities: { ...capabilities, rooms: false }
    })
    yield* Effect.all([env.take, env.take])
    yield* Effect.yieldNow
    return env
  })
  const createdPlain = (name: string): ChatEvent => ({
    _tag: "thread.created",
    adapter: "plain",
    params: { thread: ThreadId.make("th-new"), name }
  })

  it.effect("opens a tab from a new thread named `✳️space / tab`", () =>
    Effect.gen(function*() {
      const env = yield* startPlain
      yield* Queue.offer(env.chatEvents, createdPlain("✳️ API / fix login"))
      yield* untilTab(env)
      assert.deepStrictEqual((yield* Queue.take(env.appCalls)).params, {
        space: "sp1",
        name: "fix login",
        folder: "/p/api",
        argv: ["claude"]
      })
    }))

  it.effect("asks which space for a new thread that names none, then who works there", () =>
    Effect.gen(function*() {
      const env = yield* startPlain
      yield* Queue.offer(env.chatEvents, createdPlain("notes"))
      const where = yield* env.take
      assert.strictEqual(where.params.text, "Which space?")
      assert.deepStrictEqual(where.params.choices.map((c: any) => [c.id, c.label]), [["newtab:1@sp1", "api"]])
      const press = (action: string): ChatEvent => ({
        _tag: "action.pressed",
        adapter: "plain",
        params: { place: { kind: "thread", thread: ThreadId.make("th-new") }, message: MessageId.make("q1"), action: ActionId.make(action) }
      })
      yield* Queue.offer(env.chatEvents, press("newtab:1@sp1"))
      assert.strictEqual((yield* env.take).params.text, "Which space? → api")
      const who = yield* env.take
      assert.strictEqual(who.params.text, "Who works here?")
      yield* Queue.offer(env.chatEvents, press("newtab:2:shell"))
      yield* env.take // the edited question
      assert.deepStrictEqual((yield* Queue.take(env.appCalls)).params, {
        space: "sp1",
        name: "notes",
        folder: "/p/api",
        argv: ["zsh", "-l"]
      })
    }))
})

describe("machines", () => {
  it.effect("adds this computer's name, or the herdr machine of a remote space, to room names", () =>
    Effect.gen(function*() {
      const env = yield* setupWith({ machine: "laptop" })
      env.docs.set("herdr-app", {
        value: {
          spaces: [
            { ...layout.spaces[0]!, tabs: [] },
            { id: "sp2", name: "api", folder: "/srv/api", machine: "build-box", tabs: [] }
          ]
        },
        version: 1
      })
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [] })
      yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      assert.strictEqual((yield* env.take).params.name, "api · laptop")
      assert.strictEqual((yield* env.take).params.name, "api · build-box")
    }))

  it.effect("keeps a separate archive per computer", () =>
    Effect.gen(function*() {
      const env = yield* setupWith({ machine: "laptop", settings: { ack: "reaction", closed: "archive" } })
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [] })
      yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      yield* Effect.all([env.take, env.take, env.take])
      env.docs.set("herdr-app", { value: { spaces: [{ ...layout.spaces[0]!, tabs: [layout.spaces[0]!.tabs[0]!] }] }, version: 2 })
      yield* Queue.offer(env.coreEvents, { _tag: "doc", seq: 2, name: "herdr-app", version: 2 })
      yield* Effect.all([env.take, env.take]) // room and the remaining thread
      assert.deepStrictEqual((yield* env.take).params, { name: "📦 archive · laptop" })
    }))
})

describe("slug", () => {
  it("names a tab after the task's first words", () => {
    assert.strictEqual(Bridge.slug("Fix the flaky login test, please"), "fix-the-flaky")
    assert.strictEqual(Bridge.slug("Перевір логи"), "перевір-логи")
    assert.strictEqual(Bridge.slug("!!!"), "task")
  })
})

describe("agentOf", () => {
  it("matches by template, then reported app, then program", () => {
    assert.strictEqual(Bridge.agentOf(agents, terminal("t", { template: "claude" })), "claude")
    assert.strictEqual(
      Bridge.agentOf(agents, terminal("t", { status: { state: "idle", app: "claude-code" } })),
      "claude"
    )
    assert.strictEqual(
      Bridge.agentOf(agents, terminal("t", { foreground: { pid: 1, name: "zsh", argv: ["/bin/zsh"], cwd: "/" } })),
      "shell"
    )
    assert.isUndefined(Bridge.agentOf(agents, terminal("t")))
  })
})

describe("acknowledgement and the turn's progress message (ack setting)", () => {
  const begin = (extra: Parameters<typeof setupWith>[0] = {}) =>
    Effect.gen(function*() {
      const env = yield* setupWith({ progressEvery: "15 seconds", ...extra })
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude", status: { state: "done" } })] })
      yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      yield* Effect.all([env.take, env.take, env.take])
      const say = (text: string, message = "m9") =>
        Queue.offer(env.chatEvents, {
          _tag: "message.received",
          adapter: "discord",
          params: { place: { kind: "thread", thread: ThreadId.make("thread-✳️ main") }, message: MessageId.make(message), text, attachments: [] }
        })
      return { ...env, say }
    })

  it.effect("message: a silent 'on it' reply becomes the progress message, then is deleted and the reply posted new", () =>
    Effect.gen(function*() {
      const env = yield* begin({ settings: { ack: "message" } })
      yield* env.say("run the tests")
      yield* Queue.take(env.coreCalls) // terminal.send
      const onIt = yield* env.take
      assert.deepStrictEqual([onIt.method, onIt.params.text, onIt.params.replyTo, onIt.params.silent], ["message.post", "⏳ on it…", "m9", true])
      yield* Queue.offer(env.coreEvents, { _tag: "status", seq: 2, address: "t1", status: { state: "working" } })
      yield* Queue.offer(env.hooks, { terminal: "t1", event: "PreToolUse", text: "Reading the code." })
      yield* TestClock.adjust("30 seconds")
      assert.strictEqual(yield* Queue.size(env.calls), 0) // still "on it": no edit for a quick turn
      yield* TestClock.adjust("30 seconds")
      const edited = yield* env.take
      assert.deepStrictEqual([edited.method, edited.params.message, edited.params.text], ["message.edit", "m1", "⏳ working · 1 min\n› Reading the code."])
      // No second message for the same turn, whatever comes.
      yield* env.say("and the lint", "m10")
      yield* Queue.take(env.coreCalls)
      yield* Effect.yieldNow
      assert.strictEqual(yield* Queue.size(env.calls), 0)

      yield* Queue.offer(env.hooks, { terminal: "t1", event: "Stop", text: "All green." })
      const removed = yield* env.take
      assert.deepStrictEqual([removed.method, removed.params.message], ["message.delete", "m1"])
      const reply = yield* env.take
      assert.deepStrictEqual([reply.method, reply.params.text], ["message.post", "All green."])
      yield* Queue.offer(env.coreEvents, { _tag: "status", seq: 3, address: "t1", status: { state: "done" } })
      yield* TestClock.adjust("5 seconds")
      assert.strictEqual(yield* Queue.size(env.calls), 0) // the hook's reply said it: no "Done", nothing to delete
    }))

  it.effect("message: a prompt at the end of the turn is posted new, after the placeholder is deleted", () =>
    Effect.gen(function*() {
      const env = yield* begin({ settings: { ack: "message" } })
      yield* env.say("deploy")
      yield* Queue.take(env.coreCalls)
      yield* env.take // on it
      yield* Queue.offer(env.coreEvents, { _tag: "status", seq: 2, address: "t1", status: { state: "working" } })
      yield* Queue.offer(env.coreEvents, { _tag: "status", seq: 3, address: "t1", status: { state: "blocked", kind: "permission", msg: "Run deploy.sh?" } })
      const removed = yield* env.take
      assert.deepStrictEqual([removed.method, removed.params.message], ["message.delete", "m1"])
      const prompt = yield* env.take
      assert.strictEqual(prompt.method, "message.post")
      assert.include(prompt.params.text, "Run deploy.sh?")
      assert.isAbove(prompt.params.actions.length, 0)
    }))

  it.effect("message: an adapter that cannot delete gets the one-line summary instead", () =>
    Effect.gen(function*() {
      const env = yield* begin({ settings: { ack: "message" }, noDelete: true })
      yield* env.say("go")
      yield* Queue.take(env.coreCalls)
      yield* env.take
      yield* Queue.offer(env.coreEvents, { _tag: "status", seq: 2, address: "t1", status: { state: "working" } })
      yield* Queue.offer(env.coreEvents, { _tag: "status", seq: 3, address: "t1", status: { state: "done" } })
      assert.strictEqual((yield* env.take).method, "message.delete")
      const edit = yield* env.take
      assert.deepStrictEqual([edit.method, edit.params.text], ["message.edit", "✅ worked 1 min"])
    }))

  it.effect("message: an 'on it' the agent never starts on is taken back after a minute", () =>
    Effect.gen(function*() {
      const env = yield* begin({ settings: { ack: "message" } })
      yield* env.say("hello?")
      yield* Queue.take(env.coreCalls)
      yield* env.take
      // A repeated "done" (the last turn's) does not end it.
      yield* Queue.offer(env.coreEvents, { _tag: "status", seq: 2, address: "t1", status: { state: "done", msg: "x" } })
      yield* TestClock.adjust("45 seconds")
      assert.strictEqual(yield* Queue.size(env.calls), 0)
      yield* TestClock.adjust("15 seconds")
      assert.strictEqual((yield* env.take).method, "message.delete")
    }))

  it.effect("none posts nothing; reaction keeps 👀; a long turn's own progress message still shrinks with reaction", () =>
    Effect.gen(function*() {
      const quiet = yield* begin({ settings: { ack: "none" } })
      yield* quiet.say("hi")
      yield* Queue.take(quiet.coreCalls)
      yield* Effect.yieldNow
      assert.strictEqual(yield* Queue.size(quiet.calls), 0)

      const env = yield* begin({ settings: { ack: "reaction" } })
      yield* env.say("hi")
      yield* Queue.take(env.coreCalls)
      assert.strictEqual((yield* env.take).method, "react")
    }))

  it.effect("the setting changed from the chat applies to the next message, and Reset goes back to the config's", () =>
    Effect.gen(function*() {
      const env = yield* begin({ settings: { ack: "reaction" } })
      const ask = <K extends "settings.get" | "settings.set">(tag: K, params: any) =>
        Effect.gen(function*() {
          const reply = yield* Deferred.make<any, any>()
          yield* Queue.offer(env.chatEvents, { _tag: tag, adapter: "discord", params, reply } as any)
          return yield* Deferred.await(reply).pipe(Effect.result)
        })
      const before = yield* ask("settings.get", {})
      assert.isTrue(Result.isSuccess(before))
      const ack = (before as any).success.settings.find((s: any) => s.key === "ack")
      assert.deepStrictEqual([ack.value, ack.source], ["reaction", "config"])
      assert.deepStrictEqual(ack.choices.map((c: any) => c.value), ["message", "reaction", "none"])

      const refused = yield* ask("settings.set", { key: "ack", value: "loud" })
      assert.isTrue(Result.isFailure(refused))
      assert.include((refused as any).failure.message, "one of message, reaction, none")

      const set = yield* ask("settings.set", { key: "ack", value: "none" })
      assert.deepStrictEqual(
        ((set as any).success.settings.find((s: any) => s.key === "ack")),
        { ...ack, value: "none", source: "here" }
      )
      yield* env.say("quiet please")
      yield* Queue.take(env.coreCalls)
      yield* Effect.yieldNow
      assert.strictEqual(yield* Queue.size(env.calls), 0)

      const reset = yield* ask("settings.set", { key: "ack" })
      assert.strictEqual((reset as any).success.settings.find((s: any) => s.key === "ack").source, "config")
      yield* env.say("again")
      yield* Queue.take(env.coreCalls)
      assert.strictEqual((yield* env.take).method, "react")
    }))

  it.effect("new Claude tabs get --permission-mode and --model from the settings; default adds nothing", () =>
    Effect.gen(function*() {
      const env = yield* begin({ settings: { ack: "reaction", claude_mode: "manual", claude_model: "opus" } })
      const reply = yield* Deferred.make<{ text: string }, any>()
      yield* Queue.offer(env.chatEvents, {
        _tag: "command.invoked",
        adapter: "discord",
        params: { place: { kind: "direct" }, command: "space new", args: { name: "web", folder: "~/p/web", agent: "claude" } },
        reply
      })
      yield* Deferred.await(reply)
      assert.deepStrictEqual((yield* Queue.take(env.appCalls)).params.argv, ["claude", "--permission-mode", "manual", "--model", "opus"])
      assert.deepStrictEqual(Bridge.isClaude({ argv: ["/usr/bin/claude", "--x"], emoji: "x" }), true)
      assert.deepStrictEqual(Bridge.isClaude({ argv: ["zsh"], emoji: "x" }), false)
    }))
})

describe("/mode", () => {
  /** A fake Claude footer that shift+tab moves round `cycle`. */
  const claude = (cycle: ReadonlyArray<string>, at = 0) => {
    let index = at
    const footer = (mode: string) => `❯ \n────\n  ${mode === "manual" ? "⏸ manual mode on · ? for shortcuts" : `⏵⏵ ${mode} on (shift+tab to cycle)`}\n`
    return {
      screen: () => footer(cycle[index]!),
      onKeys: (keys: ReadonlyArray<string>) => {
        if (keys.includes("shift+tab")) index = (index + 1) % cycle.length
      },
      now: () => cycle[index]
    }
  }

  const begin = (fake: ReturnType<typeof claude> | { screen: () => string; onKeys?: () => void }, shell = false) =>
    Effect.gen(function*() {
      const env = yield* setupWith({ screen: fake.screen, ...(fake.onKeys === undefined ? {} : { onKeys: fake.onKeys }) })
      const thread = shell ? "thread-🐚 main" : "thread-✳️ main"
      yield* Queue.offer(env.coreEvents, {
        _tag: "snapshot",
        seq: 1,
        terminals: [shell ? terminal("t1", { foreground: { pid: 1, name: "zsh", argv: ["zsh"], cwd: "/" } }) : terminal("t1", { template: "claude" })]
      })
      yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      yield* Effect.all([env.take, env.take, env.take])
      const command = (args: Record<string, string> = {}) =>
        Effect.gen(function*() {
          const reply = yield* Deferred.make<any, any>()
          yield* Queue.offer(env.chatEvents, {
            _tag: "command.invoked",
            adapter: "discord",
            params: { place: { kind: "thread", thread: ThreadId.make(thread) }, command: "mode", args },
            reply
          })
          return yield* Deferred.await(reply)
        })
      const press = (action: string) =>
        Queue.offer(env.chatEvents, {
          _tag: "action.pressed",
          adapter: "discord",
          params: { place: { kind: "thread", thread: ThreadId.make("thread-✳️ main") }, message: MessageId.make("r1"), action: ActionId.make(action) }
        })
      const keys = Effect.gen(function*() {
        const all = yield* Queue.clear(env.coreCalls)
        return [...all].filter((c) => c.method === "terminal.keys").map((c) => c.params.keys.join(" "))
      })
      return { ...env, command, press, keys }
    })

  it.effect("shows the mode with a button per mode, and switches one shift+tab at a time until the footer says so", () =>
    Effect.gen(function*() {
      const fake = claude(["bypass permissions", "auto mode", "manual", "accept edits"])
      const env = yield* begin(fake)
      const shown = yield* env.command()
      assert.strictEqual(shown.text, "Claude is in **bypass permissions** mode. Switch to:")
      assert.deepStrictEqual(shown.actions!.map((a: any) => a.label), ["✅ Bypass", "Accept edits", "Manual", "Plan", "Cancel"])
      assert.deepStrictEqual(shown.actions!.map((a: any) => a.id), ["mode:t1:bypassPermissions", "mode:t1:acceptEdits", "mode:t1:manual", "mode:t1:plan", "mode:t1:cancel"])

      yield* env.press("mode:t1:manual")
      const switching = yield* env.take
      assert.deepStrictEqual([switching.method, switching.params.text, switching.params.actions], ["message.edit", "⏳ Switching to manual…", []])
      yield* TestClock.adjust("5 seconds")
      const done = yield* env.take
      assert.deepStrictEqual([done.method, done.params.message, done.params.text], ["message.edit", "r1", "✅ Now in **manual** mode."])
      assert.deepStrictEqual(yield* env.keys, ["shift+tab", "shift+tab"]) // bypass → auto → manual: one key each
      assert.strictEqual(fake.now(), "manual")
    }))

  it.effect("a mode not in the tab's cycle: stops where it started and says so", () =>
    Effect.gen(function*() {
      const fake = claude(["bypass permissions", "auto mode", "manual", "accept edits"])
      const env = yield* begin(fake)
      yield* env.press("mode:t1:plan")
      yield* env.take
      yield* TestClock.adjust("10 seconds")
      const done = yield* env.take
      assert.include(done.params.text, "**plan** is not in this tab's shift+tab cycle (bypass permissions → auto → manual → accept edits → bypass permissions); left it in **bypass permissions**")
      assert.include(done.params.text, "`//plan`")
      assert.deepStrictEqual((yield* env.keys).length, 4)
      assert.strictEqual(fake.now(), "bypass permissions")
    }))

  it.effect("presses nothing when the footer can't be read", () =>
    Effect.gen(function*() {
      const dialog = yield* begin({ screen: () => "Do you trust this folder?\n❯ Yes\n  No\n" })
      assert.include((yield* dialog.command()).text, "Can't see Claude's mode")
      yield* dialog.press("mode:t1:manual")
      yield* dialog.take
      yield* TestClock.adjust("5 seconds")
      assert.include((yield* dialog.take).params.text, "no keys pressed")
      assert.deepStrictEqual(yield* dialog.keys, [])
    }))

  it.effect("answers a tab that is not Claude without buttons", () =>
    Effect.gen(function*() {
      const shell = yield* begin(claude(["manual"]), true)
      const answer = yield* shell.command()
      assert.include(answer.text, "Claude tabs")
      assert.isUndefined(answer.actions)
    }))

  it.effect("/mode <word> switches directly and posts how it went", () =>
    Effect.gen(function*() {
      const fake = claude(["bypass permissions", "auto mode", "manual", "accept edits"])
      const env = yield* begin(fake)
      assert.strictEqual((yield* env.command({ mode: "edits" })).text, "⏳ Switching from bypass permissions to accept edits…")
      yield* TestClock.adjust("10 seconds")
      const posted = yield* env.take
      assert.deepStrictEqual([posted.method, posted.params.text], ["message.post", "✅ Now in **accept edits** mode."])
      assert.strictEqual(fake.now(), "accept edits")
      assert.strictEqual((yield* env.command({ mode: "edits" })).text, "Already in **accept edits** mode.")
    }))
})

/** A task notice as Claude Code 2.1.353 submits it (captured from a real session). */
const notice = (id: string, status: string, summary: string) =>
  `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_01TpaqvBpBp6N8JM869PxjEN</tool-use-id>\n<output-file>/tmp/claude-1000/proj/s/tasks/${id}.output</output-file>\n<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>`

describe("prompts typed at the computer (UserPromptSubmit)", () => {
  const begin = (extra: Parameters<typeof setupWith>[0] = {}) =>
    Effect.gen(function*() {
      const env = yield* setupWith(extra)
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude", status: { state: "done" } })] })
      yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      yield* Effect.all([env.take, env.take, env.take])
      const prompt = (text: string) => Queue.offer(env.hooks, { terminal: "t1", event: "UserPromptSubmit", text })
      const say = (text: string) =>
        Queue.offer(env.chatEvents, {
          _tag: "message.received",
          adapter: "discord",
          params: { place: { kind: "thread", thread: ThreadId.make("thread-✳️ main") }, message: MessageId.make("m9"), text, attachments: [] }
        })
      return { ...env, prompt, say }
    })

  it.effect("a desk prompt is posted in the tab's thread, quoted and silent", () =>
    Effect.gen(function*() {
      const env = yield* begin()
      yield* env.prompt("fix the login\nthen run the tests")
      const posted = yield* env.take
      assert.deepStrictEqual([posted.method, posted.params.place, posted.params.text, posted.params.silent], [
        "message.post",
        { kind: "thread", thread: "thread-✳️ main" },
        "**🖥 you** ·\n> fix the login\n> then run the tests",
        true
      ])
    }))

  it.effect("what the bridge typed itself is not echoed back, once", () =>
    Effect.gen(function*() {
      const env = yield* begin()
      yield* env.say("run   the tests")
      yield* Queue.take(env.coreCalls) // terminal.send
      yield* env.take // 👀
      yield* env.prompt("run the tests") // whitespace folded
      yield* Effect.yieldNow
      assert.strictEqual(yield* Queue.size(env.calls), 0)
      // Once only: the same text typed again at the desk is the owner's.
      yield* env.prompt("run the tests")
      assert.strictEqual((yield* env.take).params.text, "**🖥 you** ·\n> run the tests")
    }))

  it.effect("mirror = off posts nothing", () =>
    Effect.gen(function*() {
      const env = yield* begin({ settings: { ack: "reaction", mirror: "off" } })
      yield* env.prompt("hello")
      yield* Effect.yieldNow
      assert.strictEqual(yield* Queue.size(env.calls), 0)
    }))

  it.effect("a background-task notice is one silent line, not a desk prompt", () =>
    Effect.gen(function*() {
      const env = yield* begin()
      yield* env.prompt(notice("btmz684rq", "completed", "Background command \"Sleep three seconds\" completed (exit code 0)"))
      const posted = yield* env.take
      assert.deepStrictEqual([posted.params.text, posted.params.silent], ["⚙️ background task done · Sleep three seconds (exit 0)", true])
    }))

  it.effect("notices mixed with the owner's text: the text mirrored, then a line per notice", () =>
    Effect.gen(function*() {
      const env = yield* begin()
      yield* env.prompt(`${notice("a1", "failed", "Background command \"Fail on purpose\" failed with exit code 1")}\n${notice("b2", "killed", "Background command \"npm run dev\" was stopped")}\nnow fix it`)
      assert.strictEqual(
        (yield* env.take).params.text,
        "**🖥 you** ·\n> now fix it\n\n⚠️ background task failed · Fail on purpose (exit 1)\n⚠️ background task failed · npm run dev (killed)"
      )
    }))

  it.effect("task_notices = off posts nothing for notices, still mirrors the owner's text", () =>
    Effect.gen(function*() {
      const env = yield* begin({ settings: { task_notices: "off" } })
      yield* env.prompt(notice("a1", "completed", "Background command \"x\" completed (exit code 0)"))
      yield* Effect.yieldNow
      assert.strictEqual(yield* Queue.size(env.calls), 0)
      yield* env.prompt(`${notice("a1", "completed", "Background command \"x\" completed (exit code 0)")}\nhello`)
      assert.strictEqual((yield* env.take).params.text, "**🖥 you** ·\n> hello")
    }))

  it.effect("mirror = off still shows notices", () =>
    Effect.gen(function*() {
      const env = yield* begin({ settings: { mirror: "off" } })
      yield* env.prompt(`${notice("a1", "completed", "Agent \"Review\" finished")}\nhello`)
      assert.strictEqual((yield* env.take).params.text, "⚙️ background task done · Review")
    }))

  it("TaskNotices.parse: real payloads, two in one prompt, malformed ones kept as text", () => {
    const two = TaskNotices.parse(`${notice("b6ns8dg32", "failed", "Background command \"Fail on purpose\" failed with exit code 1")}\n${
      notice("btmz684rq", "completed", "Background command \"Sleep three seconds\" completed (exit code 0)")
    }`)
    assert.deepStrictEqual(two, {
      notices: [{ status: "failed", label: "Fail on purpose", exit: 1 }, { status: "completed", label: "Sleep three seconds", exit: 0 }],
      rest: ""
    })
    // Escaped summary text, a multi-agent summary, no summary at all.
    assert.strictEqual(TaskNotices.parse(notice("x", "completed", "Background command \"a &amp;&amp; b &gt; c\" completed (exit code 0)")).notices[0]!.label, "a && b > c")
    const many = "2 background agents didn't finish before the previous session ended: \"A\" (a1), \"B\" (b2)."
    assert.strictEqual(TaskNotices.parse(notice("x", "stopped", many)).notices[0]!.label, many)
    assert.strictEqual(TaskNotices.parse("<task-notification>\n<task-id>b9</task-id>\n<status>completed</status>\n</task-notification>").notices[0]!.label, "b9")
    // Unclosed, or without a status: nothing taken, the prompt stays as it is.
    const unclosed = "<task-notification>\n<task-id>b9</task-id>\n<status>completed</status>"
    assert.deepStrictEqual(TaskNotices.parse(unclosed), { notices: [], rest: unclosed })
    const noStatus = "<task-notification><task-id>b9</task-id></task-notification>"
    assert.deepStrictEqual(TaskNotices.parse(noStatus), { notices: [], rest: noStatus })
    // A command as label goes as inline code; a non-zero exit from `completed` is a failure.
    assert.strictEqual(TaskNotices.line({ status: "completed", label: "a | b `c`", exit: 2 }), "⚠️ background task failed · `a | b 'c'` (exit 2)")
  })

  it.effect("a malformed notice is mirrored verbatim, in a code block", () =>
    Effect.gen(function*() {
      const env = yield* begin()
      yield* env.prompt("<task-notification>\n<task-id>b9</task-id>")
      assert.strictEqual((yield* env.take).params.text, "**🖥 you** ·\n```\n<task-notification>\n<task-id>b9</task-id>\n```")
    }))

  it("deskPrompt shows <tags>, backslashes and backticks verbatim in a code block", () => {
    assert.strictEqual(Bridge.deskPrompt("use <kbd> and \\n `code`"), "**🖥 you** ·\n```\nuse <kbd> and \\n `code`\n```")
    assert.strictEqual(Bridge.deskPrompt("a ```b``` c"), "**🖥 you** ·\n````\na ```b``` c\n````")
  })

  it("deskPrompt quotes every line and cuts at ~3500 characters", () => {
    assert.strictEqual(Bridge.deskPrompt("a\n\nb"), "**🖥 you** ·\n> a\n>\n> b")
    const long = Bridge.deskPrompt("x".repeat(5000))
    assert.strictEqual(long, `**🖥 you** ·\n> ${"x".repeat(3500)}…`)
  })
})

describe("voice notes", () => {
  /** Transcribes `ok-<text>.ogg` as `<text>`; anything else fails. `gate`, when given, holds every answer until it opens. */
  const fake = (gate?: Deferred.Deferred<void>): Transcriber => ({
    transcribe: (recording) =>
      (gate === undefined ? Effect.void : Deferred.await(gate)).pipe(
        Effect.andThen(
          recording.name.startsWith("ok-")
            ? Effect.succeed(recording.name.slice(3, -4))
            : Effect.fail(new Error("OpenAI answered 401"))
        )
      )
  })
  const voice = (name: string) => ({ name, url: "http://files/x", size: 10, contentType: "audio/ogg", kind: "voice" as const })
  const received = (attachments: ReadonlyArray<any>, text = "", thread = "thread-✳️ main", id = "v1"): ChatEvent => ({
    _tag: "message.received",
    adapter: "discord",
    params: { place: { kind: "thread", thread: ThreadId.make(thread) }, message: MessageId.make(id), text, attachments }
  })
  const begin = (transcriber: Transcriber) =>
    Effect.gen(function*() {
      const env = yield* setupWith({ transcriber })
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [terminal("t1", { template: "claude" })] })
      yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      yield* Effect.all([env.take, env.take, env.take])
      yield* Effect.yieldNow
      return env
    })

  it.effect("posts the transcript, types it with the prefix, and the desk mirror does not echo it", () =>
    Effect.gen(function*() {
      const env = yield* begin(fake())
      yield* Queue.offer(env.chatEvents, received([voice("ok-fix the *login* page.ogg")]))
      const posted = yield* env.take
      assert.deepStrictEqual([posted.method, posted.params.text, posted.params.replyTo, posted.params.silent], [
        "message.post",
        "🎙 fix the \\*login\\* page",
        "v1",
        true
      ])
      const sent = yield* Queue.take(env.coreCalls)
      assert.deepStrictEqual(sent, {
        method: "terminal.send",
        params: { terminal: "t1", text: `${voicePrefix}\nfix the *login* page` }
      })
      yield* env.take // 👀
      // No audio file is put beside the agent.
      assert.strictEqual(yield* Queue.size(env.coreCalls), 0)
      // Claude's UserPromptSubmit of that text is ours: nothing is mirrored.
      yield* Queue.offer(env.hooks, { terminal: "t1", event: "UserPromptSubmit", text: `${voicePrefix}\nfix the *login* page` })
      yield* Effect.yieldNow
      assert.strictEqual(yield* Queue.size(env.calls), 0)
    }))

  it.effect("a caption comes first, other attachments as before", () =>
    Effect.gen(function*() {
      const env = yield* begin(fake())
      yield* Queue.offer(env.chatEvents, received([voice("ok-and run the tests.ogg")], "see the log"))
      yield* env.take // 🎙
      const sent = yield* Queue.take(env.coreCalls)
      assert.strictEqual(sent.params.text, `see the log\n${voicePrefix}\nand run the tests`)
    }))

  it.effect("a failure says why and types nothing", () =>
    Effect.gen(function*() {
      const env = yield* begin(fake())
      yield* Queue.offer(env.chatEvents, received([voice("broken.ogg")], "with a caption"))
      const posted = yield* env.take
      assert.deepStrictEqual([posted.params.text, posted.params.replyTo], ["⚠️ Couldn't transcribe: OpenAI answered 401", "v1"])
      yield* Effect.yieldNow
      assert.strictEqual(yield* Queue.size(env.coreCalls), 0)
      assert.strictEqual(yield* Queue.size(env.calls), 0)
    }))

  it.effect("a voice note in a thread that is not ours is not transcribed", () =>
    Effect.gen(function*() {
      let asked = 0
      const env = yield* begin({ transcribe: () => Effect.sync(() => asked++).pipe(Effect.as("x")) })
      yield* Queue.offer(env.chatEvents, received([voice("ok-x.ogg")], "", "someone-elses"))
      yield* Effect.yieldNow
      assert.strictEqual(asked, 0)
      assert.strictEqual(yield* Queue.size(env.calls), 0)
    }))

  it.effect("the first message of a new thread: its tab waits for the transcript, which becomes the task", () =>
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      const env = yield* begin(fake(gate))
      yield* Queue.offer(env.chatEvents, {
        _tag: "thread.created",
        adapter: "discord",
        params: { room: RoomId.make("room-api"), thread: ThreadId.make("th-new"), name: "✳️fix" }
      })
      yield* Queue.offer(env.chatEvents, received([voice("ok-fix the login form.ogg")], "", "th-new", "u1"))
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow // both handled, the start's timer set
      yield* TestClock.adjust("5 seconds")
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow
      assert.strictEqual(yield* Queue.size(env.appCalls), 0) // held for the transcript
      yield* Deferred.succeed(gate, undefined)
      assert.strictEqual((yield* env.take).params.text, "🎙 fix the login form")
      yield* env.take // 👀 (ack = reaction)
      assert.deepStrictEqual((yield* Queue.take(env.appCalls)).params, {
        space: "sp1",
        name: "fix",
        folder: "/p/api",
        argv: ["claude"],
        task: `${voicePrefix}\nfix the login form`
      })
    }))

  it.effect("space.create with voice notes: transcribed into the task, the transcript posted in the new thread", () =>
    Effect.gen(function*() {
      const env = yield* begin(fake())
      const reply = yield* Deferred.make<any, any>()
      yield* Queue.offer(env.chatEvents, {
        _tag: "space.create",
        adapter: "discord",
        params: {
          name: "voice",
          folder: "/tmp",
          agent: "claude",
          task: "typed first",
          voice: [{ message: MessageId.make("u7"), attachment: voice("ok-then this.ogg") }, { message: MessageId.make("u8"), attachment: voice("bad.ogg") }]
        },
        reply
      } as any)
      assert.strictEqual((yield* Queue.take(env.appCalls)).params.task, `typed first\n\n${voicePrefix}\nthen this`)
      const made = yield* Deferred.await(reply)
      yield* Effect.all([env.take, env.take]) // room, thread
      const posts = [yield* env.take, yield* env.take].map((p) => [p.params.place.thread, p.params.replyTo, p.params.text])
      assert.deepStrictEqual(posts, [
        [made.thread, "u7", "🎙 then this"],
        [made.thread, "u8", "⚠️ Couldn't transcribe: OpenAI answered 401"]
      ])
    }))

  it.effect("the OpenAI transcriber: no key, an error that names the key, the text", () =>
    Effect.gen(function*() {
      const recording = { name: "voice-1", url: "", contentType: "audio/ogg" }
      const none = yield* openai({ apiKey: undefined }).transcribe(recording).pipe(Effect.flip)
      assert.include(none.message, "no OPENAI_API_KEY")
      const big = yield* openai({ apiKey: "sk-test" }).transcribe({ ...recording, size: 30 * 1024 * 1024 }).pipe(Effect.flip)
      assert.strictEqual(big.message, "the recording is over 25 MB")

      const seen: Array<string> = []
      const server = createServer((req, res) => {
        const chunks: Array<Buffer> = []
        req.on("data", (c) => chunks.push(c))
        req.on("end", () => {
          if (req.url === "/file") return res.end("OggS")
          seen.push(Buffer.concat(chunks).toString("latin1"))
          const bad = req.headers.authorization === "Bearer sk-wrong-key-123456"
          res.writeHead(bad ? 401 : 200, { "content-type": "application/json" })
          res.end(JSON.stringify(bad ? { error: { message: "Incorrect API key provided: sk-wrong-key-123456." } } : { text: " привет, run the tests " }))
        })
      })
      yield* Effect.promise(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)))
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
      const local = { ...recording, url: `${base}/file` }
      const text = yield* openai({ apiKey: "sk-good", endpoint: `${base}/t` }).transcribe(local)
      assert.strictEqual(text, "привет, run the tests")
      assert.include(seen[0]!, "filename=\"voice-1.ogg\"")
      assert.include(seen[0]!, "gpt-4o-transcribe")
      assert.notInclude(seen[0]!, "name=\"language\"")
      const refused = yield* openai({ apiKey: "sk-wrong-key-123456", endpoint: `${base}/t` }).transcribe(local).pipe(Effect.flip)
      assert.strictEqual(refused.message, "OpenAI answered 401: Incorrect API key provided: <key>.")
      server.close()
    }))
})

describe("Codex tabs", () => {
  const codex = (address: string, state: "idle" | "working" | "done" | "blocked", extra: Partial<Terminal> = {}) =>
    terminal(address, { cwd: `/p/${address}`, template: "codex", status: { state, app: "codex" }, ...extra })
  const status = (seq: number, address: string, state: "idle" | "working" | "done" | "blocked" | "error", kind?: "permission" | "question"): CoreEvent => ({
    _tag: "status",
    seq,
    address,
    status: { state, app: "codex", ...(kind === undefined ? {} : { kind }) }
  })
  /** Two Codex tabs in one space, t1 and t2, each with its screen. */
  const begin = (titles: readonly [string, string] = ["One | t1", "Two | t2"], extra: Parameters<typeof setupWith>[0] = {}) =>
    Effect.gen(function*() {
      const screens: Record<string, string> = { t1: "", t2: "" }
      const env = yield* setupWith({
        screen: (address) => screens[address] ?? "",
        agents: { ...agents, codex: { template: "codex", emoji: "🌀" } },
        ...extra
      })
      const tab = (n: number) => ({ id: `tb${n}`, name: "", root: { type: "block", id: `p${n}`, content: { terminal: `t${n}` } } })
      env.docs.set("herdr-app", { value: { spaces: [{ id: "sp1", name: "api", folder: "/p", tabs: [tab(1), tab(2)] }] }, version: 1 })
      yield* Queue.offer(env.coreEvents, { _tag: "snapshot", seq: 1, terminals: [codex("t1", "idle", { title: titles[0] }), codex("t2", "idle", { title: titles[1] })] })
      yield* Queue.offer(env.chatEvents, { _tag: "adapter.connected", adapter: "discord", info: { name: "d", version: "0" }, capabilities })
      const [, one, two] = yield* Effect.all([env.take, env.take, env.take])
      const settle = Effect.gen(function*() {
        for (let i = 0; i < 40; i++) yield* Effect.yieldNow
      })
      const posts = Effect.gen(function*() {
        yield* settle
        return (yield* Queue.clear(env.calls)).filter((c) => c.method === "message.post").map((c) => [c.params.place.thread, c.params.text])
      })
      const hook = (session: string, event: "UserPromptSubmit" | "Stop" | "PreToolUse", text: string) =>
        Queue.offer(env.hooks, { session, cwd: "/p", event, text })
      return { ...env, screens, names: [one!.params.name, two!.params.name], settle, posts, hook }
    })

  it.effect("two at once: each reply goes to the tab whose screen showed its prompt", () =>
    Effect.gen(function*() {
      const env = yield* begin()
      assert.deepStrictEqual(env.names, ["🌀 One", "🌀 Two"])
      yield* Queue.offer(env.coreEvents, status(2, "t1", "working"))
      yield* Queue.offer(env.coreEvents, status(3, "t2", "working"))
      yield* env.settle
      env.screens.t1 = "› Say the first thing please\n"
      env.screens.t2 = "› Say the second thing please\n"
      yield* env.hook("s2", "UserPromptSubmit", "Say the second thing please")
      yield* env.hook("s1", "UserPromptSubmit", "Say the first thing please")
      assert.deepStrictEqual(yield* env.posts, [
        ["thread-🌀 Two", "**🖥 you** ·\n> Say the second thing please"],
        ["thread-🌀 One", "**🖥 you** ·\n> Say the first thing please"]
      ])
      yield* env.hook("s1", "Stop", "first")
      yield* env.hook("s2", "Stop", "second")
      yield* Queue.offer(env.coreEvents, status(4, "t1", "done"))
      yield* Queue.offer(env.coreEvents, status(5, "t2", "done"))
      yield* env.settle
      yield* TestClock.adjust("6 seconds")
      // The replies, and no "✅ Done" after them.
      assert.deepStrictEqual(yield* env.posts, [["thread-🌀 One", "first"], ["thread-🌀 Two", "second"]])
    }))

  it.effect("a session it can't place is posted nowhere, not in a wrong tab", () =>
    Effect.gen(function*() {
      const env = yield* begin()
      yield* Queue.offer(env.coreEvents, status(2, "t1", "working"))
      yield* Queue.offer(env.coreEvents, status(3, "t2", "working"))
      yield* env.settle
      // Both screens show it, in folders that don't tell either.
      env.screens.t1 = env.screens.t2 = "› the very same prompt here\n"
      yield* env.hook("s1", "UserPromptSubmit", "the very same prompt here")
      yield* env.hook("s1", "Stop", "ok")
      yield* env.settle
      yield* TestClock.adjust("10 seconds")
      yield* TestClock.adjust("10 seconds")
      assert.deepStrictEqual(yield* env.posts, [])
    }))

  it.effect("after a bridge restart mid-turn, the reply is placed by the screen that shows it", () =>
    Effect.gen(function*() {
      const env = yield* begin()
      env.screens.t2 = "• All eleven tests pass now.\n"
      yield* env.hook("s9", "Stop", "All **eleven** tests pass now.")
      assert.deepStrictEqual(yield* env.posts, [["thread-🌀 Two", "All **eleven** tests pass now."]])
    }))

  it.effect("an approval shows the command and types the key the screen names", () =>
    Effect.gen(function*() {
      const env = yield* begin()
      env.screens.t1 = [
        "  Would you like to make the following edits?", "", "› 1. Yes, proceed (y)", "  2. Yes, and don't ask again for these files (a)",
        "  3. No, and tell Codex what to do differently (esc)", "", "  Press enter to confirm or esc to cancel"
      ].join("\n")
      yield* Queue.offer(env.coreEvents, status(2, "t1", "blocked", "permission"))
      yield* env.settle
      yield* TestClock.adjust("1 second")
      const post = yield* env.take
      assert.strictEqual(post.params.text, "🔐 Permission: Would you like to make the following edits?")
      assert.strictEqual(post.params.actions.length, 3)
      yield* Queue.offer(env.chatEvents, {
        _tag: "action.pressed",
        adapter: "discord",
        params: { place: post.params.place, message: MessageId.make("m1"), action: post.params.actions[1].id }
      } as ChatEvent)
      assert.deepStrictEqual((yield* Queue.take(env.coreCalls)).params, { terminal: "t1", keys: ["a"] })
    }))

  it.effect("an approval it can't read gets no buttons", () =>
    Effect.gen(function*() {
      const env = yield* begin()
      env.screens.t1 = "  Some new kind of question\n› 1. Yes\n  2. No\n"
      yield* Queue.offer(env.coreEvents, status(2, "t1", "blocked", "permission"))
      yield* env.settle
      yield* TestClock.adjust("1 second")
      const post = yield* env.take
      assert.isTrue(post.params.actions === undefined || post.params.actions.length === 0)
    }))

  it.effect("the topic keeps its name through /new, and takes the settled one, not the raw prompt", () =>
    Effect.gen(function*() {
      const env = yield* begin(["Audit tend config | t1", "Two | t2"])
      const title = (seq: number, text: string) => Queue.offer(env.coreEvents, { _tag: "title", seq, address: "t1", title: text })
      const renames = Effect.gen(function*() {
        yield* env.settle
        return (yield* Queue.clear(env.calls)).filter((c) => c.method === "thread.ensure").map((c) => c.params.name)
      })
      assert.strictEqual(env.names[0], "🌀 Audit tend config")
      yield* title(2, "t1") // /new
      yield* env.settle
      yield* TestClock.adjust("20 minutes")
      assert.isTrue((yield* renames).every((name) => name === "🌀 Audit tend config" || name === "🌀 Two"))
      yield* title(3, "⠙ i want you to audit the... | t1")
      yield* env.settle
      yield* TestClock.adjust("3 seconds")
      assert.deepStrictEqual(yield* renames, [])
      yield* title(4, "⠙ Audit the skills | t1")
      yield* env.settle
      yield* TestClock.adjust("11 seconds")
      // Ensured again under its old name meanwhile (that renames nothing), never under the raw prompt.
      const names = [...new Set((yield* renames).filter((name) => name !== "🌀 Two"))]
      assert.deepStrictEqual(names, ["🌀 Audit tend config", "🌀 Audit the skills"])
    }))

  it.effect("a startup dialog is told once, and a message is not typed into it", () =>
    Effect.gen(function*() {
      const env = yield* begin()
      const records = { "startup/hooks": { state: "blocked", kind: "permission", app: "codex" } } as const
      for (const seq of [2, 3]) yield* Queue.offer(env.coreEvents, { _tag: "status", seq, address: "t1", status: null, records })
      const told = yield* env.posts
      assert.strictEqual(told.length, 1)
      assert.include(told[0]![1], "review its hooks")
      yield* Queue.offer(env.chatEvents, {
        _tag: "message.received",
        adapter: "discord",
        params: { place: { kind: "thread", thread: ThreadId.make("thread-🌀 One") }, message: MessageId.make("m9"), text: "go", attachments: [] }
      })
      assert.include((yield* env.posts)[0]![1], "Your message was not sent")
      assert.strictEqual(yield* Queue.size(env.coreCalls), 0)
    }))

  it.effect("/mode presses nothing in a Codex tab and names Codex's own command", () =>
    Effect.gen(function*() {
      const env = yield* begin()
      const reply = yield* Deferred.make<{ text: string }, any>()
      yield* Queue.offer(env.chatEvents, {
        _tag: "command.invoked",
        adapter: "discord",
        params: { place: { kind: "thread", thread: ThreadId.make("thread-🌀 One") }, command: "mode", args: { mode: "plan" } },
        reply
      })
      assert.include((yield* Deferred.await(reply)).text, "//permissions")
      assert.strictEqual(yield* Queue.size(env.coreCalls), 0)
    }))

  it.effect("a turn that fails says so", () =>
    Effect.gen(function*() {
      const env = yield* begin()
      yield* Queue.offer(env.coreEvents, status(2, "t1", "working"))
      yield* Queue.offer(env.coreEvents, status(3, "t1", "error"))
      yield* env.settle
      yield* TestClock.adjust("6 seconds")
      assert.deepStrictEqual(yield* env.posts, [["thread-🌀 One", "❌ The turn failed; `/screen` shows why."]])
    }))

  it.effect("a message after a plan closes its question first", () =>
    Effect.gen(function*() {
      const env = yield* begin()
      env.screens.t1 = "  Implement this plan?\n› 1. Yes, implement this plan\n  2. No, stay in Plan mode\n  Press enter to confirm or esc to go back"
      yield* Queue.offer(env.chatEvents, {
        _tag: "message.received",
        adapter: "discord",
        params: { place: { kind: "thread", thread: ThreadId.make("thread-🌀 One") }, message: MessageId.make("m9"), text: "make it blue", attachments: [] }
      })
      assert.deepStrictEqual((yield* Queue.take(env.coreCalls)).params, { terminal: "t1", keys: ["esc"] })
      yield* env.settle
      yield* TestClock.adjust("2 seconds")
      assert.deepStrictEqual((yield* Queue.take(env.coreCalls)).params, { terminal: "t1", text: "make it blue" })
    }))
})
