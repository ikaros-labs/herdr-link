#!/usr/bin/env node
// End to end: a closed tab's topic (the `closed` setting, 0.7.2).
//
// The Telegram side is tg-sim (a local Bot API double, ~/tg-sim, run with bun). herdr-core is a
// private session (HC_SESSION, started fresh here); the agent is `cat` with echo off.
//
//   1. /space new, then /tab new alpha and /tab new beta: three tabs, a topic each
//   2. /tab close in beta's topic (closed = delete, the default): the tab ends, its topic is
//      deleted (deleteForumTopic), General untouched
//   3. /settings → Closed tabs' topics → Archived; /tab close in alpha's topic: the topic is
//      closed and kept, not deleted
//   4. /settings → back to Deleted at once: the archived alpha topic is deleted by the cleanup
//
//   timeout 600 node test/e2e/telegram-closed.mjs
import { spawn, execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

const root = new URL("../..", import.meta.url).pathname
const simPort = 18753
const sim = `http://127.0.0.1:${simPort}`
const token = "123456:e2e-topics-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const forum = -1001000000001
const owner = 1001
const session = "closede2e"
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const log = (...args) => console.log(`[e2e ${new Date().toISOString().slice(11, 19)}]`, ...args)
const children = []
const work = mkdtempSync(join(tmpdir(), "hl-closed-e2e-"))
/** New spaces' folders: inside home (the `folders` setting must be), removed at the end. */
const spaces = join(root, "test/e2e/.spaces-closed")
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

let bridge
let output = ""
const failures = []
const check = (ok, what) => {
  log(`${ok ? "PASS" : "FAIL"} ${what}`)
  if (!ok) failures.push(what)
}
const deletes = async (since) => (await forumCalls(since)).filter((c) => c.startsWith("deleteForumTopic"))
try {
  await until("tg-sim", () => fetch(`${sim}/sim/state`).then((r) => r.ok, () => false), 30_000)
  try { hc("server", "stop") } catch {}
  rmSync(join(homedir(), ".local/state/herdr-core", session), { recursive: true, force: true })
  hc("server", "start")
  const config = join(work, "config.toml")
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
    env: {
      ...hcEnv,
      HERDR_LINK_SOCKET: join(work, "hooks.sock"),
      HERDR_LINK_STATE: join(work, "state"),
      TELEGRAM_TOKEN: token,
      TELEGRAM_API_BASE: sim
    },
    stdio: ["ignore", "pipe", "pipe"]
  })
  children.push(bridge)
  for (const stream of [bridge.stdout, bridge.stderr]) stream.on("data", (d) => (output += d.toString()))
  await until("the bridge to sync", () => /synced \d+ spaces?/.test(output) && /logged in as/.test(output))
  log(output.match(/logged in as[^\n]*/)[0])

  // 1. A space and two more tabs, a topic each.
  mkdirSync(join(spaces, "e2e"), { recursive: true })
  await say(`/space new e2e ${join(spaces, "e2e")} cat`)
  const first = await topicNamed("e2e · 🐱 cat")
  await say("/tab new alpha task-for-alpha", first.message_thread_id)
  const alpha = await topicNamed("e2e · 🐱 alpha")
  await say("/tab new beta task-for-beta", first.message_thread_id)
  const beta = await topicNamed("e2e · 🐱 beta")
  const alphaTerminal = await terminalShowing("task-for-alpha")
  const betaTerminal = await terminalShowing("task-for-beta")
  log(`topics: cat ${first.message_thread_id}, alpha ${alpha.message_thread_id}, beta ${beta.message_thread_id}`)

  const closeTab = async (topic, terminal) => {
    const sent = await say("/tab close", topic)
    const after = sent.message_id ?? sent.message?.message_id ?? 0
    const close = await until("the Close it button", () => button(forum, /^Close it$/, after))
    await simPost("/sim/tap", { chat_id: forum, ...close })
    await until(`${terminal}'s end`, () => !live().some((t) => t.address === terminal))
  }

  // 2. closed = delete (default): /tab close → the topic is deleted.
  let since = await lastSeq()
  await closeTab(beta.message_thread_id, betaTerminal.address)
  await until("beta's topic deleted", async () => !(await topicsNow()).some((t) => t.message_thread_id === beta.message_thread_id))
  const deleted = await deletes(since)
  log(`forum calls: ${(await forumCalls(since)).join(", ")}`)
  check(deleted.includes(`deleteForumTopic(${beta.message_thread_id})`), `closed = delete: /tab close → deleteForumTopic(${beta.message_thread_id}), topic gone`)

  // 3. closed = archive: /tab close → closed, kept.
  const setClosed = async (label) => {
    const sent = await simPost("/sim/send", { chat_id: owner, text: "/settings" })
    const after = sent.message_id ?? sent.message?.message_id ?? 0
    const edit = await until("the closed setting", () => button(owner, /Closed tabs/, after))
    await simPost("/sim/tap", { chat_id: owner, ...edit })
    const choice = await until(`"${label}"`, () => button(owner, new RegExp(label), after))
    await simPost("/sim/tap", { chat_id: owner, ...choice })
    await until(`the setting saved (${label})`, () => output.includes(`setting closed = ${label.includes("Archived") ? "archive" : "delete"}`))
  }
  await setClosed("Archived")
  since = await lastSeq()
  await closeTab(alpha.message_thread_id, alphaTerminal.address)
  const closedTopic = await until("alpha's topic closed", async () => (await topicsNow()).find((t) => t.message_thread_id === alpha.message_thread_id && t.closed))
  await sleep(4000) // a sync that would delete it has had its chance
  const stillThere = (await topicsNow()).some((t) => t.message_thread_id === alpha.message_thread_id)
  log(`forum calls: ${(await forumCalls(since)).join(", ")}`)
  check(closedTopic !== undefined && stillThere && (await deletes(since)).length === 0, `closed = archive: /tab close → topic ${alpha.message_thread_id} closed, not deleted`)

  // 4. Back to delete: the archive empties.
  since = await lastSeq()
  await setClosed("Deleted at once")
  await until("the archived topic deleted", async () => !(await topicsNow()).some((t) => t.message_thread_id === alpha.message_thread_id))
  log(`forum calls: ${(await forumCalls(since)).join(", ")}`)
  check((await deletes(since)).includes(`deleteForumTopic(${alpha.message_thread_id})`), `switch to delete: archived topic ${alpha.message_thread_id} deleted`)

  const all = await calls()
  const touchedGeneral = all.filter((c) => /ForumTopic$/.test(c.method) && String(c.params.message_thread_id) === "1")
  check(touchedGeneral.length === 0, "General (1) never touched by a forum-topic call")
  check((await topicsNow()).some((t) => t.message_thread_id === first.message_thread_id), `the live tab's topic ${first.message_thread_id} is kept`)
  const final = (await topicsNow()).map((t) => `${t.message_thread_id} "${t.name}"${t.closed ? " (closed)" : ""}`)
  log(`topics at the end: ${final.join(", ")}`)
  const errors = all.filter((c) => !c.ok && c.method !== "getUpdates").map((c) => `${c.method}: ${c.description}`)
  log(`refused calls: ${errors.length === 0 ? "none" : errors.join("; ")}`)
  log(`bridge log, closed lines:\n${output.split("\n").filter((l) => /topic|archiv|setting|deleted/i.test(l)).map((l) => l.slice(0, 220)).join("\n")}`)
} catch (error) {
  console.error(error)
  console.error(output.split("\n").slice(-60).join("\n"))
  try {
    console.error("topics:", JSON.stringify(await topicsNow()))
    console.error("refused:", (await calls()).filter((c) => !c.ok && c.method !== "getUpdates").map((c) => `${c.method}: ${c.description}`))
  } catch {}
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
