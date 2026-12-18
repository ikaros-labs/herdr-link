import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import * as Modes from "../src/bridge/Modes.ts"

// Footers as Claude Code 2.1.352 draws them (read live with `hc read`).
const screen = (footer: string) =>
  ["● earlier output mentions plan mode on in prose", "", "────────", "❯ Try \"how do I log an error?\"", "────────", footer, ""].join("\n")

describe("Claude's mode from its footer", () => {
  it("reads every mode the footer shows", () => {
    assert.strictEqual(Modes.parse(screen("  ⏵⏵ bypass permissions on (shift+tab to cycle)")), "bypassPermissions")
    assert.strictEqual(Modes.parse(screen("  ⏵⏵ bypass permissions on (shift+tab to cycle) · /plan to plan first")), "bypassPermissions")
    assert.strictEqual(Modes.parse(screen("  ⏵⏵ auto mode on (shift+tab to cycle)")), "auto")
    assert.strictEqual(Modes.parse(screen("  ⏸ manual mode on · ? for shortcuts")), "manual")
    assert.strictEqual(Modes.parse(screen("  ⏵⏵ accept edits on (shift+tab to cycle)")), "acceptEdits")
    assert.strictEqual(Modes.parse(screen("  ⏸ plan mode on (shift+tab to cycle) · ← for agents")), "plan")
  })

  it("finds nothing on a dialog, a shell, or in the agent's prose", () => {
    assert.isUndefined(Modes.parse(" ❯ No, exit\n   Yes, I trust this folder\n\n enter to confirm · esc to cancel\n"))
    assert.isUndefined(Modes.parse("$ ls\nplan mode on\n$ "))
    assert.isUndefined(Modes.parse(""))
  })
})

describe("cycling to a mode", () => {
  const fake = (cycle: ReadonlyArray<string>, options: { stuck?: boolean } = {}) => {
    let index = 0
    const presses: Array<string> = []
    return {
      presses,
      read: Effect.sync(() => screen(cycle[index]!)),
      press: Effect.sync(() => {
        presses.push("shift+tab")
        if (options.stuck !== true) index = (index + 1) % cycle.length
      })
    }
  }
  const run = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.gen(function*() {
      const fiber = yield* Effect.forkChild(effect)
      yield* TestClock.adjust("60 seconds")
      return yield* Fiber.join(fiber)
    })
  const bypassStart = ["  ⏵⏵ bypass permissions on (shift+tab to cycle)", "  ⏵⏵ auto mode on (shift+tab to cycle)", "  ⏸ manual mode on", "  ⏵⏵ accept edits on (shift+tab to cycle)"]

  it.effect("one key at a time until the footer shows it", () =>
    Effect.gen(function*() {
      const claude = fake(bypassStart)
      const outcome = yield* run(Modes.cycleTo({ target: "acceptEdits", read: claude.read, press: claude.press }))
      assert.deepStrictEqual(outcome, { _tag: "switched", mode: "acceptEdits", seen: ["bypassPermissions", "auto", "manual", "acceptEdits"] })
      assert.strictEqual(claude.presses.length, 3)
    }))

  it.effect("a mode not in the cycle: back at the start after one round, and says so", () =>
    Effect.gen(function*() {
      const claude = fake(bypassStart)
      const outcome = yield* run(Modes.cycleTo({ target: "plan", read: claude.read, press: claude.press }))
      assert.strictEqual(outcome._tag, "notInCycle")
      assert.strictEqual(claude.presses.length, 4)
      assert.include(Modes.describe(outcome, "plan"), "left it in **bypass permissions**")
    }))

  it.effect("stops when a key changes nothing, and presses nothing without a footer", () =>
    Effect.gen(function*() {
      const stuck = fake(bypassStart, { stuck: true })
      const outcome = yield* run(Modes.cycleTo({ target: "manual", read: stuck.read, press: stuck.press }))
      assert.deepStrictEqual([outcome._tag, stuck.presses.length], ["stuck", 1])
      const dialog = { read: Effect.succeed("❯ Yes\n  No"), presses: 0 }
      const none = yield* run(Modes.cycleTo({ target: "manual", read: dialog.read, press: Effect.sync(() => dialog.presses++) }))
      assert.deepStrictEqual([none._tag, dialog.presses], ["unreadable", 0])
    }))
})
