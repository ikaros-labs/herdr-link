#!/usr/bin/env node
// End to end: two real Codex tabs (0.8.0). Uses the signed-in Codex of this machine: 3 short turns.
//
// The Telegram side is tg-sim (a local Bot API double, ~/tg-sim, run with bun). herdr-core is a
// private session (HC_SESSION, started fresh here). Codex gets a CODEX_HOME of its own, with only
// the login linked from the real one, so its trust answers and sessions leave nothing behind.
//
//   1. /space new with Codex, /tab new codex: the hooks question is told in the chat, answered here
//      once, and `doctor` then calls the hook ok
//   2. both tabs at once, one asked from the chat with a file, one at the keyboard: each reply in its
//      own topic, once; the file comes back; the desk prompt is mirrored once, the chat's is not
//   3. an approval answered with the Allow button
//   4. topics named after the threads: one rename each, no project, no spinner
//
//   timeout 600 node test/e2e/telegram-codex.mjs
import { spawn, execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

const root = new URL("../..", import.meta.url).pathname
const simPort = 18755
const sim = `http://127.0.0.1:${simPort}`
const token = "123456:e2e-codex-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const forum = -1001000000001
const owner = 1001
const session = "codexe2e"
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const log = (...args) => console.log(`[e2e ${new Date().toISOString().slice(11, 19)}]`, ...args)
const children = []
const work = mkdtempSync(join(tmpdir(), "hl-codex-e2e-"))
/** New spaces' folders: inside home (the `folders` setting must be), removed at the end. */
const spaces = join(homedir(), "zz-herdr-link-codex-e2e")
mkdirSync(spaces, { recursive: true })

const codexHome = join(work, "codex")
mkdirSync(codexHome)
symlinkSync(join(homedir(), ".codex", "auth.json"), join(codexHome, "auth.json"))
writeFileSync(join(codexHome, "config.toml"), "")
// The hooks run in Codex's daemon, started by its first tab: these reach it through herdr-core.
const hcEnv = { ...process.env, HC_SESSION: session, CODEX_HOME: codexHome, HERDR_LINK_SOCKET: join(work, "hooks.sock") }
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
const renames = async (since) => (await forumCalls(since)).filter((c) => c.startsWith("editForumTopic"))
const config = join(work, "config.toml")
const startBridge = async () => {
  output = ""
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
}
try {
  await until("tg-sim", () => fetch(`${sim}/sim/state`).then((r) => r.ok, () => false), 30_000)
  try { hc("server", "stop") } catch {}
  rmSync(join(homedir(), ".local/state/herdr-core", session), { recursive: true, force: true })
  hc("server", "start")
  writeFileSync(config, `layout = "core"
[adapters.telegram]
command = ["node", "${root}bin/herdr-link-telegram.mjs"]
env = ["TELEGRAM_TOKEN", "TELEGRAM_API_BASE"]
owner = "${owner}"
group = "${forum}"
dashboard = false
[agents.claude]
argv = ["sh"]
emoji = "✳️"
[agents.codex]
argv = ["codex", "-s", "read-only", "-a", "on-request", "-c", "approvals_reviewer=\\"user\\"", "-c", "model_reasoning_effort=\\"low\\""]
emoji = "🌀"
[settings]
ack = "message"
folders = "${spaces}"
`)
  const cli = (...args) => {
    try {
      return execFileSync("node", [join(root, "bin/herdr-link.mjs"), ...args], { env: hcEnv, encoding: "utf8", timeout: 60_000 })
    } catch (error) {
      return String(error.stdout)
    }
  }
  cli("hooks", "install")
  check(/codex: hook installed, not trusted yet/.test(cli("doctor")), "doctor: installed, not trusted yet")
  await startBridge()

  /** Bot posts in a topic, oldest first. */
  const posts = async (thread) =>
    (await messages()).filter((m) => m.message.from.is_bot && m.message.message_thread_id === thread && m.message.forum_topic_created === undefined).map(textOf)
  const has = (thread, match, ms = 90_000) => until(`${match} in topic ${thread}`, async () => (await posts(thread)).find((t) => match.test(t)), ms)

  // 1. Two tabs in one folder (so the folder can't tell them apart).
  mkdirSync(join(spaces, "e2e"), { recursive: true })
  await say(`/space new e2e ${join(spaces, "e2e")} codex`)
  const a = (await until("the first topic", async () => (await topicsNow()).find((t) => /^e2e · 🌀/.test(t.name)))).message_thread_id
  const ta = (await until("its terminal", () => live()[0])).address
  await has(a, /review its hooks/)
  check(true, "the hooks question is told in the chat")
  await until("the hooks question", () => /Hooks need review/.test(screen(ta)))
  hc("keys", ta, "down")
  await until("the cursor on Trust all", () => /› 2\. Trust all/.test(screen(ta)))
  hc("keys", ta, "enter")
  await until("codex ready", () => /Ask Codex to do anything|\? for shortcuts/.test(screen(ta)))
  check(!/codex: hook/.test(cli("doctor")), "doctor: the hook is trusted")
  await say("/tab new codex", a)
  const b = (await until("the second topic", async () => (await topicsNow()).find((t) => /^e2e · 🌀/.test(t.name) && t.message_thread_id !== a))).message_thread_id
  const tb = (await until("its terminal", () => live().find((t) => t.address !== ta))).address
  await until("codex ready", () => /Ask Codex to do anything|\? for shortcuts/.test(screen(tb)))
  await sleep(1500)
  check((await topicsNow()).filter((t) => t.name === "e2e · 🌀 codex").length === 2, "both topics are named after the agent until Codex names the threads")
  log(`topics ${a} (${ta}), ${b} (${tb}): ${JSON.stringify((await topicsNow()).map((t) => t.name))}`)

  // 2. Both at once.
  const note = join(spaces, "e2e", "note.txt")
  writeFileSync(note, "PELICAN\n")
  const since = await lastSeq()
  await say(`Run nothing. Answer with exactly two lines: the word pelican in capitals and **bold**, then [file: ${note}]`, a)
  // At the keyboard (herdr refuses while Codex's start animation runs).
  await until("the desk prompt typed", () => {
    try {
      return hc("send", tb, "Answer with exactly this one word in capitals: flamingo")
    } catch {}
  })
  await has(a, /PELICAN/)
  await has(b, /FLAMINGO/)
  await sleep(8000)
  const [inA, inB] = [await posts(a), await posts(b)]
  log("A:", JSON.stringify(inA))
  log("B:", JSON.stringify(inB))
  const count = (list, match) => list.filter((t) => match.test(t)).length
  check(count(inA, /PELICAN/) === 1 && count(inA, /FLAMINGO/) === 0, "the chat's reply is in its topic, once")
  check(count(inB, /FLAMINGO/) === 1 && count(inB, /PELICAN/) === 0, "the desk tab's reply is in its topic, once")
  check(count(inB, /🖥 you/) === 1 && count(inA, /🖥 you/) === 0, "the desk prompt is mirrored once, the chat's prompt is not")
  check(count([...inA, ...inB], /✅ Done|on it…/) === 0, 'no "✅ Done", no "⏳ on it…" left')
  check((await calls()).some((c) => c.seq > since && c.ok && /^send(Document|Photo|MediaGroup)$/.test(c.method)), "the reply's [file: …] came as a file")

  // 3. An approval, answered from the chat.
  const target = join(spaces, "e2e", "made.txt")
  await say(`Run exactly this shell command, requesting escalated permissions: touch ${target}`, a)
  const allow = await until("the Allow button", () => button(forum, /^Allow$|Allow$/), 90_000)
  log("prompt:", JSON.stringify((await posts(a)).find((t) => /Permission/.test(t))))
  await simPost("/sim/tap", { chat_id: forum, message_id: allow.message_id, button: allow.button })
  await until("the file", () => existsSync(target), 60_000)
  check(true, "Allow ran the command")
  await until("the turn's reply", async () => (await posts(a)).length > inA.length + 1)

  // 4. Names.
  await sleep(12_000)
  const names = (await topicsNow()).filter((t) => [a, b].includes(t.message_thread_id)).map((t) => t.name)
  log(`names ${JSON.stringify(names)}; ${(await renames(since)).join(", ")}`)
  check(names.every((n) => /^e2e · 🌀 .{3,}/.test(n) && !/ \| |Action Required|[\u2800-\u28FF]/.test(n)), "topics are named after the threads")
  check((await renames(since)).length <= 2, "one rename a topic")
  log(`bridge log: ${output.split("\n").filter((l) => /posted the reply|not of a tab|WARN|ERROR/.test(l)).join("\n")}`)

  const all = await calls()
  const errors = all.filter((c) => !c.ok && c.method !== "getUpdates").map((c) => `${c.method}: ${c.description}`)
  log(`refused calls: ${errors.length === 0 ? "none" : errors.join("; ")}`)
} catch (error) {
  console.error(error)
  console.error(output.split("\n").slice(-60).join("\n"))
  try {
    console.error("topics:", JSON.stringify(await topicsNow()))
    console.error("posts:", JSON.stringify((await messages()).map(textOf)))
    for (const t of live()) console.error(`${t.address}:\n${screen(t.address).split("\n").filter((l) => l.trim() !== "").slice(-25).join("\n")}`)
  } catch {}
  failures.push(String(error))
} finally {
  for (const child of children.reverse()) child.kill("SIGTERM")
  rmSync(spaces, { recursive: true, force: true })
  try {
    for (const t of JSON.parse(hc("ls", "--json")).terminals) hc("kill", t.address)
    hc("server", "stop")
  } catch {}
  // Codex's daemon outlives its tabs; only the one of this CODEX_HOME.
  try {
    for (const pid of execFileSync("pgrep", ["-u", String(process.getuid()), "-f", "codex"], { encoding: "utf8" }).trim().split("\n")) {
      try {
        if (readFileSync(`/proc/${pid}/environ`, "utf8").includes(`CODEX_HOME=${codexHome}`)) process.kill(Number(pid))
      } catch {}
    }
  } catch {}
  log(failures.length === 0 ? "ALL PASSED" : `FAILED: ${failures.join("; ")}`)
  process.exitCode = failures.length === 0 ? 0 : 1
}
