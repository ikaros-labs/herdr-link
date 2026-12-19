#!/usr/bin/env node
// End to end: a Telegram topic per tab (the `topics` setting), and switching it both ways.
//
// The Telegram side is tg-sim (a local Bot API double, ~/tg-sim, run with bun; it has the forum
// topic calls the adapter makes). herdr-core is a private session (HC_SESSION, started fresh
// here); the agent is `cat` with echo off, so its screen shows exactly what was typed.
//
//   1. /space new in General: a space whose first tab gets its own topic `e2e · 🐱 cat`
//   2. /tab new alpha … and /tab new beta … in that topic: two sibling tabs, each with a topic,
//      their tasks typed into their own terminals
//   3. a message in each tab's topic reaches that tab's terminal, and only it
//   4. /tab close in beta's topic: the tab ends, its topic is closed (archived)
//   5. /settings → topics = space: the adapter restarts, the space gets one topic, the tabs'
//      topics are deleted; then back to tab: a topic per tab again, the space's topic deleted
//
//   timeout 600 node test/e2e/telegram-topics.mjs
import { spawn, execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

const root = new URL("../..", import.meta.url).pathname
const simPort = 18751
const sim = `http://127.0.0.1:${simPort}`
const token = "123456:e2e-topics-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const forum = -1001000000001
const owner = 1001
const session = "f4e2e"
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const log = (...args) => console.log(`[e2e ${new Date().toISOString().slice(11, 19)}]`, ...args)
const children = []
const work = mkdtempSync(join(tmpdir(), "hl-topics-e2e-"))
/** New spaces' folders: inside home (the `folders` setting must be), removed at the end. */
const spaces = join(root, "test/e2e/.spaces")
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
closed = "archive"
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

  // 1. A space from General: its first tab gets a topic of its own.
  let since = await lastSeq()
  mkdirSync(join(spaces, "e2e"), { recursive: true })
  await say(`/space new e2e ${join(spaces, "e2e")} cat`)
  const first = await topicNamed("e2e · 🐱 cat")
  log(`/space new e2e → topic "${first.name}" (${first.message_thread_id})`)

  // 2. Two sibling tabs from the first tab's topic, with tasks.
  await say("/tab new alpha task-for-alpha", first.message_thread_id)
  const alpha = await topicNamed("e2e · 🐱 alpha")
  await say("/tab new beta task-for-beta", first.message_thread_id)
  const beta = await topicNamed("e2e · 🐱 beta")
  log(`/tab new ×2 → topics "${alpha.name}" (${alpha.message_thread_id}), "${beta.name}" (${beta.message_thread_id})`)
  const alphaTerminal = await terminalShowing("task-for-alpha")
  const betaTerminal = await terminalShowing("task-for-beta")
  check(alphaTerminal.address !== betaTerminal.address, `tasks typed into two terminals (${alphaTerminal.address}, ${betaTerminal.address})`)

  // 3. Each topic's message reaches its own tab.
  await say("hello-alpha", alpha.message_thread_id)
  await say("hello-beta", beta.message_thread_id)
  await terminalShowing("hello-alpha")
  await terminalShowing("hello-beta")
  await sleep(1000)
  const a = screen(alphaTerminal.address)
  const b = screen(betaTerminal.address)
  check(a.includes("hello-alpha") && !a.includes("hello-beta"), `alpha's topic → ${alphaTerminal.address} only`)
  check(b.includes("hello-beta") && !b.includes("hello-alpha"), `beta's topic → ${betaTerminal.address} only`)
  log(`forum calls so far: ${(await forumCalls(since)).join(", ")}`)

  // 4. /tab close in beta's topic.
  since = await lastSeq()
  await say("/tab close", beta.message_thread_id)
  const close = await until("the Close it button", () => button(forum, /^Close it$/))
  await simPost("/sim/tap", { chat_id: forum, ...close })
  await until("beta's terminal to end", () => !live().some((t) => t.address === betaTerminal.address))
  const closed = await until("beta's topic closed", async () => (await topicsNow()).find((t) => t.message_thread_id === beta.message_thread_id && t.closed))
  check(closed !== undefined, `/tab close: tab ended, topic ${beta.message_thread_id} closed (archived)`)
  log(`forum calls: ${(await forumCalls(since)).join(", ")}`)

  // 5. Topics per space, then per tab again, from /settings in the private chat.
  const switchTo = async (label) => {
    const sent = await simPost("/sim/send", { chat_id: owner, text: "/settings" })
    const after = sent.message_id ?? sent.message?.message_id ?? 0
    const edit = await until("the topics setting", () => button(owner, /Telegram topics/, after))
    await simPost("/sim/tap", { chat_id: owner, ...edit })
    const choice = await until(`"${label}"`, () => button(owner, new RegExp(`^${label}`), after))
    await simPost("/sim/tap", { chat_id: owner, ...choice })
  }
  since = await lastSeq()
  const restarts = () => (output.match(/logged in as/g) ?? []).length
  let before = restarts()
  await switchTo("One per space")
  await until("the adapter to restart", () => restarts() > before)
  const spaceTopic = await topicNamed("e2e")
  await until("the tabs' topics deleted", async () => {
    const ids = (await topicsNow()).map((t) => t.message_thread_id)
    return !ids.includes(first.message_thread_id) && !ids.includes(alpha.message_thread_id)
  })
  log(output.match(/logged in as[^\n]*/g).at(-1))
  log(`→ space: forum calls: ${(await forumCalls(since)).join(", ")}`)
  check(true, `topics = space: space topic "e2e" (${spaceTopic.message_thread_id}) made, tab topics ${first.message_thread_id}, ${alpha.message_thread_id} deleted`)
  await say("hello-space", spaceTopic.message_thread_id)
  const got = await terminalShowing("hello-space")
  check([alphaTerminal.address, live()[0]?.address].includes(got.address), `a message in the space's topic reaches a tab (${got.address})`)

  since = await lastSeq()
  before = restarts()
  await switchTo("One per tab")
  await until("the adapter to restart", () => restarts() > before)
  const alpha2 = await topicNamed("e2e · 🐱 alpha")
  await topicNamed("e2e · 🐱 cat")
  await until("the space's topic deleted", async () => !(await topicsNow()).some((t) => t.message_thread_id === spaceTopic.message_thread_id))
  log(`→ tab: forum calls: ${(await forumCalls(since)).join(", ")}`)
  check(alpha2.message_thread_id !== alpha.message_thread_id, `topics = tab: new tab topics made, space topic ${spaceTopic.message_thread_id} deleted`)
  await say("again-alpha", alpha2.message_thread_id)
  await terminalShowing("again-alpha")
  check(screen(alphaTerminal.address).includes("again-alpha"), "alpha's new topic → alpha's terminal")
  const final = (await topicsNow()).map((t) => `${t.message_thread_id} "${t.name}"${t.closed ? " (closed)" : ""}`)
  log(`topics at the end: ${final.join(", ")}`)
  const errors = (await calls()).filter((c) => !c.ok && c.method !== "getUpdates").map((c) => `${c.method}: ${c.description}`)
  log(`refused calls: ${errors.length === 0 ? "none" : errors.join("; ")}`)
  log(`bridge log, topic lines:\n${output.split("\n").filter((l) => /topic|replaced|restart|archiv/i.test(l)).map((l) => l.slice(0, 220)).join("\n")}`)
} catch (error) {
  console.error(error)
  console.error(output.split("\n").slice(-60).join("\n"))
  try {
    console.error("last messages:", (await messages()).slice(-8).map((m) => `${m.message.message_thread_id ?? "General"} ${m.message.from.is_bot ? "bot" : "owner"}: ${textOf(m).slice(0, 200)}`))
    console.error("topics:", JSON.stringify(await topicsNow()))
    for (const t of live()) console.error(`terminal ${t.address} ${JSON.stringify(t.labels)}:\n${screen(t.address).trimEnd()}`)
    console.error("rich:", (await messages()).filter((m) => m.message.rich_message !== undefined).slice(-4).map((m) => JSON.stringify(m).slice(0, 400)))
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
