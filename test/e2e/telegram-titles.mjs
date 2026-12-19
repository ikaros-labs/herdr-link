#!/usr/bin/env node
// End to end: topics named after the tab's terminal title (0.7.3).
//
// The Telegram side is tg-sim (a local Bot API double, ~/tg-sim, run with bun). herdr-core is a
// private session (HC_SESSION, started fresh here); the "claude" agent is a shell loop that sets
// its terminal's title with an OSC escape for every line `title <text>` it is sent.
// The rename window is shortened to 20 s (HERDR_LINK_RENAME_WINDOW_MS).
//
//   1. /space new: the tab's topic is `e2e · ✳️ claude` (no title yet)
//   2. title "✳ My title": the new topic is renamed at once to `e2e · ✳️ My title`
//   3. title "⠂ My title" (a spinner frame): no rename
//   4. title "✳ Second title" inside the window: no rename until the window ends, then one
//   5. a bridge restart: no rename (the name is already right)
//
//   timeout 600 node test/e2e/telegram-titles.mjs
import { spawn, execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

const root = new URL("../..", import.meta.url).pathname
const simPort = 18754
const sim = `http://127.0.0.1:${simPort}`
const token = "123456:e2e-titles-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const forum = -1001000000001
const owner = 1001
const session = "titlese2e"
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const log = (...args) => console.log(`[e2e ${new Date().toISOString().slice(11, 19)}]`, ...args)
const children = []
const work = mkdtempSync(join(tmpdir(), "hl-titles-e2e-"))
/** New spaces' folders: inside home (the `folders` setting must be), removed at the end. */
const spaces = join(root, "test/e2e/.spaces-titles")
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
const windowMs = 20_000
const renames = async (since) => (await forumCalls(since)).filter((c) => c.startsWith("editForumTopic"))
const config = join(work, "config.toml")
const startBridge = async () => {
  output = ""
  bridge = spawn("node", [join(root, "bin/herdr-link.mjs"), "run", config], {
    env: {
      ...hcEnv,
      HERDR_LINK_SOCKET: join(work, "hooks.sock"),
      HERDR_LINK_STATE: join(work, "state"),
      HERDR_LINK_RENAME_WINDOW_MS: String(windowMs),
      TELEGRAM_TOKEN: token,
      TELEGRAM_API_BASE: sim
    },
    stdio: ["ignore", "pipe", "pipe"]
  })
  children.push(bridge)
  for (const stream of [bridge.stdout, bridge.stderr]) stream.on("data", (d) => (output += d.toString()))
  await until("the bridge to sync", () => /synced \d+ spaces?/.test(output) && /logged in as/.test(output))
}
try {
  await until("tg-sim", () => fetch(`${sim}/sim/state`).then((r) => r.ok, () => false), 30_000)
  try { hc("server", "stop") } catch {}
  rmSync(join(homedir(), ".local/state/herdr-core", session), { recursive: true, force: true })
  hc("server", "start")
  // A line `title X` sets the terminal's title to X (OSC 0); anything else is echoed.
  const agent = `stty -echo; while IFS= read -r l; do case "$l" in "title "*) printf '\\033]0;%s\\007' "\${l#title }";; *) echo "$l";; esac; done`
  writeFileSync(config, `layout = "core"
[adapters.telegram]
command = ["node", "${root}bin/herdr-link-telegram.mjs"]
env = ["TELEGRAM_TOKEN", "TELEGRAM_API_BASE"]
owner = "${owner}"
group = "${forum}"
dashboard = false
[agents.claude]
argv = ["sh", "-c", ${JSON.stringify(agent)}]
emoji = "✳️"
[settings]
ack = "reaction"
folders = "${spaces}"
`)
  await startBridge()
  log(output.match(/logged in as[^\n]*/)[0])

  // 1. A space: its tab's topic, named after the agent (no title yet).
  mkdirSync(join(spaces, "e2e"), { recursive: true })
  await say(`/space new e2e ${join(spaces, "e2e")} claude`)
  const topic = (await topicNamed("e2e · ✳️ claude")).message_thread_id
  const terminal = (await until("the agent's terminal", () => live()[0])).address
  const titleOf = () => JSON.parse(hc("get", terminal, "--json")).title ?? ""
  const setTitle = async (text) => {
    await say(`title ${text}`, topic)
    await until(`terminal title "${text}"`, () => titleOf() === text)
  }
  log(`topic ${topic}, terminal ${terminal}`)

  // 2. The first real title renames the new topic at once.
  let since = await lastSeq()
  await setTitle("✳ My title")
  const firstAt = Date.now()
  await topicNamed("e2e · ✳️ My title")
  log(`forum calls: ${(await forumCalls(since)).join(", ")}`)
  check((await renames(since)).length === 1, `title "✳ My title" → topic renamed once to "e2e · ✳️ My title" (${Date.now() - firstAt} ms)`)

  // 3. A spinner frame: the label is the same, no rename.
  since = await lastSeq()
  await setTitle("⠂ My title")
  await sleep(3000)
  check((await renames(since)).length === 0, `title "⠂ My title" (spinner) → no rename`)

  // 4. A second title inside the window waits for it.
  since = await lastSeq()
  await setTitle("✳ Second title")
  await sleep(5000)
  const early = (await topicsNow()).find((t) => t.message_thread_id === topic)?.name
  check(early === "e2e · ✳️ My title" && (await renames(since)).length === 0, `second title inside the window → no rename yet (still "${early}")`)
  await topicNamed("e2e · ✳️ Second title")
  const waited = Date.now() - firstAt
  log(`forum calls: ${(await forumCalls(since)).join(", ")}`)
  check(waited >= windowMs - 1000 && (await renames(since)).length === 1, `then renamed once to "e2e · ✳️ Second title", ${waited} ms after the first rename (window ${windowMs} ms)`)

  // 5. A restart: the name is right already; the liveness check renames nothing.
  bridge.kill("SIGTERM")
  await until("the bridge to stop", () => bridge.exitCode !== null || bridge.signalCode !== null)
  since = await lastSeq()
  await startBridge()
  await sleep(3000)
  const names = (await topicsNow()).filter((t) => t.message_thread_id === topic).map((t) => t.name)
  log(`after restart: forum calls ${(await forumCalls(since)).join(", ") || "none"}; topic ${JSON.stringify(names)}`)
  check(names[0] === "e2e · ✳️ Second title", "after a restart the topic keeps its title name")

  const all = await calls()
  const errors = all.filter((c) => !c.ok && c.method !== "getUpdates").map((c) => `${c.method}: ${c.description}`)
  log(`refused calls: ${errors.length === 0 ? "none" : errors.join("; ")}`)
} catch (error) {
  console.error(error)
  console.error(output.split("\n").slice(-60).join("\n"))
  try {
    console.error("topics:", JSON.stringify(await topicsNow()))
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
