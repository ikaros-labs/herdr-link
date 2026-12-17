import { assert, describe, it } from "@effect/vitest"
import { menu, parseCommand, toHtml } from "../src/adapters/telegram/Text.ts"
import { isTab, labelled, topicOf, Topics } from "../src/adapters/telegram/Topics.ts"
import type { CommandSpec } from "../src/protocol/Chat.ts"

describe("toHtml", () => {
  it("escapes HTML and keeps code verbatim", () => {
    assert.strictEqual(toHtml("a < b & \"c\""), "a &lt; b &amp; &quot;c&quot;")
    assert.strictEqual(toHtml("run `ls **x**` now"), "run <code>ls **x**</code> now")
    assert.strictEqual(toHtml("```ts\nconst a = 1 < 2\n```"), "<pre><code class=\"language-ts\">const a = 1 &lt; 2</code></pre>")
    assert.strictEqual(toHtml("```\nplain\n```"), "<pre>plain</pre>")
    assert.strictEqual(toHtml("```inline```"), "<pre>inline</pre>")
  })

  it("converts bold, italics, strike-through, links, headings and quotes", () => {
    assert.strictEqual(toHtml("**bold** and *it* and _it_ ~~gone~~"), "<b>bold</b> and <i>it</i> and <i>it</i> <s>gone</s>")
    assert.strictEqual(toHtml("[docs](https://x.dev/a?b=1&c=2)"), "<a href=\"https://x.dev/a?b=1&amp;c=2\">docs</a>")
    assert.strictEqual(toHtml("## Title\ntext"), "<b>Title</b>\ntext")
    assert.strictEqual(toHtml("> one\n> two\nafter"), "<blockquote>one\ntwo</blockquote>\nafter")
  })

  it("leaves snake_case, globs and arithmetic alone", () => {
    assert.strictEqual(toHtml("my_var_name and 2*3*4 and *.ts"), "my_var_name and 2*3*4 and *.ts")
  })
})

const specs: ReadonlyArray<CommandSpec> = [
  { name: "status", description: "What every agent is doing", options: [] },
  {
    name: "space new",
    description: "Make a herdr space",
    options: [
      { name: "name", description: "n", type: "string", required: true },
      { name: "folder", description: "f", type: "string", required: true },
      { name: "agent", description: "a", type: "string", required: false, choices: ["claude", "grok"] },
      { name: "task", description: "t", type: "string", required: false }
    ]
  }
]

describe("parseCommand", () => {
  it("reads positional arguments, choices only when they match, the rest as the last text", () => {
    assert.deepStrictEqual(parseCommand("/space new api ~/p claude fix the login", specs, "bot"), {
      _tag: "command",
      command: "space new",
      args: { name: "api", folder: "~/p", agent: "claude", task: "fix the login" }
    })
    assert.deepStrictEqual(parseCommand("/space new \"my api\" ~/p fix it", specs, "bot"), {
      _tag: "command",
      command: "space new",
      args: { name: "my api", folder: "~/p", task: "fix it" }
    })
    assert.deepStrictEqual(parseCommand("/status@Bot", specs, "bot"), { _tag: "command", command: "status", args: {} })
  })

  it("answers with usage when arguments are missing, and skips other bots' commands", () => {
    assert.deepStrictEqual(parseCommand("/space new api", specs, "bot"), {
      _tag: "usage",
      text: "/space new <name> <folder> [agent] [task]"
    })
    assert.deepStrictEqual(parseCommand("/space", specs, "bot"), { _tag: "usage", text: "/space new <name> <folder> [agent] [task]" })
    assert.deepStrictEqual(parseCommand("/status@other_bot", specs, "bot"), { _tag: "unknown" })
    assert.deepStrictEqual(parseCommand("/start", specs, "bot"), { _tag: "unknown" })
  })

  it("lists top-level commands for the menu", () => {
    assert.deepStrictEqual(menu(specs), [
      { command: "status", description: "What every agent is doing" },
      { command: "space", description: "space new <name> <folder> [agent] [task]: Make a herdr space" }
    ])
  })
})

describe("Topics (one topic per space)", () => {
  it("keeps tab threads inside their topic, even when learnt again after a restart", () => {
    const topics = new Topics()
    const a = topics.add("10", "✳️1", 1000)
    assert.isTrue(isTab(a))
    assert.strictEqual(topicOf(a), "10")
    const restarted = new Topics()
    restarted.set(a, "✳️main")
    assert.deepStrictEqual(restarted.in("10").map(([id, tab]) => [id, tab.label]), [[a, "✳️main"]])
    assert.isFalse(isTab("10"))
  })

  it("routes to the replied-to tab, then the last addressed one, else the most active one", () => {
    const topics = new Topics()
    assert.isUndefined(topics.route("10"))
    const one = topics.add("10", "✳️1")
    const other = topics.add("20", "✳️x")
    assert.strictEqual(topics.route("10"), one) // the only tab
    const two = topics.add("10", "✳️2")
    topics.spoke("m1", one, 1)
    topics.status(two, "working", 5)
    assert.strictEqual(topics.route("10"), two) // most recently active
    assert.strictEqual(topics.route("10", "m1"), one) // a reply picks its tab…
    topics.status(two, "working", 9)
    assert.strictEqual(topics.route("10"), one) // …and stays addressed
    topics.spoke("m2", other)
    assert.strictEqual(topics.route("10", "m2"), one) // a message of another topic picks nothing here
    topics.forget(one)
    assert.strictEqual(topics.route("10"), two)
    topics.forgetTopic("10")
    assert.deepStrictEqual(topics.in("10"), [])
  })

  it("labels a tab's messages", () => {
    assert.strictEqual(toHtml(labelled("✳️fix", "✅ Done")), "<b>✳️fix</b> · ✅ Done")
  })
})
