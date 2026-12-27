import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { execFile } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Config from "../src/Config.ts"
import { setKey } from "../src/cli/config.ts"
import { mergeConfig, npxSource, shim, stableNode } from "../src/cli/install.ts"
import { launchdPlist, nodeOptions, systemdUnit } from "../src/cli/service.ts"

const target = {
  shell: "/bin/zsh",
  node: "/home/me/.local/share/fnm/node-versions/v24.1.0/installation/bin/node",
  bin: "/home/me/.local/share/herdr-link/0.7.0/node_modules/@ikaros-labs/herdr-link/bin/herdr-link.mjs",
  home: "/home/me",
  env: { HC_SOCKET: "/run/user/1000/herdr-core/default.sock", NODE_OPTIONS: nodeOptions, ODD: `50% "quoted" \\ back` }
}

describe("the service with setup's target", () => {
  it("systemd: absolute paths, the socket, NODE_OPTIONS quoted, a short stop timeout", () => {
    const unit = systemdUnit(target)
    assert.include(unit, `exec '\\''${target.node}'\\'' '\\''${target.bin}'\\'' run'`)
    assert.include(unit, `Environment="HC_SOCKET=/run/user/1000/herdr-core/default.sock"\n`)
    assert.include(unit, `Environment="NODE_OPTIONS=--dns-result-order=ipv4first --no-network-family-autoselection"\n`)
    assert.include(unit, `Environment="ODD=50%% \\"quoted\\" \\\\ back"\n`)
    assert.include(unit, "TimeoutStopSec=10\n")
  })

  it("launchd: EnvironmentVariables, the log in ~/Library/Logs", () => {
    const plist = launchdPlist(target)
    assert.include(plist, "<key>EnvironmentVariables</key>")
    assert.include(plist, `<key>NODE_OPTIONS</key><string>${nodeOptions}</string>`)
    assert.include(plist, `<key>ODD</key><string>50% "quoted" \\ back</string>`)
    assert.include(plist, "<string>/home/me/Library/Logs/herdr-link.log</string>")
  })
})

describe("setup's config", () => {
  const input = { owner: "42", group: "-1001", machine: "box", env: ["TELEGRAM_TOKEN"], transcription: false }

  it.effect("a fresh config loads: Telegram, layout core, Claude only", () =>
    Effect.gen(function*() {
      const config = yield* Config.parse(mergeConfig(undefined, input), "config.toml")
      assert.strictEqual(config.machine, "box")
      assert.strictEqual(config.layout, "core")
      assert.deepStrictEqual(Object.keys(config.agents ?? {}), ["claude"])
      assert.deepStrictEqual(config.agents?.claude?.deny, ["esc"])
      assert.deepStrictEqual(Config.adapterConfig(config.adapters.telegram!), { owner: "42", group: "-1001" })
      assert.strictEqual(config.transcription, undefined)
    }))

  it.effect("machine: none without the flag, the flag written, an existing one kept", () =>
    Effect.gen(function*() {
      const { machine: _, ...noMachine } = input
      const fresh = mergeConfig(undefined, noMachine)
      assert.notMatch(fresh, /^\s*machine\s*=/m)
      assert.strictEqual((yield* Config.parse(fresh, "config.toml")).machine, undefined)
      assert.strictEqual((yield* Config.parse(mergeConfig(undefined, input), "config.toml")).machine, "box")
      const kept = mergeConfig(`machine = "laptop"\n`, noMachine)
      assert.strictEqual((yield* Config.parse(kept, "config.toml")).machine, "laptop")
    }))

  it.effect("Codex installed: its section too; one of your own is left alone", () =>
    Effect.gen(function*() {
      const text = mergeConfig(undefined, { ...input, codex: true })
      const config = yield* Config.parse(text, "config.toml")
      assert.deepStrictEqual(Object.keys(config.agents ?? {}), ["claude", "codex"])
      assert.strictEqual(config.agents?.codex?.emoji, "🌀")
      assert.strictEqual(mergeConfig(text, { ...input, codex: true }), text)
      const own = mergeConfig(`[agents.codex]\ntemplate = "codex"\nemoji = "🤖"\n`, { ...input, codex: true })
      assert.strictEqual((yield* Config.parse(own, "config.toml")).agents?.codex?.emoji, "🤖")
      assert.strictEqual((own.match(/\[agents\.codex\]/g) ?? []).length, 1)
    }))

  it("is idempotent: the same input gives the same text", () => {
    const once = mergeConfig(undefined, { ...input, transcription: true })
    assert.strictEqual(mergeConfig(once, { ...input, transcription: true }), once)
    assert.strictEqual((once.match(/\[transcription\]/g) ?? []).length, 1)
    assert.strictEqual((once.match(/\[agents\.claude\]/g) ?? []).length, 1)
  })

  it.effect("keeps what it doesn't manage, updates what it does", () =>
    Effect.gen(function*() {
      const before = `# mine
layout = "app"

[adapters.discord]
command = ["herdr-link-discord"]
env = ["DISCORD_TOKEN"]
owner = "1"
guild = "2"

[adapters.telegram]
command = ["herdr-link-telegram"]
env = ["TELEGRAM_TOKEN"]
owner = "old"
group = "-100old"
dashboard = false

[agents.claude]
template = "claude"
emoji = "🤖"
`
      const after = mergeConfig(before, input)
      const config = yield* Config.parse(after, "config.toml")
      assert.include(after, "# mine")
      assert.strictEqual(config.layout, "app")
      assert.strictEqual(config.adapters.discord?.guild, "2")
      assert.strictEqual(config.adapters.telegram?.owner, "42")
      assert.strictEqual(config.adapters.telegram?.dashboard, false)
      assert.strictEqual(config.agents?.claude?.emoji, "🤖")
      assert.notInclude(after, "old")
    }))

  it("setKey adds a top-level key before the first table", () => {
    assert.strictEqual(setKey("# c\n\n[a]\nx = 1\n", undefined, "machine", "m"), "# c\nmachine = \"m\"\n\n[a]\nx = 1\n")
    assert.strictEqual(setKey("machine = \"a\"\n[a]\n", undefined, "machine", "b"), "machine = \"b\"\n[a]\n")
  })
})

describe("setup's Node and commands", () => {
  it("resolves fnm's per-shell links and names the version managers", () => {
    const real = (p: string) => p.replace("/run/user/1000/fnm_multishells/123_456", "/home/me/.local/share/fnm/node-versions/v24.1.0/installation")
    const fnm = stableNode("/run/user/1000/fnm_multishells/123_456/bin/node", real)
    assert.strictEqual(fnm.path, "/home/me/.local/share/fnm/node-versions/v24.1.0/installation/bin/node")
    assert.strictEqual(fnm.manager, "fnm")
    assert.strictEqual(stableNode("/home/me/.nvm/versions/node/v24.1.0/bin/node", (p) => p).manager, "nvm")
    assert.strictEqual(stableNode("/home/me/.volta/tools/image/node/24.1.0/bin/node", (p) => p).manager, "volta")
    assert.strictEqual(stableNode("/usr/local/bin/node", (p) => p).manager, undefined)
  })

  it("pins from the tarball npx ran, not from a registry spec", () => {
    const cache = mkdtempSync(join(tmpdir(), "hl-npx-"))
    const root = join(cache, "node_modules", "@ikaros-labs", "herdr-link")
    mkdirSync(root, { recursive: true })
    writeFileSync(join(cache, "x.tgz"), "")
    const manifest = (spec: string) =>
      writeFileSync(join(cache, "package.json"), JSON.stringify({ dependencies: { "@ikaros-labs/herdr-link": spec }, _npx: { packages: [spec] } }))
    manifest("file:x.tgz")
    assert.strictEqual(npxSource(root), join(cache, "x.tgz"))
    manifest("^0.7.0")
    assert.strictEqual(npxSource(root), undefined)
    assert.strictEqual(npxSource(join(tmpdir(), "nowhere", "node_modules", "@ikaros-labs", "herdr-link")), undefined)
  })

  it("a shim runs the current install with that Node", () => {
    assert.strictEqual(
      shim("/n/node", "/s/current/bin/herdr-link.mjs"),
      "#!/bin/sh\n# herdr-link shim, written by herdr-link setup\nexec '/n/node' '/s/current/bin/herdr-link.mjs' \"$@\"\n"
    )
  })
})

/** A fake Bot API: one bot, one forum group, one person who wrote there. */
const fakeTelegram = (options: { admin: boolean }) =>
  new Promise<{ server: Server; base: string }>((resolve) => {
    const server = createServer((request, response) => {
      const [, token, method] = request.url!.match(/^\/bot([^/]+)\/(\w+)/) ?? []
      const send = (result: unknown) => response.end(JSON.stringify({ ok: true, result }))
      if (token !== GOOD) return response.end(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }))
      const group = { id: -1001, type: "supergroup", title: "Agents", is_forum: true }
      if (method === "getMe") return send({ id: 7, username: "herdr_test_bot" })
      if (method === "getUpdates") return send([{ update_id: 1, message: { chat: group, from: { id: 42, is_bot: false, first_name: "Owner" } } }])
      if (method === "getChat") return send(group)
      if (method === "getChatMember") return send(options.admin ? { status: "administrator", can_manage_topics: true } : { status: "member" })
      if (method === "sendChatAction") return send(true)
      response.end(JSON.stringify({ ok: false, error_code: 404, description: "Not Found" }))
    })
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as { port: number }
      resolve({ server, base: `http://127.0.0.1:${address.port}` })
    })
  })

const GOOD = "123456:AAgood-token-for-tests-only-0123456789"
const bin = fileURLToPath(new URL("../bin/herdr-link.mjs", import.meta.url))

const setup = (home: string, env: Record<string, string>, args: Array<string>, input?: string) =>
  new Promise<{ code: number; out: string }>((resolve) => {
    const child = execFile(process.execPath, [bin, "setup", ...args], {
      env: { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: join(home, "run"), ...env }
    }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? 1) : 0, out: `${stdout}${stderr}` }))
    if (input !== undefined) child.stdin!.end(input)
    else child.stdin!.end()
  })

describe("herdr-link setup (fake Telegram)", () => {
  it("exit codes, a dry run that writes nothing, and the token never printed", async () => {
    const { server, base } = await fakeTelegram({ admin: true })
    try {
      const home = mkdtempSync(join(tmpdir(), "hl-setup-"))
      const env = { TELEGRAM_API_BASE: base }

      const none = await setup(home, env, ["--json"])
      assert.strictEqual(none.code, 3)
      assert.strictEqual(JSON.parse(none.out).steps.at(-1).step, "token")

      const shape = await setup(home, { ...env, TELEGRAM_TOKEN: "not-a-token-at-all-but-long-enough" }, [])
      assert.strictEqual(shape.code, 4)
      assert.notInclude(shape.out, "not-a-token-at-all")

      const wrong = "999:AAwrong-token-for-tests-only-0123456789"
      const refused = await setup(home, { ...env, TELEGRAM_TOKEN: wrong }, ["--json"])
      assert.strictEqual(refused.code, 4)
      assert.notInclude(refused.out, "AAwrong")

      const dry = await setup(home, env, ["--token-stdin", "--dry-run", "--json", "--machine", "box"], `${GOOD}\n`)
      assert.strictEqual(dry.code, 0, dry.out)
      assert.notInclude(dry.out, "AAgood")
      const steps = JSON.parse(dry.out).steps as Array<{ step: string; status: string; detail: string }>
      assert.include(steps.find((s) => s.step === "group")?.detail, "-1001")
      assert.include(steps.find((s) => s.step === "owner")?.detail, "42")
      assert.strictEqual(steps.find((s) => s.step === "config")?.status, "planned")
      assert.strictEqual(steps.find((s) => s.step === "secrets")?.status, "planned")
      assert.isFalse(existsSync(join(home, ".config")))
      assert.isFalse(existsSync(join(home, ".local")))
      assert.deepStrictEqual(readdirSync(home), [])
    } finally {
      server.close()
    }
  }, 30_000)

  it("stops with the owner's steps when the bot isn't an admin", async () => {
    const { server, base } = await fakeTelegram({ admin: false })
    try {
      const home = mkdtempSync(join(tmpdir(), "hl-setup-"))
      const result = await setup(home, { TELEGRAM_API_BASE: base, TELEGRAM_TOKEN: GOOD }, [])
      assert.strictEqual(result.code, 5)
      assert.include(result.out, "Manage Topics")
      assert.notInclude(result.out, "AAgood")
    } finally {
      server.close()
    }
  }, 30_000)
})
