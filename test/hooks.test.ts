import { assert, describe, it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import { spawn } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Hooks from "../src/bridge/Hooks.ts"

const script = fileURLToPath(new URL("../hooks/herdr-link-hook.mjs", import.meta.url))

/** Runs the hook like an agent would; async, because the listening server shares this process. */
const runHook = (socket: string, payload: object, terminal: string | null = "t5", args: Array<string> = []) =>
  Effect.promise(() =>
    new Promise<string>((resolve) => {
      const child = spawn(process.execPath, [script, ...args], {
        env: { PATH: process.env.PATH, HERDR_LINK_SOCKET: socket, ...(terminal ? { HC_TERMINAL_ID: terminal } : {}) }
      })
      let output = ""
      child.stdout.on("data", (chunk) => (output += chunk))
      child.on("close", () => resolve(output))
      child.stdin.end(JSON.stringify(payload))
    })
  )

describe("agent hook", () => {
  it.live("forwards Stop replies (Grok field, Claude transcript) and skips the rest", () =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpdir(), "hb-hook-"))
      const socket = join(dir, "hooks.sock")
      const messages = yield* Hooks.listen(socket)

      const transcript = join(dir, "t.jsonl")
      writeFileSync(transcript, [
        { type: "user", message: { content: "old question" } },
        { type: "assistant", message: { content: [{ type: "text", text: "old answer" }] } },
        { type: "user", message: { content: "fix the build" } },
        { type: "assistant", message: { content: [{ type: "text", text: "Looking." }, { type: "tool_use" }] } },
        { type: "user", message: { content: [{ type: "tool_result" }] } },
        { type: "assistant", message: { content: [{ type: "text", text: "Fixed: missing import." }] } }
      ].map((line) => JSON.stringify(line)).join("\n"))

      const fresh = join(dir, "fresh.jsonl")
      writeFileSync(fresh, [
        { type: "assistant", message: { content: [{ type: "text", text: "old answer" }] } },
        { type: "user", message: { content: "fix the build" } },
        { type: "assistant", message: { content: [{ type: "tool_use" }] } }
      ].map((line) => JSON.stringify(line)).join("\n"))

      // Not forwarded: outside herdr, a subagent, a session-end Stop, other events,
      // a tool call without a note in this turn yet.
      yield* runHook(socket, { hook_event_name: "Stop", last_assistant_message: "x" }, null)
      yield* runHook(socket, { hook_event_name: "Stop", last_assistant_message: "x", agent_id: "a1" })
      yield* runHook(socket, { hookEventName: "Stop", lastAssistantMessage: "x", reason: "shutdown" })
      yield* runHook(socket, { hook_event_name: "SessionStart" })
      yield* runHook(socket, { hook_event_name: "PreToolUse" })
      yield* runHook(socket, { hook_event_name: "PreToolUse", transcript_path: fresh })
      yield* runHook(socket, { hook_event_name: "UserPromptSubmit", prompt: "typed outside herdr" }, null)
      yield* runHook(socket, { hook_event_name: "UserPromptSubmit" })
      // Forwarded:
      const output = yield* runHook(socket, { hookEventName: "Stop", lastAssistantMessage: "grok says hi", reason: "end_turn" })
      assert.strictEqual(output, "") // prints nothing: never blocks the stop
      yield* runHook(socket, { hook_event_name: "Stop", transcript_path: transcript })
      // Before a tool call: the agent's latest note.
      yield* runHook(socket, { hook_event_name: "PreToolUse", transcript_path: transcript })
      // A question form: its questions, cleaned up.
      yield* runHook(socket, {
        hook_event_name: "PreToolUse",
        tool_name: "AskUserQuestion",
        tool_input: {
          questions: [
            { question: "Pick one", header: "One", options: [{ label: "A", description: "first" }, { label: "" }, "junk"] },
            { question: "Layout?", options: [{ label: "Two columns", preview: "┌─┬─┐" }, { label: "Grid" }] }
          ]
        }
      })

      // A prompt submitted in the tab, printing nothing (its output would reach the model).
      assert.strictEqual(yield* runHook(socket, { hook_event_name: "UserPromptSubmit", prompt: "fix the login\nplease" }), "")

      const got = yield* messages.pipe(Stream.take(5), Stream.runCollect)
      assert.deepStrictEqual([...got], [
        { terminal: "t5", event: "Stop", text: "grok says hi" },
        { terminal: "t5", event: "Stop", text: "Looking.\n\nFixed: missing import." },
        { terminal: "t5", event: "PreToolUse", text: "Fixed: missing import." },
        {
          terminal: "t5",
          event: "PreToolUse",
          questions: [
            { question: "Pick one", header: "One", multiSelect: false, options: [{ label: "A", description: "first" }] },
            { question: "Layout?", multiSelect: false, preview: true, options: [{ label: "Two columns" }, { label: "Grid" }] }
          ]
        },
        { terminal: "t5", event: "UserPromptSubmit", text: "fix the login\nplease" }
      ])
    }).pipe(Effect.scoped))

  it.live("refuses to start a second bridge on the same socket", () =>
    Effect.gen(function*() {
      const socket = join(mkdtempSync(join(tmpdir(), "hb-hook-")), "hooks.sock")
      yield* Hooks.listen(socket)
      const error = yield* Hooks.listen(socket).pipe(Effect.flip)
      assert.strictEqual(error.message, "another herdr-link is already running")
    }).pipe(Effect.scoped))

  it.live("exits quietly when no bridge is listening", () =>
    Effect.gen(function*() {
      const output = yield* runHook(join(tmpdir(), "no-such-bridge.sock"), { hook_event_name: "Stop", last_assistant_message: "x" })
      assert.strictEqual(output, "")
    }))
})

/** Payloads of Codex 0.180.0's hooks, captured live (ids and paths changed). */
const codex = (event: string, extra: object = {}) => ({
  session_id: "s-1",
  turn_id: "turn-2",
  transcript_path: null,
  cwd: "/home/me/api",
  hook_event_name: event,
  model: "gpt-6.3-astra",
  permission_mode: "default",
  ...extra
})

describe("agent hook, Codex", () => {
  it.live("sends the session, never the terminal of the daemon it runs in", () =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpdir(), "hb-hook-"))
      const socket = join(dir, "hooks.sock")
      const messages = yield* Hooks.listen(socket)
      const run = (payload: object, terminal: string | null = "t1") => runHook(socket, payload, terminal, ["--codex"])

      const item = (turn: string, item: object) =>
        JSON.stringify({ type: "event_msg", payload: { type: "item_completed", turn_id: turn, item } })
      const said = (phase: string, text: string) => ({ type: "AgentMessage", phase, content: [{ type: "Text", text }] })
      const rollout = (name: string, ...lines: Array<string>) => {
        writeFileSync(join(dir, name), lines.join("\n"))
        return join(dir, name)
      }
      const noted = rollout("noted.jsonl", item("turn-1", said("commentary", "Old note")), item("turn-2", said("commentary", "Checking the tests")), "not json \"item_completed\"")
      const old = rollout("old.jsonl", item("turn-1", said("commentary", "Old note")))
      const strange = rollout("strange.jsonl", item("turn-2", { type: "AgentMessage", phase: "commentary", content: "changed" }))
      const planned = rollout("plan.jsonl", item("turn-2", { type: "Plan", text: "1. Do it" }))

      // Nothing: a subagent, no note in this turn, a rollout of another shape, a reply-less Stop.
      yield* run(codex("Stop", { last_assistant_message: "sub", agent_id: "a" }))
      yield* run(codex("PreToolUse", { tool_name: "Bash", transcript_path: old }))
      yield* run(codex("PreToolUse", { tool_name: "Bash", transcript_path: strange }))
      yield* run(codex("PreToolUse", { tool_name: "Bash" }))
      // Forwarded, also where the daemon has no HC_TERMINAL_ID at all.
      const output = yield* run(codex("UserPromptSubmit", { prompt: "Reply with ALPHA" }), null)
      assert.strictEqual(output, "")
      yield* run(codex("PreToolUse", { tool_name: "Bash", transcript_path: noted }))
      yield* run(codex("PreToolUse", {
        tool_name: "request_user_input",
        tool_input: { questions: [{ header: "Colour", id: "colour", question: "Which?", options: [{ label: "Red", description: "r" }, { label: "Green" }] }] }
      }))
      yield* run(codex("Stop", { stop_hook_active: false, last_assistant_message: "ALPHA" }))
      yield* run(codex("Stop", { stop_hook_active: false, last_assistant_message: "", transcript_path: planned }))

      const from = { session: "s-1", cwd: "/home/me/api" }
      const got = yield* messages.pipe(Stream.take(5), Stream.runCollect)
      assert.deepStrictEqual(Array.from(got), [
        { ...from, event: "UserPromptSubmit", text: "Reply with ALPHA" },
        { ...from, event: "PreToolUse", text: "Checking the tests" },
        {
          ...from,
          event: "PreToolUse",
          questions: [{
            question: "Which?",
            header: "Colour",
            multiSelect: false,
            direct: true,
            options: [{ label: "Red", description: "r" }, { label: "Green" }]
          }]
        },
        { ...from, event: "Stop", text: "ALPHA" },
        { ...from, event: "Stop", text: "**Proposed plan**\n\n1. Do it" }
      ])
    }).pipe(Effect.scoped))
})
