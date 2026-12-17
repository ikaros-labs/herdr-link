import { assert, describe, it } from "@effect/vitest"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll } from "vitest"
import * as Wizard from "../src/adapters/telegram/Wizard.ts"

const root = realpathSync(mkdtempSync(join(tmpdir(), "zz-wizard-")))
const home = join(root, "home")
const outside = join(root, "outside")
for (const dir of ["", "old", "new", "mid", ".hidden", "api", "api/src", "api/.git"]) mkdirSync(join(home, dir), { recursive: true })
mkdirSync(outside)
writeFileSync(join(home, "file.txt"), "")
symlinkSync(outside, join(home, "escape")) // a link out of home: never offered
symlinkSync(join(home, "api"), join(home, "api-link")) // a link inside: the same folder, offered once
const at = (seconds: number) => new Date(seconds * 1000)
utimesSync(join(home, "old"), at(1_000), at(1_000))
utimesSync(join(home, "mid"), at(2_000), at(2_000))
utimesSync(join(home, "new"), at(3_000), at(3_000))
utimesSync(join(home, "api"), at(500), at(500))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const spaces: Array<Wizard.Space> = [
  { topic: "19", name: "coordinator", tabs: [{ thread: "19:a", label: "✳️1", state: "idle" }] },
  { topic: "20", name: "site", tabs: [{ thread: "20:a", label: "✳️1", state: "working" }, { thread: "20:b", label: "✳️two" }] }
]
const ctx = (now = 0): Wizard.Context => ({ home, now, spaces, link: (topic) => `https://t.me/c/1/${topic}` })
const ids = (wizard: Wizard.Wizard) => Wizard.view(wizard, ctx()).actions.map((action) => action.id.split(":")[2])
const labels = (wizard: Wizard.Wizard) => Wizard.view(wizard, ctx()).actions.map((action) => action.label)

describe("wizard folders", () => {
  it("lists folders in home, newest first; hidden ones, files and links out of home left out", () => {
    const names = Wizard.listFolders(home, home).map((path) => path.slice(home.length + 1))
    assert.deepStrictEqual(names, ["new", "mid", "old", "api"])
    assert.deepStrictEqual(Wizard.listFolders(join(home, "api"), home).map((p) => p.slice(home.length + 1)), ["api/src"])
  })

  it("never home itself, nothing outside it, links resolved", () => {
    assert.isUndefined(Wizard.insideHome(home, home))
    assert.strictEqual(Wizard.insideHome(home, home, true), home)
    assert.isUndefined(Wizard.insideHome(outside, home))
    assert.isUndefined(Wizard.insideHome(join(home, "escape"), home))
    assert.isUndefined(Wizard.insideHome(join(home, "..", "outside"), home))
    assert.isUndefined(Wizard.insideHome("/etc", home))
    assert.isUndefined(Wizard.insideHome(join(home, "file.txt"), home))
    assert.isUndefined(Wizard.insideHome(join(home, "missing"), home))
    assert.strictEqual(Wizard.insideHome(join(home, "api-link"), home), join(home, "api"))
    assert.deepStrictEqual(Wizard.listFolders(outside, home), [])
    assert.deepStrictEqual(Wizard.listFolders(join(home, "escape"), home), [])
  })
})

describe("wizard steps", () => {
  it("new space: name (sanitized), folder picker, task, create", () => {
    let w = Wizard.start("a", 0)
    assert.deepStrictEqual(ids(w), ["new", "close", "list", "x"])
    let out = Wizard.press(w, "new", ctx())
    assert.strictEqual(out.wizard.step.kind, "name")
    assert.strictEqual(out.effect?.kind, "ask")
    out = Wizard.typed(out.wizard, "  my app!  ", ctx())
    w = out.wizard
    assert.strictEqual(w.step.kind, "folder")
    assert.include(Wizard.view(w, ctx()).text, "**my-app**")
    // At home: the default first, the folders, no "use this folder" (never home itself), no Up.
    assert.deepStrictEqual(labels(w), ["🆕 New folder ~/spaces/my-app", "📁 new", "📁 mid", "📁 old", "📁 api", "Cancel"])
    w = Wizard.press(w, "o3", ctx()).wizard // api
    assert.include(Wizard.view(w, ctx()).text, "`~/api`")
    assert.deepStrictEqual(ids(w), ["d", "o0", "use", "up", "x"])
    w = Wizard.press(w, "up", ctx()).wizard
    assert.include(Wizard.view(w, ctx()).text, "📂 `~`")
    assert.strictEqual(Wizard.press(w, "up", ctx()).wizard, w) // not above home
    assert.strictEqual(Wizard.press(w, "use", ctx()).wizard, w) // never home itself
    w = Wizard.press(Wizard.press(w, "o3", ctx()).wizard, "use", ctx()).wizard
    assert.deepStrictEqual(w.step, { kind: "task", name: "my-app", folder: join(home, "api") })
    out = Wizard.typed(w, "fix the login", ctx())
    assert.deepStrictEqual(out.effect, { kind: "create", name: "my-app", folder: join(home, "api"), task: "fix the login" })
    assert.strictEqual(out.wizard.step.kind, "creating")
  })

  it("the default folder: ~/<name> when it exists, else ~/spaces/<name>; Skip creates without a task", () => {
    let w = Wizard.typed(Wizard.press(Wizard.start("b", 0), "new", ctx()).wizard, "mid", ctx()).wizard
    assert.strictEqual(labels(w)[0], "📁 ~/mid")
    w = Wizard.press(w, "d", ctx()).wizard
    assert.deepStrictEqual(Wizard.press(w, "skip", ctx()).effect, { kind: "create", name: "mid", folder: join(home, "mid") })
    w = Wizard.typed(Wizard.press(Wizard.start("c", 0), "new", ctx()).wizard, "fresh", ctx()).wizard
    w = Wizard.press(w, "d", ctx()).wizard
    assert.deepStrictEqual(Wizard.press(w, "skip", ctx()).effect, { kind: "create", name: "fresh" })
  })

  it("a name without letters or digits asks again", () => {
    const w = Wizard.press(Wizard.start("d", 0), "new", ctx()).wizard
    const out = Wizard.typed(w, "!!! ", ctx())
    assert.strictEqual(out.wizard.step.kind, "name")
    assert.strictEqual(out.effect?.kind, "ask")
  })

  it("pages folders by 8 with ◀ ▶", () => {
    const many = join(home, "many")
    for (let i = 0; i < 11; i++) mkdirSync(join(many, `d${i}`), { recursive: true })
    let w = Wizard.typed(Wizard.press(Wizard.start("e", 0), "new", ctx()).wizard, "x", ctx()).wizard
    w = Wizard.press(w, `o${Wizard.listFolders(home, home).indexOf(many)}`, ctx()).wizard
    assert.strictEqual(ids(w).filter((id) => id!.startsWith("o")).length, 8)
    assert.include(ids(w), "p+")
    assert.notInclude(ids(w), "p-")
    w = Wizard.press(w, "p+", ctx()).wizard
    assert.strictEqual(ids(w).filter((id) => id!.startsWith("o")).length, 3)
    assert.include(ids(w), "p-")
    assert.notInclude(ids(w), "p+")
    rmSync(many, { recursive: true })
  })

  it("close: spaces as buttons, a confirm listing the tabs, then the close", () => {
    let w = Wizard.press(Wizard.start("f", 0), "close", ctx()).wizard
    assert.deepStrictEqual(labels(w), ["coordinator", "site", "⬅ Back", "Cancel"])
    w = Wizard.press(w, "s1", ctx()).wizard
    const text = Wizard.view(w, ctx()).text
    assert.include(text, "Close **site** and end its 2 tabs?")
    assert.include(text, "• ✳️1 ⏳ working")
    assert.include(text, "• ✳️two • starting")
    const out = Wizard.press(w, "yes", ctx())
    assert.deepStrictEqual(out.effect, { kind: "closeSpace", topic: "20" })
    assert.isTrue(Wizard.finished(out.wizard.step))
  })

  it("list: every space with its tabs, linked to its topic", () => {
    const w = Wizard.press(Wizard.start("g", 0), "list", ctx()).wizard
    const text = Wizard.view(w, ctx()).text
    assert.include(text, "[coordinator](https://t.me/c/1/19): ✳️1 💤 idle")
    assert.include(text, "[site](https://t.me/c/1/20): ✳️1 ⏳ working, ✳️two • starting")
  })

  it("/tab in a topic: new tab, close one (picker), list", () => {
    const w = Wizard.start("h", 0, { tabs: "20" })
    assert.deepStrictEqual(ids(w), ["tnew", "tclose", "tlist", "x"])
    assert.deepStrictEqual(Wizard.press(w, "tnew", ctx()).effect, { kind: "newTab", topic: "20" })
    const picker = Wizard.press(w, "tclose", ctx()).wizard
    assert.deepStrictEqual(labels(picker), ["✳️1", "✳️two", "⬅ Back"])
    assert.deepStrictEqual(Wizard.press(picker, "t1", ctx()).effect, { kind: "closeTab", thread: "20:b" })
    assert.include(Wizard.view(Wizard.press(w, "tlist", ctx()).wizard, ctx()).text, "✳️two")
  })

  it("expires after 10 minutes; cancel; buttons from another step change nothing", () => {
    const w = Wizard.start("i", 0)
    assert.strictEqual(Wizard.press(w, "new", ctx(Wizard.lifetime + 1)).wizard.step.kind, "expired")
    assert.strictEqual(Wizard.typed(Wizard.press(w, "new", ctx()).wizard, "x", ctx(Wizard.lifetime + 1)).wizard.step.kind, "expired")
    assert.strictEqual(Wizard.press(w, "x", ctx()).wizard.step.kind, "cancelled")
    assert.strictEqual(Wizard.press(w, "yes", ctx()).wizard, w)
    assert.strictEqual(Wizard.press(w, "o0", ctx()).wizard, w)
  })

  it("/space in a space's topic: Close this space first, as /exit (at once with one tab)", () => {
    const one = Wizard.start("j", 0, { here: "19" })
    assert.deepStrictEqual(labels(one), ["✖️ Close this space (coordin…)", "➕ New space", "📋 List", "Cancel"])
    assert.notInclude(ids(one), "close") // no picker of the other spaces here
    const out = Wizard.press(one, "closehere", ctx())
    assert.deepStrictEqual(out.effect, { kind: "closeSpace", topic: "19" })
    assert.strictEqual(Wizard.view(out.wizard, ctx()).text, "✖️ Closed **coordinator**.")
    // Two tabs: a confirm listing them; Back returns to this menu.
    const two = Wizard.press(Wizard.start("k", 0, { here: "20" }), "closehere", ctx())
    assert.isUndefined(two.effect)
    assert.include(Wizard.view(two.wizard, ctx()).text, "end its 2 tabs?")
    assert.deepStrictEqual(ids(two.wizard), ["yes", "menu"])
    assert.strictEqual(Wizard.press(two.wizard, "menu", ctx()).wizard.step.kind, "menu")
    assert.deepStrictEqual(Wizard.press(two.wizard, "yes", ctx()).effect, { kind: "closeSpace", topic: "20" })
    // In the DM or General (no here), the menu keeps the picker.
    assert.deepStrictEqual(labels(Wizard.start("l", 0)), ["➕ New space", "✖️ Close a space", "📋 List", "Cancel"])
    assert.deepStrictEqual(ids(Wizard.press(Wizard.press(Wizard.start("m", 0), "close", ctx()).wizard, "s1", ctx()).wizard), ["yes", "close"])
  })

  it("/tab: Close tab <the addressed one> first, Other tab… for the picker", () => {
    const at = (thread: string | undefined): Wizard.Context => ({ ...ctx(), current: () => thread })
    const w = Wizard.start("n", 0, { tabs: "20" })
    assert.deepStrictEqual(Wizard.view(w, at("20:b")).actions.map((a) => a.label), ["➕ New tab", "✖️ Close tab ✳️two", "Other tab…", "📋 Tabs", "Cancel"])
    assert.deepStrictEqual(Wizard.press(w, "tcur", at("20:b")).effect, { kind: "closeTab", thread: "20:b" })
    assert.strictEqual(Wizard.press(w, "tclose", at("20:b")).wizard.step.kind, "tabClose")
    // One tab: no Other tab…
    const one = Wizard.start("o", 0, { tabs: "19" })
    assert.deepStrictEqual(Wizard.view(one, at("19:a")).actions.map((a) => a.label), ["➕ New tab", "✖️ Close tab ✳️1", "📋 Tabs", "Cancel"])
  })

  it("keeps labels phone-sized", () => {
    assert.strictEqual(Wizard.short("x".repeat(40)).length, Wizard.maxLabel)
    const long = { ...ctx(), spaces: [{ topic: "9", name: "a-very-long-space-name-indeed-yes", tabs: [] }] }
    for (const w of [Wizard.start("p", 0, { here: "9" }), Wizard.press(Wizard.start("q", 0), "close", long).wizard]) {
      for (const action of Wizard.view(w, long).actions) assert.isAtMost([...action.label].length, Wizard.maxLabel)
    }
  })

  it("keeps every button's data within Telegram's 64 bytes", () => {
    const w = Wizard.typed(Wizard.press(Wizard.start("zzzzzz", 0), "new", ctx()).wizard, "x".repeat(200), ctx()).wizard
    for (const action of Wizard.view(w, ctx()).actions) assert.isAtMost(Buffer.byteLength(action.id), 64)
  })
})
