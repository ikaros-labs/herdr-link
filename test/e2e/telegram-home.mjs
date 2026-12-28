#!/usr/bin/env node
// End to end: a space in the home folder (0.8.1), with a real Claude Code against tg-sim (~/tg-sim).
//
//   node test/e2e/telegram-home.mjs          a throwaway HOME: "Trust" is pressed
//   node test/e2e/telegram-home.mjs --real   your own HOME: "Don't trust" only, then one short Codex
//                                            turn there (a CODEX_HOME of its own, which trusts it)
//
// herdr-core is a private session (HC_SESSION). /space → New space → ✅ Use this folder at `~` →
// ✅ Use "home": the space is in `~`, its topic opens, and Claude's folder question is in it.
// No Claude turn is run. Cap it: timeout 300 node …
import { spawn, execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

const root = new URL("../..", import.meta.url).pathname
const real = process.argv.includes("--real")
const simPort = 18756
const sim = `http://127.0.0.1:${simPort}`
const forum = -1001000000001
const owner = 1001
const session = "homee2e"
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const log = (...args) => console.log(`[e2e ${new Date().toISOString().slice(11, 19)}]`, ...args)
const children = []
const work = realpathSync(mkdtempSync(join(tmpdir(), "hl-home-e2e-")))
const home = real ? realpathSync(homedir()) : join(work, "nikita")
if (!real) {
  for (let i = 0; i < 10; i++) mkdirSync(join(home, `folder${i}`), { recursive: true })
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, theme: "dark" }))
}

// Codex's hooks run in a daemon its tabs share: never the owner's.
const codexHome = join(work, "codex")
mkdirSync(codexHome)
symlinkSync(join(homedir(), ".codex", "auth.json"), join(codexHome, "auth.json"))
writeFileSync(join(codexHome, "config.toml"), `[projects.${JSON.stringify(home)}]\ntrust_level = "trusted"\n`)
const hcEnv = { ...process.env, HC_SESSION: session, CODEX_HOME: codexHome, HERDR_LINK_SOCKET: join(work, "hooks.sock") }
for (const name of ["HC_TERMINAL_SOCKET", "HC_TERMINAL_ID", "HC_SCOPE", "HC_SOCKET"]) delete hcEnv[name]
const hc = (...args) => execFileSync("hc", args, { env: hcEnv, encoding: "utf8", timeout: 15_000 })
const program = (name) => execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim()

children.push(spawn("bun", ["run", "src/cli.ts", "serve", "--host", "127.0.0.1", "--port", String(simPort)], {
  cwd: join(homedir(), "tg-sim"),
  stdio: ["ignore", "ignore", "inherit"]
}))
process.on("exit", () => children.forEach((child) => child.kill("SIGTERM")))

const get = async (path) => (await fetch(`${sim}${path}`)).json()
const post = async (path, json) => {
  const r = await fetch(`${sim}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(json) })
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`)
}
const say = (text, thread) => post("/sim/send", { chat_id: forum, ...(thread === undefined ? {} : { message_thread_id: thread }), text })
const messages = async () => (await get(`/sim/messages?chat_id=${forum}`)).filter((m) => !m.deleted).map((m) => m.message)
const textOf = (m) => m.text ?? JSON.stringify(m.rich_message ?? {})
const buttons = (m) => (m.reply_markup?.inline_keyboard ?? []).flat()
const topics = async () => (await get("/sim/state")).topics[String(forum)]
const until = async (what, check, ms = 60_000) => {
  const end = Date.now() + ms
  for (;;) {
    const found = await check()
    if (found) return found
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(300)
  }
}
/** The newest bot message with a button like `match`; `tap` presses it. */
const shown = (match, after = 0) =>
  until(`button ${match}`, async () => {
    for (const m of (await messages()).reverse()) {
      if (m.message_id <= after) continue
      const button = buttons(m).find((b) => match.test(b.text) && b.callback_data !== undefined)
      if (button !== undefined) return { m, button }
    }
  })
const tap = async (match, after) => {
  const { m, button } = await shown(match, after)
  log(`tap "${button.text}"  (message: ${JSON.stringify(textOf(m))}, buttons: ${buttons(m).map((b) => b.text).join(" | ")})`)
  await post("/sim/tap", { chat_id: forum, message_id: m.message_id, button: button.callback_data })
  return m
}
const failures = []
const check = (ok, what) => {
  log(`${ok ? "PASS" : "FAIL"} ${what}`)
  if (!ok) failures.push(what)
}

let output = ""
try {
  await until("tg-sim", () => fetch(`${sim}/sim/state`).then((r) => r.ok, () => false), 30_000)
  try { hc("server", "stop") } catch {}
  rmSync(join(homedir(), ".local/state/herdr-core", session), { recursive: true, force: true })
  hc("server", "start")
  const socket = JSON.parse(hc("server", "status", "--json")).socket
  const withHome = (name) => JSON.stringify(["env", `HOME=${home}`, "ANTHROPIC_API_KEY=", program(name)])
  writeFileSync(join(work, "config.toml"), `layout = "core"
[adapters.telegram]
command = ["node", "${root}bin/herdr-link-telegram.mjs"]
env = ["TELEGRAM_TOKEN", "TELEGRAM_API_BASE"]
owner = "${owner}"
group = "${forum}"
dashboard = false
[agents.claude]
argv = ${real ? JSON.stringify([program("claude")]) : withHome("claude")}
emoji = "✳️"
allow = ["1"]
deny = ["esc"]
[agents.codex]
argv = ${JSON.stringify([program("codex")])}
emoji = "🌀"
`)
  const bridge = spawn("node", [join(root, "bin/herdr-link.mjs"), "run", join(work, "config.toml")], {
    env: {
      ...hcEnv,
      HOME: home,
      ...(socket === undefined ? {} : { HC_SOCKET: socket }),
      HERDR_LINK_STATE: join(work, "state"),
      TELEGRAM_TOKEN: "123456:e2e-home-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      TELEGRAM_API_BASE: sim
    },
    stdio: ["ignore", "pipe", "pipe"]
  })
  children.push(bridge)
  for (const stream of [bridge.stdout, bridge.stderr]) stream.on("data", (d) => (output += d.toString()))
  await until("the bridge to sync", () => /synced \d+ spaces?/.test(output) && /logged in as/.test(output))

  // The wizard, on the picker's second page.
  const live = () => JSON.parse(hc("ls", "--json")).terminals.filter((t) => t.state === "live")
  const makeHome = async (use) => {
    const after = (await messages()).at(-1)?.message_id ?? 0
    await say("/space")
    await tap(/New space/, after)
    await tap(/▶/, after)
    await tap(/Use this folder/, after)
    await tap(use, after)
  }
  await makeHome(/^✅ Use "home"$/)
  const topic = await until("the home topic", async () => (await topics()).find((t) => t.name.startsWith("home · ")))
  log(`topic: "${topic.name}"`)
  const terminal = live()[0]
  check(terminal?.cwd === home, `the space's Claude runs in ${terminal?.cwd}`)

  // Claude's folder question, in that topic.
  const { m: question } = await shown(/^Trust$/)
  check(question.message_thread_id === topic.message_thread_id, `the folder question is in its topic: ${JSON.stringify(textOf(question))}, buttons: ${buttons(question).map((b) => b.text).join(" | ")}`)
  await tap(real ? /^Don't trust$/ : /^Trust$/)
  const outcome = await until("the outcome", async () => {
    const m = (await messages()).find((x) => x.message_id === question.message_id)
    return m !== undefined && /→/.test(textOf(m)) ? textOf(m) : undefined
  })
  log(`the question now reads ${JSON.stringify(outcome)}`)
  await sleep(4000)
  const now = JSON.parse(hc("get", terminal.address, "--json"))
  const screen = hc("read", terminal.address).split("\n").filter((line) => line.trim() !== "").slice(-12).join("\n")
  log(`terminal: state ${now.state}, status ${JSON.stringify(now.status)}, title ${JSON.stringify(now.title)}\n${screen}`)
  if (real) {
    check(now.state === "finished", "declined: Claude has exited")
    const trusted = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).projects?.[home]?.hasTrustDialogAccepted
    check(trusted !== true, `the home folder is still not trusted for Claude (${trusted})`)
  } else {
    check(now.state === "live" && !/Trust this folder/.test(screen), "trusted: Claude is past the question")
  }
  log(`topics: ${JSON.stringify((await topics()).filter((t) => /home/.test(t.name)).map((t) => t.name))}`)
  log(`in the topic: ${JSON.stringify((await messages()).filter((m) => m.message_thread_id === topic.message_thread_id).map(textOf))}`)

  if (real) {
    await makeHome(/codex/)
    const second = await until("the second topic", async () => (await topics()).find((t) => /^home-2 · /.test(t.name)))
    log(`codex topic: "${second.name}"`)
    const codex = await until("codex", () => live().find((t) => t.address !== terminal.address))
    const title = () => JSON.parse(hc("get", codex.address, "--json"))
    await sleep(4000)
    // With a CODEX_HOME elsewhere, ~/.codex is the project's own config here: its hooks look new. Not trusted, skipped.
    if (/Hooks need review/.test(hc("read", codex.address))) {
      hc("keys", codex.address, "esc")
      await sleep(4000)
    }
    log(`codex before a turn: title ${JSON.stringify(title().title)}, topic "${(await topics()).find((t) => t.message_thread_id === second.message_thread_id).name}"`)
    await say("Reply with exactly: pong. Run nothing.", second.message_thread_id)
    const renamed = await until("the codex topic's name", async () => {
      const t = (await topics()).find((x) => x.message_thread_id === second.message_thread_id)
      return t.name !== second.name ? t.name : undefined
    }, 90_000).catch(() => undefined)
    log(`codex after a turn: title ${JSON.stringify(title().title)}, topic "${renamed ?? second.name}"`)
    check(renamed !== undefined && !/\|/.test(renamed), "the Codex topic is named after the session, without the project")
  }
  const errors = (await get("/sim/calls?since=0"))
  const refused = (errors.calls ?? errors).filter((c) => !c.ok && c.method !== "getUpdates").map((c) => `${c.method}: ${c.description}`)
  log(`refused calls: ${refused.length === 0 ? "none" : refused.join("; ")}`)
} catch (error) {
  console.error(error)
  console.error(output.split("\n").slice(-40).join("\n"))
  failures.push(String(error))
} finally {
  try {
    for (const t of JSON.parse(hc("ls", "--json")).terminals) hc("kill", t.address)
  } catch {}
  for (const child of children.reverse()) child.kill("SIGTERM")
  try { hc("server", "stop") } catch {}
  try {
    for (const pid of execFileSync("pgrep", ["-u", String(process.getuid()), "-f", "codex"], { encoding: "utf8" }).trim().split("\n")) {
      try {
        if (readFileSync(`/proc/${pid}/environ`, "utf8").includes(`CODEX_HOME=${codexHome}`)) process.kill(Number(pid))
      } catch {}
    }
  } catch {}
  await sleep(500)
  rmSync(work, { recursive: true, force: true })
  log(failures.length === 0 ? "ALL PASSED" : `FAILED: ${failures.join("; ")}`)
  process.exit(failures.length === 0 ? 0 : 1)
}
