import { assert, describe, it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import * as CoreLayout from "../src/core/CoreLayout.ts"
import { CoreError, type HerdrCore } from "../src/core/HerdrCore.ts"
import * as Spaces from "../src/core/Spaces.ts"

/** A fake core: one document, terminals that are idle at once; the first `conflicts` writes fail. */
const fakeCore = (options: { conflicts?: number; screen?: string; slowRedraw?: number } = {}) => {
  // A trust dialog (Claude's, cursor first on "No, exit"): down moves the cursor, enter answers
  // what it is on; the screen shows a key only `slowRedraw` reads later.
  const dialog = (yes: boolean) => (options.screen ?? "").replace(/❯ No, exit\n   Yes,/, yes ? "  No, exit\n ❯ Yes," : "❯ No, exit\n   Yes,")
  let onYes = false
  let shown = false
  let lag = 0
  let value: unknown = { spaces: [{ id: "sp-keep", name: "keep", folder: "/k", tabs: [] }] }
  let version = 1
  let conflicts = options.conflicts ?? 0
  let next = 1
  const calls: Array<{ method: string; params: any }> = []
  const live = new Map<string, { status: string }>()
  const call = (method: string, params: any): Effect.Effect<any, CoreError> =>
    Effect.suspend(() => {
      calls.push({ method, params })
      switch (method) {
        case "doc.get":
          return Effect.succeed({ value: structuredClone(value), version })
        case "doc.set":
          if (conflicts > 0 || params.version !== version) {
            conflicts--
            version++ // someone else wrote
            return Effect.fail(new CoreError({ method, kind: "conflict", message: "version moved" }))
          }
          value = params.value
          return Effect.succeed({ version: ++version })
        case "terminal.run": {
          const address = `t${next++}`
          live.set(address, { status: options.screen === undefined ? "idle" : "blocked" })
          return Effect.succeed({ address, labels: params.labels, argv: params.argv, cwd: params.cwd, state: "live", created_ms: 0 })
        }
        case "terminal.get": {
          const t = live.get(params.terminal)
          return t === undefined
            ? Effect.fail(new CoreError({ method, kind: "not_found", message: "gone" }))
            : Effect.succeed({ address: params.terminal, labels: {}, argv: [], cwd: "/", state: "live", created_ms: 0, status: { state: t.status } })
        }
        case "terminal.read":
          if (lag > 0) lag--
          else shown = onYes
          return Effect.succeed({ text: options.screen?.includes("❯ No, exit") ? dialog(shown) : (options.screen ?? ""), complete: true, how: "exact" })
        case "terminal.keys": {
          const t = live.get(params.terminal)!
          for (const key of params.keys) {
            if (key === "down") onYes = !onYes
            if (key === "enter") t.status = onYes || !options.screen?.includes("❯ No, exit") ? "idle" : "finished"
          }
          lag = options.slowRedraw ?? 0
          return Effect.succeed({ turn: 0, status: "idle" })
        }
        case "terminal.label":
          return Effect.succeed({})
        case "terminal.kill":
          return Effect.succeed({})
        case "terminal.rm":
          live.delete(params.terminal)
          return Effect.succeed({})
        case "terminal.send":
          return Effect.succeed({ turn: 1, status: "working", started: true })
        default:
          return Effect.die(`unexpected ${method}`)
      }
    })
  const core = { call, events: Stream.empty } as unknown as HerdrCore["Service"]
  return { core, calls, doc: () => value }
}

const options = { home: "/home/me", resolve: (name: string) => `/bin/${name}`, pollEvery: "1 millis", readyWithin: "200 millis" } as const

describe("CoreLayout", () => {
  it.effect("makes a space with a labelled agent tab, then closes it, keeping the other spaces", () =>
    Effect.gen(function*() {
      const fake = fakeCore()
      const app = yield* CoreLayout.make(fake.core, options)
      const created = yield* app.newSpace({ name: "zz", folder: "/home/me/zz", tab: "claude", argv: ["claude", "-x"], task: "hi" })
      const run = fake.calls.find((c) => c.method === "terminal.run")!.params
      assert.deepStrictEqual(run.argv, ["/bin/claude", "-x"])
      assert.isTrue(run.no_parent)
      // Labelled only once its tab is in the layout (a running herdr-app adopts a labelled stray terminal).
      assert.isUndefined(run.labels)
      const methods = fake.calls.map((c) => c.method)
      assert.isTrue(methods.indexOf("terminal.label") > methods.lastIndexOf("doc.set"))
      assert.deepStrictEqual(fake.calls.find((c) => c.method === "terminal.label")!.params.labels, {
        "herdr.space": created.space,
        "herdr.tab": created.tab
      })
      const spaces = yield* Spaces.decode(fake.doc())
      assert.deepStrictEqual(spaces.map((s) => s.name), ["keep", "zz"])
      assert.deepStrictEqual(spaces[1]!.tabs, [{ id: created.tab!, name: "claude", named: true, terminals: [created.terminal!] }])

      const second = yield* app.newTab({ space: created.space, name: "", folder: "/home/me/zz", argv: ["claude"] })
      assert.deepStrictEqual((yield* Spaces.decode(fake.doc()))[1]!.tabs.map((t) => t.name), ["claude", "2"])
      yield* app.closeTab(second.tab!)
      assert.strictEqual((yield* Spaces.decode(fake.doc()))[1]!.tabs.length, 1)
      assert.isTrue(fake.calls.some((c) => c.method === "terminal.kill" && c.params.terminal === second.terminal))

      yield* app.closeSpace(created.space)
      assert.deepStrictEqual((yield* Spaces.decode(fake.doc())).map((s) => s.name), ["keep"])
      const error = yield* app.closeSpace(created.space).pipe(Effect.flip)
      assert.match(error.message, /no space/)
    }).pipe(Effect.scoped))

  it.effect("writes again after a version conflict, and gives up after a few", () =>
    Effect.gen(function*() {
      const fake = fakeCore({ conflicts: 2 })
      const app = yield* CoreLayout.make(fake.core, options)
      yield* app.newSpace({ name: "zz", folder: "/tmp/zz" })
      assert.strictEqual(fake.calls.filter((c) => c.method === "doc.set").length, 3)
      assert.strictEqual((yield* Spaces.decode(fake.doc())).length, 2)

      const stuck = fakeCore({ conflicts: 99 })
      const app2 = yield* CoreLayout.make(stuck.core, options)
      const error = yield* app2.newSpace({ name: "zz", folder: "/tmp/zz", argv: ["claude"] }).pipe(Effect.flip)
      assert.match(error.message, /version moved/)
      // The terminal started for it does not outlive the failure.
      assert.isTrue(stuck.calls.some((c) => c.method === "terminal.kill"))
    }).pipe(Effect.scoped))

  it.live("answers the trust question only under the home folder", () =>
    Effect.gen(function*() {
      const screen = " Quick safety check: Is this a project you trust?\n Yes, I trust this folder?\n ❯ No, exit\n   Yes, I trust this folder\n"
      const fake = fakeCore({ screen: screen.replace("Yes, I trust this folder?\n", "") })
      const app = yield* CoreLayout.make(fake.core, options)
      yield* app.newSpace({ name: "zz", folder: "/home/me/zz", argv: ["claude"] })
      // One key a look: down, then enter once the cursor is seen on Yes.
      assert.deepStrictEqual(fake.calls.filter((c) => c.method === "terminal.keys").map((c) => c.params.keys), [["down"], ["enter"]])

      // The screen lags behind the keys: still one down and one enter, never a second down
      // (back on "No, exit") nor an enter before Yes is seen.
      const slow = fakeCore({ screen: screen.replace("Yes, I trust this folder?\n", ""), slowRedraw: 3 })
      const app3 = yield* CoreLayout.make(slow.core, options)
      const made = yield* app3.newSpace({ name: "zz", folder: "/home/me/zz", argv: ["claude"] })
      assert.deepStrictEqual(slow.calls.filter((c) => c.method === "terminal.keys").map((c) => c.params.keys), [["down"], ["enter"]])
      const after = yield* slow.core.call("terminal.get", { terminal: made.terminal! })
      assert.strictEqual(after.status?.state, "idle")

      const outside = fakeCore({ screen })
      const app2 = yield* CoreLayout.make(outside.core, options)
      yield* app2.newSpace({ name: "zz", folder: "/home/me", argv: ["claude"] })
      assert.isFalse(outside.calls.some((c) => c.method === "terminal.keys"))
    }).pipe(Effect.scoped))

  it("knows a trust screen and where trust is given", () => {
    assert.deepStrictEqual(CoreLayout.trustKeys("Do you trust the files in this folder?\n❯ 1. Yes, proceed\n  2. No"), ["enter"])
    assert.isUndefined(CoreLayout.trustKeys("❯ Try something"))
    assert.deepStrictEqual(CoreLayout.trustKeys("Do you trust this folder?\n ❯ No, exit\n   Yes, I trust this folder"), ["down"])
    // Still drawing (no cursor): nothing pressed rather than a guess.
    assert.isUndefined(CoreLayout.trustKeys("Do you trust the files in this folder?\n  1. Yes, proceed\n  2. No"))
    assert.isTrue(CoreLayout.asksClaudeTrust({ app: "claude-code", state: "blocked", kind: "permission", msg: "trust this folder" }))
    assert.isFalse(CoreLayout.asksClaudeTrust({ app: "claude-code", state: "blocked", kind: "permission", msg: "approve Bash: trust this folder" }))
    assert.isTrue(CoreLayout.trustable("/home/me/x", "/home/me"))
    assert.isFalse(CoreLayout.trustable("/home/me", "/home/me"))
    assert.isFalse(CoreLayout.trustable("/home/meow", "/home/me"))
    assert.isFalse(CoreLayout.trustable("/tmp", "/home/me"))
  })

  it.live("answers Codex's folder question with enter when the cursor is on Trust", () =>
    Effect.gen(function*() {
      const screen = "  Trust this folder?\n\n› 1. Trust and continue\n  2. Quit\n\n  Press enter to continue"
      const fake = fakeCore({ screen })
      const app = yield* CoreLayout.make(fake.core, options)
      yield* app.newSpace({ name: "zz", folder: "/home/me/zz", tab: "codex", argv: ["codex"] })
      assert.deepStrictEqual(fake.calls.filter((c) => c.method === "terminal.keys").map((c) => c.params.keys), [["enter"]])
      // Not outside home, and never the hooks question.
      for (const [folder, shown] of [["/srv/x", screen], ["/home/me/zz", "  Hooks need review\n› 1. Review hooks\n  2. Trust all and continue"]] as const) {
        const other = fakeCore({ screen: shown })
        const layout = yield* CoreLayout.make(other.core, options)
        yield* layout.newSpace({ name: "zz", folder, tab: "codex", argv: ["codex"] })
        assert.isFalse(other.calls.some((c) => c.method === "terminal.keys"))
      }
    }).pipe(Effect.scoped))
})
