import { assert, describe, it } from "@effect/vitest"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as SettingsWizard from "../src/adapters/telegram/SettingsWizard.ts"
import * as Settings from "../src/bridge/Settings.ts"
import type { Setting } from "../src/protocol/Chat.ts"

const dir = realpathSync(mkdtempSync(join(tmpdir(), "hl-machine-")))
const file = join(dir, "state", "settings.json")

describe("machine settings", () => {
  it("set here > config > built in; a reset goes back to the config's", () => {
    assert.deepStrictEqual(Settings.get(undefined, "ack", file), { key: "ack", value: "message", source: "default" })
    assert.deepStrictEqual(Settings.get({ ack: "reaction" }, "ack", file), { key: "ack", value: "reaction", source: "config" })
    assert.isUndefined(Settings.set("ack", "none", file))
    assert.deepStrictEqual(Settings.get({ ack: "reaction" }, "ack", file), { key: "ack", value: "none", source: "here" })
    assert.deepStrictEqual(JSON.parse(readFileSync(file, "utf8")), { ack: "none" })
    assert.isUndefined(Settings.set("ack", undefined, file))
    assert.deepStrictEqual(Settings.get({ ack: "reaction" }, "ack", file).source, "config")
  })

  it("refuses bad values and says why; ignores a broken file", () => {
    assert.include(Settings.set("ack", "loud", file)!, "one of")
    assert.include(Settings.set("claude_model", "--dangerously-skip-permissions", file)!, "letters, digits")
    assert.include(Settings.set("folders", "/etc", file)!, "inside")
    writeFileSync(file, "{not json")
    assert.deepStrictEqual(Settings.overrides(file), {})
    writeFileSync(file, JSON.stringify({ ack: "loud", claude_model: "opus" }))
    assert.deepStrictEqual(Settings.overrides(file), { claude_model: "opus" })
  })

  it("folders: ~ or a real folder inside it", () => {
    mkdirSync(join(dir, "home", "Projects"), { recursive: true })
    const home = join(dir, "home")
    assert.deepStrictEqual(Settings.checkFolder("~", home), { folder: home })
    assert.deepStrictEqual(Settings.checkFolder("~/Projects", home), { folder: join(home, "Projects") })
    assert.deepStrictEqual(Settings.checkFolder("~/nope", home), { problem: "~/nope does not exist" })
    assert.deepStrictEqual(Settings.checkFolder(dir, home), { problem: "it must be ~ or a folder inside it" })
  })

  it("Claude's flags: none for default, and never twice", () => {
    assert.deepStrictEqual(Settings.claudeFlags(["claude"], "default", "default"), [])
    assert.deepStrictEqual(Settings.claudeFlags(["claude"], "plan", "sonnet"), ["--permission-mode", "plan", "--model", "sonnet"])
    assert.deepStrictEqual(Settings.claudeFlags(["claude", "--dangerously-skip-permissions", "--model=opus"], "plan", "sonnet"), [])
  })
})

describe("/settings screen", () => {
  const settings: Array<Setting> = [
    { key: "ack", label: "Acknowledgement", value: "message", source: "default", choices: [{ value: "message", label: "⏳ A reply" }, { value: "none", label: "Nothing" }] },
    { key: "claude_model", label: "Model of new Claude tabs", value: "opus", source: "here", choices: [{ value: "default", label: "Claude's own default" }, { value: "opus", label: "opus" }], typed: "Model name?" }
  ]

  it("lists each value with its source; a choice is sent to the bridge, its answer shown", () => {
    let state = SettingsWizard.start("a", 0, settings)
    const menu = SettingsWizard.view(state)
    assert.include(menu.text, "• Acknowledgement: **⏳ A reply** · _built-in default_")
    assert.include(menu.text, "• Model of new Claude tabs: **opus** · _set here_")
    assert.deepStrictEqual(menu.actions.map((a) => a.id), ["c:a:k0", "c:a:k1", "c:a:x"])

    state = SettingsWizard.press(state, "k0", 1).state
    assert.deepStrictEqual(SettingsWizard.view(state).actions.map((a) => a.label), ["✅ ⏳ A reply", "Nothing", "⬅ Back"]) // no reset: not set here
    const picked = SettingsWizard.press(state, "v1", 1)
    assert.deepStrictEqual(picked.effect, { kind: "set", key: "ack", value: "none" })
    const after = SettingsWizard.applied(picked.state, "ack", { settings: [{ ...settings[0]!, value: "none", source: "here" }, settings[1]!] })
    assert.deepStrictEqual(after.step, { kind: "menu", note: "✅ Acknowledgement: **Nothing**" })
  })

  it("Type one asks, the typed value is sent; Reset to config; a refusal is shown on the setting", () => {
    let state = SettingsWizard.press(SettingsWizard.start("b", 0, settings), "k1", 1).state
    assert.deepStrictEqual(SettingsWizard.view(state).actions.map((a) => a.id.split(":")[2]), ["v0", "v1", "t", "r", "b"])
    assert.deepStrictEqual(SettingsWizard.press(state, "r", 1).effect, { kind: "set", key: "claude_model" })
    const asked = SettingsWizard.press(state, "t", 1)
    assert.deepStrictEqual(asked.effect, { kind: "ask", prompt: "Model name?" })
    state = asked.state
    assert.isTrue(SettingsWizard.waitsForText(state))
    const typed = SettingsWizard.typed(state, " claude-opus-5-5 ", 2)
    assert.deepStrictEqual(typed.effect, { kind: "set", key: "claude_model", value: "claude-opus-5-5" })
    const refused = SettingsWizard.applied(typed.state, "claude_model", { problem: "letters only" })
    assert.deepStrictEqual(refused.step, { kind: "pick", index: 1, note: "⚠️ letters only" })
  })

  it("expires after 10 minutes; Done closes", () => {
    const state = SettingsWizard.start("c", 0, settings)
    assert.strictEqual(SettingsWizard.press(state, "k0", SettingsWizard.lifetime + 1).state.step.kind, "expired")
    assert.isTrue(SettingsWizard.finished(SettingsWizard.press(state, "x", 1).state.step))
  })
})
