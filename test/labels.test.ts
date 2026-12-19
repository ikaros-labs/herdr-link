import { assert, describe, it } from "@effect/vitest"
import { tabTopicName } from "../src/adapters/telegram/Topics.ts"
import { cleanTitle, isAutoName, isGenericTitle, Renames, tabLabel } from "../src/bridge/Labels.ts"

const agents = { claude: { emoji: "✳️" }, grok: { emoji: "⚪" } }

describe("tab labels", () => {
  it("strips Claude Code's status glyphs and spinners", () => {
    assert.strictEqual(cleanTitle("✳ Tend missing resource types"), "Tend missing resource types")
    assert.strictEqual(cleanTitle("⠂ Fix the bug"), "Fix the bug")
    assert.strictEqual(cleanTitle("⠐  Fix   the bug "), "Fix the bug")
    assert.strictEqual(cleanTitle("✻ Done"), "Done")
    assert.strictEqual(cleanTitle("· Spinner thing"), "Spinner thing")
    assert.strictEqual(cleanTitle("✢✶ x"), "x")
    assert.strictEqual(cleanTitle("Тестовое голосовое сообщение"), "Тестовое голосовое сообщение")
    assert.strictEqual(cleanTitle("⠂"), "")
  })

  it("skips titles that name nothing", () => {
    for (const title of ["", "Claude Code", "claude", "grok", "zsh", "bash", "~/herdr-link", "/home/me/x", "me@box: ~/x", "me@box"]) {
      assert.isTrue(isGenericTitle(title, { agents: ["claude", "grok"] }), title)
    }
    assert.isTrue(isGenericTitle("vim", { program: "vim" }))
    assert.isTrue(isGenericTitle("api", { cwd: "/p/api" }))
    assert.isFalse(isGenericTitle("Repo public-readiness audit", { agents: ["claude"], cwd: "/p/api" }))
  })

  it("tells names the bridge made up from names given in herdr", () => {
    for (const name of ["", "2", "✳️2", "✳2", "claude", "✳️claude", "✳️ claude", "new", "⚪ new", "Grok"]) {
      assert.isTrue(isAutoName(name, agents), name)
    }
    for (const name of ["graph-lab-draft", "✳️fix", "api", "2fa"]) assert.isFalse(isAutoName(name, agents), name)
  })

  it("prefers a given name, then the terminal's name, then its title, then its place", () => {
    const terminal = { name: null, title: "✳ Tend missing resource types", cwd: "/p/tend", program: "claude" }
    assert.deepStrictEqual(tabLabel({ tabName: "", fallback: "2", agents, terminal }), {
      label: "Tend missing resource types",
      explicit: false
    })
    assert.deepStrictEqual(tabLabel({ tabName: "api-fix", fallback: "api-fix", agents, terminal }), { label: "api-fix", explicit: true })
    assert.deepStrictEqual(tabLabel({ tabName: "claude", fallback: "claude", agents, terminal }), {
      label: "Tend missing resource types",
      explicit: false
    })
    assert.deepStrictEqual(
      tabLabel({ tabName: "", fallback: "1", agents, terminal: { ...terminal, name: "graph-lab-draft" } }),
      { label: "graph-lab-draft", explicit: true }
    )
    assert.deepStrictEqual(tabLabel({ tabName: "", fallback: "2", agents, terminal: { ...terminal, title: "✳ Claude Code" } }), {
      label: "2",
      explicit: false
    })
    assert.deepStrictEqual(tabLabel({ tabName: "claude", fallback: "claude", agents, terminal: { ...terminal, title: "" } }), {
      label: "claude",
      explicit: false
    })
    assert.deepStrictEqual(tabLabel({ tabName: "", fallback: "3", agents }), { label: "3", explicit: false })
  })

  it("truncates a topic name to Telegram's 128 characters with …", () => {
    const name = tabTopicName("tend", `✳️ ${"word ".repeat(40)}`)
    assert.strictEqual(name.length, 128)
    assert.isTrue(name.startsWith("tend · ✳️ word word"))
    assert.isTrue(name.endsWith("…"))
    assert.strictEqual(tabTopicName("tend", "✳️ Tend missing resource types"), "tend · ✳️ Tend missing resource types")
  })
})

describe("renames", () => {
  const window = 10 * 60_000

  it("a burst of titles: one rename now, the latest after the window", () => {
    const r = new Renames(window)
    assert.deepStrictEqual(r.decide("k", "2", false, 0), { name: "2" })
    assert.deepStrictEqual(r.decide("k", "2", false, 1_000), { name: "2" }, "unchanged: nothing")
    assert.deepStrictEqual(r.decide("k", "A", false, 2_000), { name: "2", due: window })
    assert.deepStrictEqual(r.decide("k", "B", false, 3_000), { name: "2", due: window })
    assert.deepStrictEqual(r.decide("k", "C", false, window), { name: "C" })
    assert.deepStrictEqual(r.decide("k", "D", false, window + 1), { name: "C", due: 2 * window })
  })

  it("a thread just made may take its first title at once, then waits", () => {
    const r = new Renames(window)
    r.created("k", "claude")
    assert.strictEqual(r.nextAt("k"), Number.NEGATIVE_INFINITY)
    assert.deepStrictEqual(r.decide("k", "claude", false, 5), { name: "claude" })
    assert.deepStrictEqual(r.decide("k", "Fix it", false, 10), { name: "Fix it" })
    assert.deepStrictEqual(r.decide("k", "Other", false, 20), { name: "Fix it", due: 10 + window })
    assert.strictEqual(r.nextAt("k"), 10 + window)
  })

  it("an explicit name goes at once and starts a new window", () => {
    const r = new Renames(window)
    r.decide("k", "A", false, 0)
    assert.deepStrictEqual(r.decide("k", "api-fix", true, 1_000), { name: "api-fix" })
    assert.deepStrictEqual(r.decide("k", "B", false, 2_000), { name: "api-fix", due: 1_000 + window })
  })
})
