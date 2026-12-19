#!/usr/bin/env node
// End to end: voice notes from Telegram to an agent's tab, with REAL transcription.
//
// The Telegram side is tg-sim (a local Bot API double, ~/tg-sim, run with bun), behind a small proxy
// that adds what tg-sim lacks: voice and video notes (a user message `::voice <fixture>[ | caption]`
// or `::video_note <fixture>` becomes one), getFile and file downloads, `::created <name>` as the
// owner's new topic, and the forum calls the adapter makes. herdr-core is a private session
// (HC_SESSION, started here if needed); the agent is `cat` with echo off, so its screen shows
// exactly what was typed. OpenAI is real: OPENAI_API_KEY from the environment, else read from the
// one line of ~/.config/herdr-link/.env, and never printed. Three transcriptions per run.
//
//   node test/e2e/telegram-voice.mjs <fixtures dir with ru.ogg, en.ogg, en-note.mp4>
import { spawn, execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

const fixtures = process.argv[2]
if (fixtures === undefined) throw new Error("usage: telegram-voice.mjs <fixtures dir>")
const root = new URL("../..", import.meta.url).pathname
const simPort = 18741
const proxyPort = 18742
const sim = `http://127.0.0.1:${simPort}`
const token = "123456:e2e-voice-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const forum = -1001000000001
const owner = 1001
const session = "f3e2e"
const key = process.env.OPENAI_API_KEY ?? readFileSync(join(homedir(), ".config/herdr-link/.env"), "utf8")
  .split("\n").find((line) => line.startsWith("OPENAI_API_KEY="))?.slice(15).trim().replace(/^["']|["']$/g, "")
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const log = (...args) => console.log(`[e2e ${new Date().toISOString().slice(11, 19)}]`, ...args)
const children = []
const work = mkdtempSync(join(tmpdir(), "hl-voice-e2e-"))
/** New spaces' folders: inside home (the `folders` setting must be), removed at the end. */
const spaces = join(root, "test/e2e/.spaces")
mkdirSync(spaces, { recursive: true })

const hcEnv = { ...process.env, HC_SESSION: session }
for (const name of ["HC_TERMINAL_SOCKET", "HC_TERMINAL_ID", "HC_SCOPE", "HC_SOCKET"]) delete hcEnv[name]
const hc = (...args) => execFileSync("hc", args, { env: hcEnv, encoding: "utf8", timeout: 15_000 })

// tg-sim
const simProc = spawn("bun", ["run", "src/cli.ts", "serve", "--host", "127.0.0.1", "--port", String(simPort)], {
  cwd: join(homedir(), "tg-sim"),
  stdio: ["ignore", "ignore", "inherit"]
})
children.push(simProc)

// The proxy
const files = new Map() // file_id → fixture path
const fileOf = (name) => {
  const path = join(fixtures, name)
  files.set(name, path)
  return { file_id: name, file_unique_id: `u-${name}`, file_size: statSync(path).size }
}
const rewrite = (message) => {
  const text = message.text ?? ""
  if (!text.startsWith("::")) return message
  const { text: _, entities: __, ...rest } = message
  const [command, ...args] = text.slice(2).split(" ")
  const [arg, caption] = args.join(" ").split(" | ")
  if (command === "created") return { ...rest, forum_topic_created: { name: arg, icon_color: 0x6fb9f0 } }
  if (command === "voice") {
    return { ...rest, voice: { ...fileOf(arg), duration: 6, mime_type: "audio/ogg" }, ...(caption ? { caption } : {}) }
  }
  if (command === "video_note") return { ...rest, video_note: { ...fileOf(arg), duration: 6, length: 384 } }
  return message
}
process.on("exit", () => children.forEach((child) => child.kill("SIGTERM")))
const proxy = createServer((req, res) => handle(req, res).catch((error) => {
  console.error("proxy:", error)
  res.writeHead(500)
  res.end()
}))
const handle = async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = Buffer.concat(chunks)
  const url = new URL(req.url, sim)
  const reply = (status, json) => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(json))
  }
  const file = /^\/file\/bot[^/]+\/\w+\/(.+)$/.exec(url.pathname)
  if (file !== null) return res.end(readFileSync(files.get(file[1].replace(/\.oga$/, ".ogg"))))
  const method = /^\/bot[^/]+\/(\w+)$/.exec(url.pathname)?.[1]
  const params = method !== undefined && body.length > 0 && req.headers["content-type"]?.includes("json") ? JSON.parse(body) : {}
  if (method === "getFile") {
    const name = params.file_id
    return reply(200, { ok: true, result: { ...fileOf(name), file_path: name.endsWith(".mp4") ? `video_notes/${name}` : `voice/${name.replace(/\.ogg$/, "")}.oga` } })
  }
  if (method === "getChatMember") return reply(200, { ok: true, result: { status: "administrator", user: { id: 123456 }, can_manage_topics: true } })
  if (method === "editForumTopic") return reply(400, { ok: false, error_code: 400, description: "Bad Request: TOPIC_NOT_MODIFIED" })
  if (method === "deleteForumTopic" || method === "closeForumTopic" || method === "reopenForumTopic") return reply(200, { ok: true, result: true })
  const upstream = await fetch(url, {
    method: req.method,
    headers: { "content-type": req.headers["content-type"] ?? "application/json" },
    ...(req.method === "GET" || req.method === "HEAD" ? {} : { body })
  })
  const text = await upstream.text()
  if (method === "getUpdates") {
    const json = JSON.parse(text)
    if (json.ok) json.result = json.result.map((u) => (u.message === undefined ? u : { ...u, message: rewrite(u.message) }))
    return reply(upstream.status, json)
  }
  res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" })
  res.end(text)
}
await new Promise((resolve) => proxy.listen(proxyPort, "127.0.0.1", resolve))

const simPost = async (path, json) => {
  const r = await fetch(`${sim}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(json) })
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`)
  return r.json()
}
const botMessages = async (thread) => {
  const r = await fetch(`${sim}/sim/messages?chat_id=${forum}&message_thread_id=${thread}`)
  return (await r.json()).filter((m) => m.message.from.is_bot)
}
const textOf = (m) => m.message.text ?? m.source?.text ?? JSON.stringify(m.message.rich_message ?? {})
/** How the bot sent a message: its method and whether it was silent. */
const sentHow = async (m) => {
  const calls = await (await fetch(`${sim}/sim/calls?since=0`)).json()
  const call = (calls.calls ?? calls).find((c) => c.ok && c.message_id === m.message.message_id && /^send/.test(c.method))
  return `${call?.method}, reply to ${m.message.reply_to_message?.message_id}, disable_notification=${call?.params.disable_notification}`
}
const until = async (what, check, ms = 90_000) => {
  const end = Date.now() + ms
  for (;;) {
    const found = await check()
    if (found) return found
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(500)
  }
}

let bridge
let output = ""
try {
  await until("tg-sim", () => fetch(`${sim}/sim/state`).then((r) => r.ok, () => false), 30_000)
  // A fresh private core: no spaces left from an earlier run.
  try { hc("server", "stop") } catch {}
  rmSync(join(homedir(), ".local/state/herdr-core", session), { recursive: true, force: true })
  hc("server", "start")
  const config = join(work, "config.toml")
  writeFileSync(config, `layout = "core"
[transcription]
model = "gpt-4o-transcribe"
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
      TELEGRAM_API_BASE: `http://127.0.0.1:${proxyPort}`,
      ...(key === undefined ? {} : { OPENAI_API_KEY: key })
    },
    stdio: ["ignore", "pipe", "pipe"]
  })
  children.push(bridge)
  for (const stream of [bridge.stdout, bridge.stderr]) stream.on("data", (d) => (output += d.toString()))
  await until("the bridge to sync", () => /synced \d+ spaces?/.test(output) && /logged in as/.test(output), 60_000)
  log(output.match(/logged in as[^\n]*/)[0])

  // 1. A new topic whose first message is a Russian voice note: the new tab's first task.
  const topic = (await simPost("/sim/topics", { chat_id: forum, name: "voice-e2e" })).message_thread_id
  await simPost("/sim/send", { chat_id: forum, message_thread_id: topic, text: "::created voice-e2e" })
  await simPost("/sim/send", { chat_id: forum, message_thread_id: topic, text: "::voice ru.ogg" })
  log(`owner: new topic "voice-e2e" (${topic}), first message a voice note (ru.ogg)`)
  const answered = (m) => /🎙|Couldn't transcribe/.test(textOf(m))
  const first = await until("the first 🎙", async () => (await botMessages(topic)).find(answered))
  log(`bot (${await sentHow(first)}): ${textOf(first)}`)
  // The private session runs nothing else: its one live terminal is the new tab.
  const tab = await until("the tab", () => JSON.parse(hc("ls", "--json")).terminals.find((t) => t.state === "live"))
  const screen = () => hc("read", tab.address)
  if (key !== "") await until("the task typed", () => screen().includes("auto-transcribed"), 70_000)
  log(`typed into ${tab.address}:\n${screen().trimEnd()}`)

  // 2. An English voice note with a caption, in the same topic: goes to its (only, last-addressed) tab.
  await simPost("/sim/send", { chat_id: forum, message_thread_id: topic, text: "::voice en.ogg | also look at the error log" })
  log("owner: voice note en.ogg, caption \"also look at the error log\"")
  const second = await until("the second 🎙", async () => (await botMessages(topic)).filter(answered)[1])
  log(`bot (${await sentHow(second)}): ${textOf(second)}`)
  if (key !== "") await until("the second text typed", () => screen().includes("also look at the error log"), 30_000)

  // 3. A round video note (.mp4).
  await simPost("/sim/send", { chat_id: forum, message_thread_id: topic, text: "::video_note en-note.mp4" })
  log("owner: video note en-note.mp4")
  const third = await until("the third reply", async () => (await botMessages(topic)).filter(answered)[2])
  log(`bot (${await sentHow(third)}): ${textOf(third)}`)
  await sleep(3000)
  log(`screen of ${tab.address} at the end:\n${screen().trimEnd()}`)
  const leaked = key !== undefined && key !== "" && (output.includes(key) || JSON.stringify(await (await fetch(`${sim}/sim/calls?since=0`)).json()).includes(key))
  log(`key in logs or Telegram calls: ${leaked ? "YES (bad)" : "no"}`)
  log(`bridge log, voice lines:\n${output.split("\n").filter((l) => /transcri|voice/i.test(l)).join("\n")}`)
} catch (error) {
  console.error(error)
  console.error(output.split("\n").slice(-40).join("\n"))
  process.exitCode = 1
} finally {
  for (const child of children.reverse()) child.kill("SIGTERM")
  proxy.close()
  rmSync(spaces, { recursive: true, force: true })
  try {
    for (const t of JSON.parse(hc("ls", "--json")).terminals) hc("kill", t.address)
  } catch {}
}
