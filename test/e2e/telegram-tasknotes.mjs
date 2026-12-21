#!/usr/bin/env node
// End to end: Claude Code's background-task notices and verbatim desk prompts (0.7.4).
//
// The Telegram side is tg-sim (a local Bot API double, ~/tg-sim, run with bun). herdr-core is a
// private session (HC_SESSION, started fresh here); the agent is `cat` with echo off. The prompts
// go through the real hook (hooks/herdr-link-hook.mjs) as Claude Code's UserPromptSubmit would
// send them, with the payload shape captured from Claude Code 2.1.353.
//
//   1. a task notice → one line in the tab's topic, `⚙️ background task done · … (exit 0)`
//   2. /settings → Background task notices → Off; a notice → nothing posted
//   3. /settings → ↩ Reset to config; a failed notice → `⚠️ background task failed · … (exit 1)`
//   4. a desk prompt `use <kbd> and \n `code`` → shown verbatim (a code block)
//
//   timeout 600 node test/e2e/telegram-tasknotes.mjs
import { spawn, execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

const root = new URL("../..", import.meta.url).pathname
const simPort = 18755
const sim = `http://127.0.0.1:${simPort}`
const token = "123456:e2e-tnotes-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const forum = -1001000000001
const owner = 1001
const session = "tasknotese2e"
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const log = (...args) => console.log(`[e2e ${new Date().toISOString().slice(11, 19)}]`, ...args)
const children = []
const work = mkdtempSync(join(tmpdir(), "hl-tasknotes-e2e-"))
/** New spaces' folders: inside home (the `folders` setting must be), removed at the end. */
const spaces = join(root, "test/e2e/.spaces-tasknotes")
mkdirSync(spaces, { recursive: true })

const hcEnv = { ...process.env, HC_SESSION: session }
for (const name of ["HC_TERMINAL_SOCKET", "HC_TERMINAL_ID", "HC_SCOPE", "HC_SOCKET"]) delete hcEnv[name]
const hc = (...args) => execFileSync("hc", args, { env: hcEnv, encoding: "utf8", timeout: 15_000 })

const simProc = spawn("bun", ["run", "src/cli.ts", "serve", "--host", "127.0.0.1", "--port", String(simPort)], {
  cwd: join(homedir(), "tg-sim"),
  stdio: ["ignore", "ignore", "inherit"]
})
children.push(simProc)
process.on("exit", () => children.forEach((child) => child.kill("SIGTERM")))

const simPost = async (path, json) => {
  const r = await fetch(`${sim}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(json) })
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`)
  return r.json()
}
const say = (text, thread) => simPost("/sim/send", { chat_id: forum, ...(thread === undefined ? {} : { message_thread_id: thread }), text })
const messages = async (chat = forum) => (await (await fetch(`${sim}/sim/messages?chat_id=${chat}`)).json()).filter((m) => !m.deleted)
const topicsNow = async () => (await (await fetch(`${sim}/sim/state`)).json()).topics[String(forum)]
const calls = async () => {
  const body = await (await fetch(`${sim}/sim/calls?since=0`)).json()
  return body.calls ?? body
}
const textOf = (m) => m.message.text ?? m.source?.text ?? JSON.stringify(m.message.rich_message ?? {})
/** The newest bot message (after message `after`) with a button whose text matches, and that button's data. */
const button = async (chat, match, after = 0) => {
  for (const m of (await messages(chat)).reverse()) {
    if (!m.message.from.is_bot || m.message.message_id <= after) continue
    for (const b of (m.message.reply_markup?.inline_keyboard ?? []).flat()) {
      if (match.test(b.text) && b.callback_data !== undefined) return { message_id: m.message.message_id, button: b.callback_data }
    }
  }
}
const until = async (what, check, ms = 60_000) => {
  const end = Date.now() + ms
  for (;;) {
    const found = await check()
    if (found) return found
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(400)
  }
}
const live = () => JSON.parse(hc("ls", "--json")).terminals.filter((t) => t.state === "live")
const screen = (address) => hc("read", address)
const terminalShowing = (text) => until(`a terminal showing ${text}`, () => live().find((t) => screen(t.address).includes(text)), 90_000)
const topicNamed = (name) => until(`topic "${name}"`, async () => (await topicsNow()).find((t) => t.name === name))
const forumCalls = async (since) =>
  (await calls()).filter((c) => c.seq > since && c.ok && /ForumTopic$/.test(c.method))
    .map((c) => `${c.method}(${c.params.message_thread_id ?? ""}${c.params.name === undefined ? "" : ` "${c.params.name}"`})`)
const lastSeq = async () => (await calls()).at(-1)?.seq ?? 0

const notice = (id, status, summary) =>
  `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_01TpaqvBpBp6N8JM869PxjEN</tool-use-id>\n<output-file>/tmp/claude-1000/proj/s/tasks/${id}.output</output-file>\n<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>`

let bridge
let output = ""
const failures = []
const check = (ok, what) => {
  log(`${ok ? "PASS" : "FAIL"} ${what}`)
  if (!ok) failures.push(what)
}
/** The bot's messages in a topic after message `after`, as text (rich messages: their source markdown). */
const posts = async (topic, after) =>
  (await messages()).filter((m) => m.message.from.is_bot && m.message.message_thread_id === topic && m.message.message_id > after)
const lastId = async () => (await messages()).at(-1)?.message.message_id ?? 0
try {
  await until("tg-sim", () => fetch(`${sim}/sim/state`).then((r) => r.ok, () => false), 30_000)
  try { hc("server", "stop") } catch {}
  rmSync(join(homedir(), ".local/state/herdr-core", session), { recursive: true, force: true })
  hc("server", "start")
  const config = join(work, "config.toml")
  const hookSocket = join(work, "hooks.sock")
  writeFileSync(config, `layout = "core"
[adapters.telegram]
command = ["node", "${root}bin/herdr-link-telegram.mjs"]
env = ["TELEGRAM_TOKEN", "TELEGRAM_API_BASE"]
owner = "${owner}"
group = "${forum}"
dashboard = false
[agents.cat]
argv = ["sh", "-c", "stty -echo; exec cat"]
emoji = "🐱"
[settings]
ack = "reaction"
folders = "${spaces}"
`)
  bridge = spawn("node", [join(root, "bin/herdr-link.mjs"), "run", config], {
    env: { ...hcEnv, HERDR_LINK_SOCKET: hookSocket, HERDR_LINK_STATE: join(work, "state"), TELEGRAM_TOKEN: token, TELEGRAM_API_BASE: sim },
    stdio: ["ignore", "pipe", "pipe"]
  })
  children.push(bridge)
  for (const stream of [bridge.stdout, bridge.stderr]) stream.on("data", (d) => (output += d.toString()))
  await until("the bridge to sync", () => /synced \d+ spaces?/.test(output) && /logged in as/.test(output))
  log(output.match(/logged in as[^\n]*/)[0])

  mkdirSync(join(spaces, "e2e"), { recursive: true })
  await say(`/space new e2e ${join(spaces, "e2e")} cat first-task`)
  const topic = (await topicNamed("e2e · 🐱 cat")).message_thread_id
  const agent = await terminalShowing("first-task")
  await sleep(11_000) // past the 10 s in which any prompt in the terminal counts as the bridge's own (the first task)
  /** What Claude Code's UserPromptSubmit hands the hook, through the real hook script. */
  const submit = (prompt) =>
    execFileSync("node", [join(root, "hooks/herdr-link-hook.mjs")], {
      input: JSON.stringify({ session_id: "s", transcript_path: "/dev/null", cwd: work, permission_mode: "bypassPermissions", hook_event_name: "UserPromptSubmit", prompt }),
      env: { ...process.env, HC_TERMINAL_ID: agent.address, HERDR_LINK_SOCKET: hookSocket },
      timeout: 10_000
    })
  const transcript = async (after) => (await posts(topic, after)).map((m) => `  #${m.message.message_id}${m.message.disable_notification ? " (silent)" : ""}: ${JSON.stringify(textOf(m))}`)
  const show = async (title, after) => log(`${title}\n${(await transcript(after)).join("\n") || "  (nothing)"}`)
  const setNotices = async (label) => {
    const sent = await simPost("/sim/send", { chat_id: owner, text: "/settings" })
    const after = sent.message_id ?? sent.message?.message_id ?? 0
    const edit = await until("the task notices setting", () => button(owner, /Background task notices/, after))
    await simPost("/sim/tap", { chat_id: owner, ...edit })
    const choice = await until(`"${label}"`, () => button(owner, new RegExp(label), after))
    await simPost("/sim/tap", { chat_id: owner, ...choice })
    await until(`the setting saved (${label})`, () => output.includes(label.includes("Reset") ? "setting task_notices reset" : "setting task_notices = off"))
    const screenNow = (await messages(owner)).filter((m) => m.message.from.is_bot).at(-1)
    log(`settings screen after "${label}": ${JSON.stringify(textOf(screenNow))}`)
  }

  // 1. compact (default)
  let after = await lastId()
  submit(notice("btmz684rq", "completed", "Background command \"Create the 16-CPU builder droplet\" completed (exit code 0)"))
  await until("the compact line", async () => (await posts(topic, after)).length > 0)
  await sleep(1500)
  await show("1. compact notice, topic transcript:", after)
  const one = (await posts(topic, after)).map(textOf)
  check(one.length === 1 && one[0].includes("⚙️ background task done · Create the 16-CPU builder droplet (exit 0)") && !one[0].includes("task-id"), "compact: one line, no tags")

  // 2. off via the buttons → nothing
  await setNotices("^Off$")
  after = await lastId()
  submit(notice("b6ns8dg32", "completed", "Background command \"Quiet one\" completed (exit code 0)"))
  await sleep(4000)
  await show("2. task_notices = off, topic transcript:", after)
  check((await posts(topic, after)).length === 0, "off: nothing posted")

  // 3. reset → compact again
  await setNotices("Reset to config")
  after = await lastId()
  submit(notice("b6ns8dg33", "failed", "Background command \"Fail on purpose\" failed with exit code 1"))
  await until("the failed line", async () => (await posts(topic, after)).length > 0)
  await sleep(1500)
  await show("3. reset, failed notice, topic transcript:", after)
  check((await posts(topic, after)).map(textOf).some((t) => t.includes("⚠️ background task failed · Fail on purpose (exit 1)")), "reset: compact again (failed line)")

  // 4. a desk prompt verbatim
  after = await lastId()
  const typed = "use <kbd> and \\n `code`"
  submit(typed)
  await until("the desk prompt", async () => (await posts(topic, after)).length > 0)
  await sleep(1500)
  await show(`4. desk prompt ${JSON.stringify(typed)}, topic transcript:`, after)
  const desk = (await posts(topic, after))[0]
  log(`  rendered blocks: ${JSON.stringify(desk.message.rich_message?.blocks ?? desk.message.text)}`)
  const rendered = JSON.stringify(desk.message.rich_message?.blocks ?? desk.message.text)
  check(rendered.includes(JSON.stringify(typed).slice(1, -1)), "desk prompt: the text verbatim in what Telegram shows")
  const refused = (await calls()).filter((c) => !c.ok && c.method !== "getUpdates").map((c) => `${c.method}: ${c.description}`)
  log(`refused calls: ${refused.length === 0 ? "none" : refused.join("; ")}`)
  const warnings = (await calls()).flatMap((c) => c.warnings ?? [])
  log(`tg-sim warnings: ${warnings.length === 0 ? "none" : warnings.join("; ")}`)
} catch (error) {
  console.error(error)
  console.error(output.split("\n").slice(-60).join("\n"))
  failures.push(String(error))
} finally {
  for (const child of children.reverse()) child.kill("SIGTERM")
  rmSync(spaces, { recursive: true, force: true })
  try {
    for (const t of JSON.parse(hc("ls", "--json")).terminals) hc("kill", t.address)
    hc("server", "stop")
  } catch {}
  log(failures.length === 0 ? "ALL PASSED" : `FAILED: ${failures.join("; ")}`)
  process.exitCode = failures.length === 0 ? 0 : 1
}
