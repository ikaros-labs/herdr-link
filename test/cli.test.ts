import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Config from "../src/Config.ts"
import { readEnv, renderConfig, writeEnv } from "../src/cli/config.ts"
import { codexTrustHash } from "../src/cli/hooks.ts"
import { launchdPlist, systemdUnit } from "../src/cli/service.ts"

const target = { shell: "/bin/zsh", node: "/opt/node/bin/node", bin: "/opt/herdr link/bin/herdr-link.mjs", home: "/home/me" }

describe("herdr-link init", () => {
  it.effect("writes a config the bridge accepts", () =>
    Effect.gen(function*() {
      const text = renderConfig({ owner: "1", guild: "2", agents: ["claude", "grok"], shell: "bash" })
      const config = yield* Config.parse(text, "config.toml")
      assert.deepStrictEqual(Object.keys(config.agents ?? {}), ["claude", "grok", "shell"])
      assert.deepStrictEqual(config.agents?.shell?.argv, ["bash", "-l"])
      assert.deepStrictEqual(Config.adapterConfig(config.adapters.discord!), { owner: "1", guild: "2" })
    }))

  it.effect("names this computer when herdr-link runs on several", () =>
    Effect.gen(function*() {
      const text = renderConfig({ owner: "1", guild: "2", agents: [], shell: "zsh", machine: "laptop" })
      const config = yield* Config.parse(text, "config.toml")
      assert.strictEqual(config.machine, "laptop")
    }))

  it("keeps other lines of .env and makes it private", () => {
    const file = join(mkdtempSync(join(tmpdir(), "hl-env-")), "sub", ".env")
    writeEnv(file, "DISCORD_TOKEN", "a")
    writeEnv(file, "OTHER", "x")
    writeEnv(file, "DISCORD_TOKEN", "b")
    assert.strictEqual(readFileSync(file, "utf8"), "OTHER=x\nDISCORD_TOKEN=b\n")
    assert.strictEqual(readEnv(file, "DISCORD_TOKEN"), "b")
    assert.strictEqual(statSync(file).mode & 0o777, 0o600)
  })
})

describe("herdr-link service", () => {
  it("runs the bridge through the login shell, quoting paths", () => {
    const unit = systemdUnit(target)
    assert.include(unit, `ExecStart=/bin/zsh -lic 'exec '\\''/opt/node/bin/node'\\'' '\\''/opt/herdr link/bin/herdr-link.mjs'\\'' run'`)
    assert.include(unit, "Restart=always")
    const plist = launchdPlist(target)
    assert.include(plist, "<string>exec '/opt/node/bin/node' '/opt/herdr link/bin/herdr-link.mjs' run</string>")
    assert.include(plist, "<string>/home/me/Library/Logs/herdr-link.log</string>")
  })
})

describe("herdr-link hooks", () => {
  it("installs into Claude Code and Grok, replaces old entries, and uninstalls", () => {
    const home = mkdtempSync(join(tmpdir(), "hl-home-"))
    mkdirSync(join(home, ".claude"))
    mkdirSync(join(home, ".grok", "hooks"), { recursive: true })
    writeFileSync(join(home, ".grok", "hooks", "herdr-bridge.json"), "{}")
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({
      model: "x",
      hooks: { Stop: [{ hooks: [{ type: "command", command: "other" }] }, { hooks: [{ type: "command", command: "node /old/herdr-bridge-hook.mjs" }] }] }
    }))
    const cli = (...args: Array<string>) =>
      execFileSync(process.execPath, [fileURLToPath(new URL("../bin/herdr-link.mjs", import.meta.url)), ...args], {
        env: { PATH: process.env.PATH, HOME: home }
      }).toString()

    cli("hooks", "install")
    cli("hooks", "install")
    const settings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"))
    const stop = settings.hooks.Stop.flatMap((g: any) => g.hooks.map((h: any) => h.command))
    assert.strictEqual(stop.length, 2)
    assert.strictEqual(stop[0], "other")
    assert.include(stop[1], "herdr-link-hook.mjs")
    // Claude Code also gets UserPromptSubmit (desk prompts mirrored), once; Grok doesn't.
    const prompt = settings.hooks.UserPromptSubmit.flatMap((g: any) => g.hooks.map((h: any) => h.command))
    assert.strictEqual(prompt.length, 1)
    assert.include(prompt[0], "herdr-link-hook.mjs")
    assert.notInclude(readFileSync(join(home, ".grok", "hooks", "herdr-link.json"), "utf8"), "UserPromptSubmit")
    assert.strictEqual(settings.model, "x")
    assert.include(readFileSync(join(home, ".grok", "hooks", "herdr-link.json"), "utf8"), "herdr-link-hook.mjs")
    assert.throws(() => statSync(join(home, ".grok", "hooks", "herdr-bridge.json")))

    cli("hooks", "uninstall")
    const after = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"))
    assert.deepStrictEqual(after.hooks, { Stop: [{ hooks: [{ type: "command", command: "other" }] }] })
  })

  const cli = (home: string, ...args: Array<string>) =>
    execFileSync(process.execPath, [fileURLToPath(new URL("../bin/herdr-link.mjs", import.meta.url)), ...args], {
      env: { PATH: "/usr/bin:/bin", HOME: home }
    }).toString()

  it("Codex: adds ours beside the user's hooks, once, and never moves or trusts it", () => {
    const home = mkdtempSync(join(tmpdir(), "hl-home-"))
    const file = join(home, ".codex", "hooks.json")
    const mine = { matcher: "Bash", hooks: [{ type: "command", command: "mine", timeout: 3 }] }
    mkdirSync(join(home, ".codex"))
    writeFileSync(file, JSON.stringify({ note: "kept", hooks: { Stop: [mine], SessionStart: [mine] } }))

    assert.include(cli(home, "hooks", "install"), "Codex")
    const first = readFileSync(file, "utf8")
    const { hooks, note } = JSON.parse(first)
    assert.strictEqual(note, "kept")
    assert.deepStrictEqual(Object.keys(hooks).sort(), ["PreToolUse", "SessionStart", "Stop", "UserPromptSubmit"])
    assert.deepStrictEqual(hooks.Stop[0], mine)
    assert.match(hooks.Stop[1].hooks[0].command, /^node '.*herdr-link-hook\.mjs' --codex$/)
    assert.deepStrictEqual(JSON.parse(readFileSync(`${file}.before-herdr-link`, "utf8")).hooks, { Stop: [mine], SessionStart: [mine] })

    // The user adds one after ours: a second install leaves every byte.
    hooks.Stop.push(mine)
    const edited = JSON.stringify({ note, hooks })
    writeFileSync(file, edited)
    cli(home, "hooks", "install")
    assert.strictEqual(readFileSync(file, "utf8"), edited)
    assert.throws(() => statSync(join(home, ".codex", "config.toml")))

    cli(home, "hooks", "uninstall")
    assert.deepStrictEqual(JSON.parse(readFileSync(file, "utf8")), { note: "kept", hooks: { Stop: [mine, mine], SessionStart: [mine] } })
  })

  it("Codex: nothing is made when it is not installed", () => {
    const home = mkdtempSync(join(tmpdir(), "hl-home-"))
    cli(home, "hooks", "install")
    cli(home, "hooks", "uninstall")
    assert.throws(() => statSync(join(home, ".codex")))
  })

  it("Codex: its trust is read from Codex's config: untrusted, ok, changed since", () => {
    const home = mkdtempSync(join(tmpdir(), "hl-home-"))
    mkdirSync(join(home, ".codex"))
    const doctor = () => {
      try {
        return cli(home, "doctor")
      } catch (error) {
        return String((error as { stdout: Buffer }).stdout)
      }
    }
    assert.include(doctor(), "codex: hook missing")
    cli(home, "hooks", "install")
    const untrusted = doctor()
    assert.include(untrusted, "codex: hook installed, not trusted yet")
    assert.include(untrusted, "/hooks")

    const file = join(home, ".codex", "hooks.json")
    const { hooks } = JSON.parse(readFileSync(file, "utf8"))
    const names = { Stop: "stop", PreToolUse: "pre_tool_use", UserPromptSubmit: "user_prompt_submit" }
    writeFileSync(join(home, ".codex", "config.toml"), Object.entries(names).map(([event, name]) =>
      `[hooks.state."${file}:${name}:0:0"]\ntrusted_hash = "${codexTrustHash(name, hooks[event][0].hooks[0])}"\n`
    ).join("\n"))
    assert.notInclude(doctor(), "codex: hook")

    hooks.Stop[0].hooks[0].timeout = 99
    writeFileSync(file, JSON.stringify({ hooks }))
    assert.include(doctor(), "codex: hook is outdated")
  }, 30_000)

  it("Codex: the hash is the one Codex records", () => {
    // The recipe was checked against a real ~/.codex/config.toml (0.180.0); a change here would call every hook untrusted.
    assert.strictEqual(codexTrustHash("stop", { command: "node 'x' --codex", timeout: 10 }), "sha256:524a0b50d5c03b0cf7f1289cc24a16bcd650a66098f885b58788a211e8b6d4d9")
  })
})
