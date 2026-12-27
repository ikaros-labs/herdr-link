import { assert, describe, it } from "@effect/vitest"
import * as Codex from "../src/bridge/Codex.ts"
import { pickSteps, needsReview, takesWords } from "../src/bridge/Questions.ts"

const projects = ["tend-workspace"]
const name = (title: string, names = projects) => Codex.threadName(title, names)

describe("Codex titles", () => {
  it("is the thread name: no spinner, no project, no blocked prefix", () => {
    assert.strictEqual(name("Audit tend config declarativity | tend-workspace"), "Audit tend config declarativity")
    assert.strictEqual(name("⠹ Audit tend config | tend-workspace"), "Audit tend config")
    assert.strictEqual(name("[ ! ] Action Required | Audit tend config | tend-workspace"), "Audit tend config")
    assert.strictEqual(name("[ . ] Action Required | Audit tend config | tend-workspace"), "Audit tend config")
  })

  it("a project name cut at 24 characters is still the project", () => {
    const long = "a-rather-long-project-name-here"
    assert.strictEqual(Codex.cutProject(long), "a-rather-long-project...")
    assert.strictEqual(name(`Fix it | ${Codex.cutProject(long)}`, [long]), "Fix it")
  })

  it("only the project is cut: a thread name keeps its own ` | `", () => {
    assert.strictEqual(name("grep foo | sort | tend-workspace"), "grep foo | sort")
    assert.strictEqual(name("grep foo | sort"), "grep foo | sort")
    assert.strictEqual(name("Fix it | other"), "Fix it | other")
  })

  it("no thread name yet: undefined", () => {
    assert.isUndefined(name("tend-workspace"))
    assert.isUndefined(name("⠙ tend-workspace"))
    assert.isUndefined(name("[ ! ] Action Required | tend-workspace"))
    assert.isUndefined(name("[ ! ] Action Required"))
    assert.isUndefined(name(""))
  })

  it("the project is the git root's name, not the folder's", () => {
    const git = (path: string) => path === "/home/me/repo/.git"
    assert.deepStrictEqual(Codex.projectNames("/home/me/repo/packages/api", git), ["repo", "api"])
    assert.deepStrictEqual(Codex.projectNames("/home/me/api", () => false), ["api"])
  })
})

/** Approval prompts as Codex 0.180.0 draws them. */
const approvalScreen = `
  Would you like to run the following command?

  Reason: Create the requested file outside the workspace?

  $ touch /home/me/probe

› 1. Yes, proceed (y)
  2. Yes, and don't ask again for commands that start with \`touch
     /home/me/probe\` (p)
  3. No, and tell Codex what to do differently (esc)

  Press enter to confirm or esc to cancel
`

describe("Codex screens", () => {
  it("an approval's text and the keys it names", () => {
    assert.deepStrictEqual(Codex.approval(approvalScreen), {
      text: "Would you like to run the following command?\nReason: Create the requested file outside the workspace?\n```\n$ touch /home/me/probe\n```",
      allow: "y",
      always: "p",
      deny: "esc"
    })
    assert.isUndefined(Codex.approval("• Working\n\n› Ask Codex to do anything\n  ? for shortcuts"))
    // An answered one further up is not an open one.
    assert.isUndefined(Codex.approval(`${approvalScreen}\n• Done\n\n› Ask Codex to do anything\n  gpt · ~/x\n  ? for shortcuts`))
  })

  it("a choice that is not a plain yes is never the Allow button", () => {
    const strict = approvalScreen.replace("Yes, proceed (y)", "Yes, for this session (a)")
    assert.isUndefined(Codex.approval(strict))
  })

  it("tells a prompt and a reply on screen, wrapped and rendered", () => {
    const screen = "› Please list the files\n  • first one\n  and then sum\n  marise them\n\n• I looked at **all** of the files here.\n"
    assert.isTrue(Codex.showsPrompt(screen, "Please list the files\n- first one\nand then summarise them"))
    assert.isFalse(Codex.showsPrompt(screen, "Please delete the files"))
    assert.isTrue(Codex.showsPrompt("› go on\n", "go on"))
    assert.isFalse(Codex.showsPrompt("• I will go on\n", "go on"))
    assert.isTrue(Codex.showsReply(screen, "I looked at all of the files here."))
    assert.isFalse(Codex.showsReply(screen, "here"))
  })

  it("knows a dialog in place of the composer", () => {
    assert.strictEqual(Codex.openDialog("Implement this plan?\n› 1. Yes, implement this plan\n  2. No\n  Press enter to confirm or esc to go back"), "plan")
    assert.strictEqual(Codex.openDialog("Pick a model\n› 1. a\n  Press enter to select"), "other")
    assert.isUndefined(Codex.openDialog("› Ask Codex to do anything\n  ? for shortcuts"))
  })

  it("its question form: digits, no review, own words close it", () => {
    const question = { question: "Colour?", multiSelect: false, direct: true, options: [{ label: "Red" }, { label: "Green" }] } as const
    assert.isFalse(needsReview([question, question]))
    assert.isFalse(takesWords(question))
    assert.deepStrictEqual(pickSteps(question, 1), [["2"]])
  })
})
