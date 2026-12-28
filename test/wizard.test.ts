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

  it("home itself only when asked for, nothing outside it, links resolved", () => {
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
  it("new space: folder first, then its name (default: the folder's), then made at once — no task", () => {
    let w = Wizard.start("a", 0)
    assert.deepStrictEqual(ids(w), ["new", "close", "list", "x"])
    w = Wizard.press(w, "new", ctx()).wizard
    assert.strictEqual(w.step.kind, "folder")
    // At home: New folder… first, the folders, "use this folder" as anywhere else, no Up.
    assert.deepStrictEqual(labels(w), ["🆕 New folder…", "📁 new", "📁 mid", "📁 old", "📁 api", "✅ Use this folder", "Cancel"])
    w = Wizard.press(w, "o3", ctx()).wizard // api
    assert.include(Wizard.view(w, ctx()).text, "`~/api`")
    assert.deepStrictEqual(ids(w), ["nf", "o0", "use", "up", "x"])
    w = Wizard.press(w, "up", ctx()).wizard
    assert.include(Wizard.view(w, ctx()).text, "📂 `~`")
    assert.strictEqual(Wizard.press(w, "up", ctx()).wizard, w) // not above home
    assert.deepStrictEqual(Wizard.press(w, "use", ctx()).wizard.step, { kind: "name", folder: home, make: false, suggested: "home" }) // home, reached with Up
    let out = Wizard.press(Wizard.press(w, "o3", ctx()).wizard, "use", ctx())
    assert.deepStrictEqual(out.wizard.step, { kind: "name", folder: join(home, "api"), make: false, suggested: "api" })
    assert.deepStrictEqual(out.effect, { kind: "ask", prompt: "Or reply with another name" })
    assert.deepStrictEqual(labels(out.wizard), ['✅ Use "api"', "⬅ Back", "Cancel"])
    assert.strictEqual(Wizard.view(out.wizard, ctx()).text, "➕ **New space** · `~/api`") // the question is the prompt's, not repeated
    out = Wizard.press(out.wizard, "un", ctx())
    assert.deepStrictEqual(out.effect, { kind: "create", name: "api", folder: join(home, "api"), make: false })
    assert.strictEqual(out.wizard.step.kind, "creating")
    assert.isFalse(Wizard.waitsForText(out.wizard)) // nothing more to type
    // Made: the name and folder, and one button that opens the new topic.
    const made = Wizard.view({ ...out.wizard, step: { kind: "created", name: "api", folder: "~/api", topic: "77" } }, ctx())
    assert.strictEqual(made.text, "✅ **api** · `~/api`")
    assert.deepStrictEqual(made.actions, [])
    assert.deepStrictEqual(made.links, [{ label: "💬 Open api", url: "https://t.me/c/1/77" }])
    // Without a topic (an adapter call that answered none), no button.
    assert.deepStrictEqual(Wizard.view({ ...out.wizard, step: { kind: "created", name: "api", folder: "~/api" } }, ctx()).links, [])
  })

  it("the home folder: a space called home (home-2 when taken), shown as ~", () => {
    // A login name, not "home": the suggestion must not come from the path.
    const login = join(root, "nikita")
    mkdirSync(join(login, "api"), { recursive: true })
    const at = (names: ReadonlyArray<string>): Wizard.Context => ({ ...ctx(), home: login, spaces: names.map((name) => ({ topic: name, name, tabs: [] })) })
    const picker = Wizard.press(Wizard.start("hm", 0), "new", at([])).wizard
    const named = Wizard.press(picker, "use", at([])).wizard
    assert.strictEqual(Wizard.view(named, at([])).text, "➕ **New space** · `~`")
    assert.deepStrictEqual(Wizard.view(named, at([])).actions.map((a) => a.label), ['✅ Use "home"', "⬅ Back", "Cancel"])
    assert.deepStrictEqual(Wizard.press(named, "un", at([])).effect, { kind: "create", name: "home", folder: login, make: false })
    assert.strictEqual((Wizard.press(picker, "use", at(["Home"])).wizard.step as any).suggested, "home-2")
    assert.strictEqual((Wizard.press(picker, "use", at(["home", "home-2"])).wizard.step as any).suggested, "home-3")
    // Home given through a link is still home; a folder outside it is still refused.
    symlinkSync(login, join(root, "login-link"))
    const linked = { ...at([]), home: join(root, "login-link") }
    assert.strictEqual((Wizard.press(Wizard.press(Wizard.start("hl", 0), "new", linked).wizard, "use", linked).wizard.step as any).suggested, "home")
    const out: Wizard.Wizard = { ...picker, step: { kind: "folder", dir: outside, page: 0, entries: [] } }
    assert.strictEqual(Wizard.press(out, "use", at([])).wizard, out)
  })

  it("the name: typed instead (sanitized), and -2, -3… when a space has it", () => {
    const taken = { ...ctx(), spaces: [...spaces, { topic: "21", name: "mid", tabs: [] }, { topic: "22", name: "mid-2", tabs: [] }] }
    const w = Wizard.press(Wizard.press(Wizard.press(Wizard.start("b", 0), "new", taken).wizard, "o1", taken).wizard, "use", taken).wizard
    assert.deepStrictEqual(labels(w).slice(0, 1), ['✅ Use "mid-3"'])
    assert.deepStrictEqual(Wizard.typed(w, "  my app!  ", taken).effect, { kind: "create", name: "my-app", folder: join(home, "mid"), make: false })
    assert.deepStrictEqual(Wizard.typed(w, "Mid", taken).effect, { kind: "create", name: "Mid-3", folder: join(home, "mid"), make: false })
    const again = Wizard.typed(w, "!!! ", taken)
    assert.strictEqual(again.wizard.step.kind, "name")
    assert.strictEqual(again.effect?.kind, "ask")
    assert.strictEqual(Wizard.press(w, "new", taken).wizard.step.kind, "folder") // Back: the picker again
    assert.strictEqual(Wizard.freeName("coordinator", spaces), "coordinator-2")
  })

  it("🆕 New folder…: a typed name right in ~, made at create; the space's name defaults to it", () => {
    let out = Wizard.press(Wizard.press(Wizard.start("c", 0), "new", ctx()).wizard, "nf", ctx())
    assert.strictEqual(out.wizard.step.kind, "newFolder")
    assert.deepStrictEqual(out.effect, { kind: "ask", prompt: "Name of the new folder?" })
    assert.deepStrictEqual(labels(out.wizard), ["⬅ Back", "Cancel"])
    out = Wizard.typed(out.wizard, "Skill Tree", ctx())
    assert.deepStrictEqual(out.wizard.step, { kind: "name", folder: join(home, "Skill-Tree"), make: true, suggested: "Skill-Tree" })
    assert.include(Wizard.view(out.wizard, ctx()).text, "`~/Skill-Tree`")
    out = Wizard.press(out.wizard, "un", ctx())
    assert.deepStrictEqual(out.effect, { kind: "create", name: "Skill-Tree", folder: join(home, "Skill-Tree"), make: true })
    // One plain folder in ~: no climbing out, nothing hidden, never ~ itself.
    const nf = Wizard.press(Wizard.press(Wizard.start("c2", 0), "new", ctx()).wizard, "nf", ctx()).wizard
    const folderOf = (text: string) => (Wizard.typed(nf, text, ctx()).wizard.step as { folder?: string }).folder
    assert.strictEqual(folderOf("../../etc"), join(home, "etc"))
    assert.strictEqual(folderOf(".ssh"), join(home, "ssh"))
    assert.strictEqual(folderOf("a/b"), join(home, "a-b"))
    assert.isUndefined(folderOf(".."))
    assert.isUndefined(folderOf("~"))
    // An existing folder is used as it is (not made); a file of that name is refused.
    assert.deepStrictEqual(Wizard.typed(nf, "mid", ctx()).wizard.step, { kind: "name", folder: join(home, "mid"), make: false, suggested: "mid" })
    const file = Wizard.typed(nf, "file.txt", ctx())
    assert.strictEqual(file.wizard.step.kind, "newFolder")
    assert.deepStrictEqual(file.effect, { kind: "ask", prompt: "~/file.txt is not a folder; another name?" })
  })

  it("offers Use this folder on every page at home", () => {
    const made = Array.from({ length: 9 }, (_, i) => join(home, `page${i}`))
    for (const dir of made) mkdirSync(dir)
    const first = Wizard.press(Wizard.start("pg", 0), "new", ctx()).wizard
    const second = Wizard.press(first, "p+", ctx()).wizard
    for (const page of [first, second]) {
      assert.include(ids(page), "use")
      assert.strictEqual((Wizard.press(page, "use", ctx()).wizard.step as any).folder, home)
    }
    for (const dir of made) rmSync(dir, { recursive: true })
  })

  it("pages folders by 8 with ◀ ▶", () => {
    const many = join(home, "many")
    for (let i = 0; i < 11; i++) mkdirSync(join(many, `d${i}`), { recursive: true })
    let w = Wizard.press(Wizard.start("e", 0), "new", ctx()).wizard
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

  it("list: every space with its tabs, and a button per space that opens its topic", () => {
    const w = Wizard.press(Wizard.start("g", 0), "list", ctx()).wizard
    const shown = Wizard.view(w, ctx())
    assert.include(shown.text, "• **coordinator**: ✳️1 💤 idle")
    assert.include(shown.text, "• **site**: ✳️1 ⏳ working, ✳️two • starting")
    assert.deepStrictEqual(shown.links, [
      { label: "💬 Open coordinator", url: "https://t.me/c/1/19" },
      { label: "💬 Open site", url: "https://t.me/c/1/20" }
    ])
    assert.deepStrictEqual(ids(w), ["menu"])
  })

  it("/tab in a topic: new tab, close one (picker), list", () => {
    const w = Wizard.start("h", 0, { tabs: "20" })
    assert.deepStrictEqual(ids(w), ["tnew", "tclose", "tlist", "x"])
    const opened = Wizard.press(w, "tnew", ctx())
    assert.deepStrictEqual(opened.effect, { kind: "newTab", topic: "20" })
    assert.deepStrictEqual(Wizard.view(opened.wizard, ctx()).links, [{ label: "💬 Open site", url: "https://t.me/c/1/20" }])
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
    const nf = Wizard.press(Wizard.press(Wizard.start("zzzzzz", 0), "new", ctx()).wizard, "nf", ctx()).wizard
    const w = Wizard.typed(nf, "x".repeat(200), ctx()).wizard
    for (const action of Wizard.view(w, ctx()).actions) {
      assert.isAtMost(Buffer.byteLength(action.id), 64)
      assert.isAtMost([...action.label].length, Wizard.maxLabel)
    }
  })
})

describe("folder root (the `folders` setting)", () => {
  const inRoot = (now = 0): Wizard.Context => ({ ...ctx(now), root: join(home, "api") })

  it("the picker starts at the root, Use works there, Up never goes above it", () => {
    let wizard = Wizard.start("r", 0)
    wizard = Wizard.press(wizard, "new", inRoot()).wizard
    assert.deepStrictEqual(wizard.step, { kind: "folder", dir: join(home, "api"), page: 0, entries: [join(home, "api", "src")] })
    const shown = Wizard.view(wizard, inRoot()).actions.map((a) => a.id.split(":")[2])
    assert.include(shown, "use")
    assert.notInclude(shown, "up")
    assert.strictEqual(Wizard.press(wizard, "up", inRoot()).wizard, wizard)
    wizard = Wizard.press(wizard, "o0", inRoot()).wizard
    assert.include(Wizard.view(wizard, inRoot()).actions.map((a) => a.id.split(":")[2]), "up")
    assert.strictEqual((Wizard.press(wizard, "up", inRoot()).wizard.step as any).dir, join(home, "api"))
    // Use at the root is the root, never home.
    assert.strictEqual((Wizard.press(Wizard.press(wizard, "up", inRoot()).wizard, "use", inRoot()).wizard.step as any).folder, join(home, "api"))
  })

  it("🆕 New folder… makes <root>/<typed>", () => {
    let wizard = Wizard.press(Wizard.start("r", 0), "new", inRoot()).wizard
    wizard = Wizard.press(wizard, "nf", inRoot()).wizard
    assert.include(Wizard.view(wizard, inRoot()).text, "new folder in `~/api`")
    const named = Wizard.typed(wizard, "lib", inRoot())
    assert.deepStrictEqual([named.wizard.step.kind, (named.wizard.step as any).folder], ["name", join(home, "api", "lib")])
  })

  it("a root outside home (or gone) falls back to home", () => {
    assert.strictEqual(Wizard.newFolderIn(home, outside), home)
    assert.strictEqual(Wizard.newFolderIn(home, join(home, "nope")), home)
  })
})

describe("wizard with several agents", () => {
  const several = { ...ctx(), agents: [{ name: "claude", emoji: "✳️" }, { name: "codex", emoji: "🌀" }] }
  it("a button for each other agent, for a new tab and a new space", () => {
    const tab = Wizard.start("a", 0, { tabs: "19" })
    assert.deepStrictEqual(Wizard.view(tab, several).actions.map((a) => a.label).slice(0, 2), ["➕ New tab", "➕ New 🌀 codex tab"])
    assert.deepStrictEqual(Wizard.press(tab, "tnew1", several).effect, { kind: "newTab", topic: "19", agent: "codex" })
    assert.deepStrictEqual(Wizard.press(tab, "tnew", several).effect, { kind: "newTab", topic: "19" })
    assert.isUndefined(Wizard.press(tab, "tnew7", several).effect)
    const named = { ...Wizard.start("b", 0), step: { kind: "name", folder: join(home, "api"), make: false, suggested: "api" } } as Wizard.Wizard
    assert.deepStrictEqual(Wizard.press(named, "un1", several).effect, { kind: "create", name: "api", folder: join(home, "api"), make: false, agent: "codex" })
  })
})
