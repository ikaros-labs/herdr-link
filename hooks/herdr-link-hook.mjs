#!/usr/bin/env node
// The shared agent hook (Claude Code, Grok and, with --codex, Codex: nearly the same format). Forwards
// the turn's final reply to herdr-link over its unix socket, and before each
// tool call the agent's latest note (its short text between actions), which
// herdr-link shows as the turn's progress, and a prompt submitted in the tab
// (UserPromptSubmit), which herdr-link shows in the chat when it didn't type
// it itself. Plain Node, no dependencies. Never blocks the agent: prints
// nothing (UserPromptSubmit's output would reach the model), always exits 0.
// Outside herdr (no HC_TERMINAL_ID) it does nothing. Codex runs its hooks in a
// daemon shared by all its tabs, where HC_TERMINAL_ID is the tab that started
// it: never sent for Codex, whose session id lets herdr-link find the tab.
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs"
import { connect } from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"

const codex = process.argv.includes("--codex")
const terminal = codex ? undefined : process.env.HC_TERMINAL_ID
const socket = process.env.HERDR_LINK_SOCKET ?? join(homedir(), ".local/state/herdr-link/hooks.sock")
const forwarded = new Set(["Stop", "StopFailure", "Notification", "PreToolUse", "UserPromptSubmit"])
const maxText = 32768
/** Before a tool call only the transcript's end is read: it can grow to many megabytes. */
const tailBytes = 256 * 1024

const readStdin = () => {
  try {
    return JSON.parse(readFileSync(0, "utf8"))
  } catch {
    return {}
  }
}

const field = (input, ...names) => {
  for (const name of names) if (typeof input[name] === "string" && input[name] !== "") return input[name]
  return undefined
}

/** Claude Code without `last_assistant_message`: the text after the last real user message. */
const lastReplyFromTranscript = (path) => {
  let lines
  try {
    lines = readFileSync(path, "utf8").trim().split("\n")
  } catch {
    return undefined
  }
  const parts = []
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry
    try {
      entry = JSON.parse(lines[i])
    } catch {
      continue
    }
    const content = entry?.message?.content
    if (entry.type === "user") {
      const isToolResult = Array.isArray(content) && content.some((block) => block?.type === "tool_result")
      if (!isToolResult) break
      continue
    }
    if (entry.type !== "assistant" || !Array.isArray(content)) continue
    const text = content.filter((b) => b?.type === "text").map((b) => b.text).join("\n")
    if (text.trim() !== "") parts.unshift(text)
  }
  return parts.length === 0 ? undefined : parts.join("\n\n")
}

/** The last lines of a file, without the first (likely cut) one. */
const tailLines = (path) => {
  let fd
  try {
    fd = openSync(path, "r")
    const size = fstatSync(fd).size
    const length = Math.min(size, tailBytes)
    const buffer = Buffer.alloc(length)
    readSync(fd, buffer, 0, length, size - length)
    const lines = buffer.toString("utf8").split("\n")
    return size > length ? lines.slice(1) : lines
  } catch {
    return []
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** The agent's latest text in this turn (Claude Code transcripts), if any. */
const latestNote = (path) => {
  const lines = tailLines(path)
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry
    try {
      entry = JSON.parse(lines[i])
    } catch {
      continue
    }
    const content = entry?.message?.content
    if (entry.type === "user") {
      const isToolResult = Array.isArray(content) && content.some((block) => block?.type === "tool_result")
      if (!isToolResult) return undefined // the owner's message: no note in this turn yet
      continue
    }
    if (entry.type !== "assistant" || !Array.isArray(content)) continue
    const text = content.filter((b) => b?.type === "text").map((b) => b.text).join("\n").trim()
    if (text !== "") return text
  }
  return undefined
}

/**
 * The latest item of this turn in a Codex rollout that `pick` takes (its
 * format is not a stable one: anything unexpected is no item, never a wrong
 * one). Only this turn's own items count, by their turn id.
 */
const codexItem = (path, turn, pick) => {
  if (!path || !turn) return undefined
  const lines = tailLines(path)
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"item_completed"')) continue
    let entry
    try {
      entry = JSON.parse(lines[i])
    } catch {
      continue
    }
    const payload = entry?.payload
    if (entry?.type !== "event_msg" || payload?.type !== "item_completed") continue
    if (payload.turn_id !== turn) return undefined
    const text = pick(payload.item)
    if (typeof text === "string" && text.trim() !== "") return text.trim()
  }
  return undefined
}

/** What Codex says between its actions. */
const commentary = (item) =>
  item?.type === "AgentMessage" && item.phase === "commentary" && Array.isArray(item.content)
    ? item.content.filter((part) => part?.type === "Text" && typeof part.text === "string").map((part) => part.text).join("\n")
    : undefined

/** A plan (Plan mode): the turn's reply, but not in `last_assistant_message`. */
const plan = (item) => item?.type === "Plan" && typeof item.text === "string" ? `**Proposed plan**\n\n${item.text}` : undefined

/** The questions of Claude Code's AskUserQuestion (Codex's request_user_input has the same shape), so the chat can show them with buttons. */
const askedQuestions = (input) => {
  const toolInput = input.tool_input ?? input.toolInput
  const questions = Array.isArray(toolInput?.questions) ? toolInput.questions : []
  const clean = questions.flatMap((q) => {
    const options = (Array.isArray(q?.options) ? q.options : []).flatMap((o) =>
      typeof o?.label === "string" && o.label !== ""
        ? [{ label: o.label.slice(0, 200), ...(typeof o.description === "string" ? { description: o.description.slice(0, 500) } : {}) }]
        : []
    )
    return typeof q?.question === "string" && options.length > 0
      ? [{
        question: q.question.slice(0, 1000),
        ...(typeof q.header === "string" ? { header: q.header.slice(0, 100) } : {}),
        multiSelect: q.multiSelect === true,
        ...(codex ? { direct: true } : {}),
        ...(Array.isArray(q.options) && q.options.some((o) => typeof o?.preview === "string" && o.preview !== "")
          ? { preview: true }
          : {}),
        options
      }]
      : []
  })
  return clean.length === 0 ? undefined : clean
}

const send = (message, timeout) => {
  const client = connect(socket)
  const done = () => process.exit(0)
  client.setTimeout(timeout, done)
  client.on("error", done) // no bridge running: nothing to do
  client.on("connect", () => client.end(`${JSON.stringify(message)}\n`))
  client.on("close", done)
}

const main = () => {
  if (!terminal && !codex) return
  const input = readStdin()
  const session = codex ? field(input, "session_id") : undefined
  if (codex && session === undefined) return
  const from = codex ? { session, ...(field(input, "cwd") ? { cwd: field(input, "cwd") } : {}) } : { terminal }
  const event = field(input, "hook_event_name", "hookEventName") ?? process.argv[2]
  if (!forwarded.has(event)) return
  if (input.agent_id || input.subagentType) return // subagents report to their parent, not to the owner
  const reason = field(input, "reason")
  if (event === "Stop" && reason !== undefined && reason !== "end_turn") return // session-end Stop (Grok)

  if (event === "UserPromptSubmit") {
    const prompt = field(input, "prompt")
    // The prompt waits for this hook: give up fast.
    if (prompt !== undefined) send({ ...from, event, text: prompt.slice(0, maxText) }, 500)
    return
  }

  if (event === "PreToolUse") {
    const transcript = field(input, "transcript_path", "transcriptPath")
    const note = codex
      ? codexItem(transcript, field(input, "turn_id"), commentary)
      : transcript ? latestNote(transcript) : undefined
    const form = codex ? "request_user_input" : "AskUserQuestion"
    const questions = field(input, "tool_name", "toolName") === form ? askedQuestions(input) : undefined
    if (note === undefined && questions === undefined) return
    // Runs before every tool call: give up fast rather than slow the agent down.
    send({
      ...from,
      event,
      ...(note === undefined ? {} : { text: note.slice(0, 2000) }),
      ...(questions === undefined ? {} : { questions })
    }, 500)
    return
  }

  let text = field(input, "last_assistant_message", "lastAssistantMessage")
  if (text === undefined && event === "Stop") {
    const transcript = field(input, "transcript_path", "transcriptPath")
    if (codex) text = codexItem(transcript, field(input, "turn_id"), plan)
    else if (transcript) text = lastReplyFromTranscript(transcript)
  }
  const message = {
    ...from,
    event,
    ...(text === undefined ? {} : { text: text.slice(0, maxText) }),
    ...(field(input, "notification_type", "notificationType") ? { kind: field(input, "notification_type", "notificationType") } : {}),
    ...(field(input, "message") ? { message: field(input, "message") } : {}),
    ...(field(input, "error") ? { error: field(input, "error") } : {})
  }
  send(message, 3000)
}

try {
  main()
} catch {
  process.exit(0)
}
