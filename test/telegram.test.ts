import { assert, describe, it } from "@effect/vitest"
import { allSpecs, helpText, menuOf } from "../src/adapters/telegram/Help.ts"
import { buttonRows, menu, parseCommand, toHtml, usage, withoutBotName } from "../src/adapters/telegram/Text.ts"
import { specs as commandSpecs } from "../src/bridge/Commands.ts"
import { exitPlan, isTab, labelled, ownCommand, topicOf, Topics } from "../src/adapters/telegram/Topics.ts"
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

describe("/exit and the adapter's own commands", () => {
  it("knows its own commands, with or without the bot's name, and leaves the rest alone", () => {
    assert.deepStrictEqual(ownCommand("/exit", "herdr_bot"), { name: "exit", sub: "", rest: "" })
    assert.deepStrictEqual(ownCommand("/exit@Herdr_Bot", "herdr_bot"), { name: "exit", sub: "", rest: "" })
    assert.isUndefined(ownCommand("/exit@other_bot", "herdr_bot"))
    assert.deepStrictEqual(ownCommand("/tab new fix the login", "herdr_bot"), { name: "tab", sub: "new", rest: "fix the login" })
    assert.deepStrictEqual(ownCommand("/tabs@herdr_bot", "herdr_bot"), { name: "tabs", sub: "", rest: "" })
    assert.isUndefined(ownCommand("/exits", "herdr_bot"))
    assert.isUndefined(ownCommand("/space@herdr_bot new api", "herdr_bot"))
  })

  it("closes a space of one tab at once, asks with the tabs listed for more, and hints outside a space", () => {
    const topics = new Topics()
    assert.deepStrictEqual(exitPlan(topics, undefined), { _tag: "hint" }) // General or the DM
    assert.deepStrictEqual(exitPlan(topics, "10"), { _tag: "hint" }) // not a space's topic
    topics.rooms.set("10", "api")
    assert.deepStrictEqual(exitPlan(topics, "10"), { _tag: "close", name: "api" })
    topics.add("10", "✳️1")
    assert.deepStrictEqual(exitPlan(topics, "10"), { _tag: "close", name: "api" })
    topics.add("10", "✳️review")
    assert.deepStrictEqual(exitPlan(topics, "10"), { _tag: "confirm", name: "api", labels: ["✳️1", "✳️review"] })
  })
})

describe("commands in the group", () => {
  it("parses /space@bot in the group like /space", () => {
    assert.deepStrictEqual(parseCommand("/space@herdr_bot new api ~/p", specs, "herdr_bot"), {
      _tag: "command",
      command: "space new",
      args: { name: "api", folder: "~/p" }
    })
    assert.deepStrictEqual(parseCommand("/space@other_bot new api ~/p", specs, "herdr_bot"), { _tag: "unknown" })
  })
})

describe("/help and the / menu", () => {
  const bridge = commandSpecs({ claude: { template: "claude", emoji: "✳️" } })
  const html = (text: string) => toHtml(text)

  it("leads with the topic's commands inside a space's topic, with making a space elsewhere", () => {
    const topic = helpText(bridge, "topic").split("\n")
    const elsewhere = helpText(bridge, "elsewhere").split("\n")
    assert.strictEqual(topic[0], "**This topic is a space**: /tab alone gives buttons")
    assert.strictEqual(topic[1], "`/tab new [name] [task]` — open another Claude tab in this space, e.g. `/tab new review check the README`")
    assert.strictEqual(elsewhere[0], "**Spaces**: just send /space for buttons: make one (folder, then name, then 💬 Open), close one, list them")
    assert.include(elsewhere[1]!, "new topic in the group = a new space")
    assert.include(elsewhere[1]!, "`~/<name>` (made if missing)")
    for (const lines of [topic, elsewhere]) {
      assert.isAtMost(lines.length, 25)
      const text = lines.join("\n")
      assert.include(text, "`/space new <name> [folder] [agent] [task]` — make a herdr space, e.g. `/space new api ~/Projects/api claude fix the login`")
      assert.include(text, "Swipe-reply to a tab's message → that tab")
      assert.include(text, "the tab you last replied to, else the most recently active one")
      assert.include(text, "Allow / Allow always / Deny")
    }
  })

  it("covers every command of the menu, from the same list (no drift)", () => {
    const text = helpText(bridge, "topic")
    for (const spec of allSpecs(bridge)) assert.include(text, `\`${usage(spec)}\``)
    const menu = menuOf(bridge)
    assert.deepStrictEqual(menu.map((m) => m.command), ["screen", "status", "space", "tab", "tabs", "exit", "help"])
    for (const entry of menu) {
      assert.match(entry.command, /^[a-z0-9_]{1,32}$/)
      assert.isAtMost(entry.description.length, 256)
      assert.include(text, `/${entry.command}`)
    }
  })

  it("is Telegram-safe HTML: escaped, only bold and code, tags balanced", () => {
    for (const where of ["topic", "elsewhere"] as const) {
      const out = html(helpText(bridge, where))
      assert.include(out, "<code>~/&lt;name&gt;</code>")
      assert.notMatch(out.replace(/<\/?(b|code)>/g, ""), /[<>]/)
      assert.strictEqual((out.match(/<b>/g) ?? []).length, (out.match(/<\/b>/g) ?? []).length)
      assert.strictEqual((out.match(/<code>/g) ?? []).length, (out.match(/<\/code>/g) ?? []).length)
    }
  })

  it("is one of the adapter's own commands, with or without the bot's name", () => {
    assert.deepStrictEqual(ownCommand("/help@herdr_bot", "herdr_bot"), { name: "help", sub: "", rest: "" })
    assert.isUndefined(ownCommand("/helpme", "herdr_bot"))
  })
})

describe("buttons and @bot", () => {
  it("one button per row; two short ones share a row", () => {
    const rows = (labels: Array<string>) => buttonRows(labels, (l) => l)
    assert.deepStrictEqual(rows(["➕ New space", "✖️ Close a space", "📋 List", "Cancel"]), [["➕ New space"], ["✖️ Close a space"], ["📋 List", "Cancel"]])
    assert.deepStrictEqual(rows(["🆕 New folder…", "📁 api", "📁 web", "📁 docs", "◀", "▶", "✅ Use this folder", "⬆ Up", "Cancel"]), [
      ["🆕 New folder…"], ["📁 api", "📁 web"], ["📁 docs", "◀"], ["▶"], ["✅ Use this folder"], ["⬆ Up", "Cancel"]
    ])
    assert.deepStrictEqual(rows(["Close it", "⬅ Back"]), [["Close it", "⬅ Back"]])
    assert.deepStrictEqual(rows(["Allow", "Allow always", "Deny"]), [["Allow"], ["Allow always"], ["Deny"]])
  })

  it("every command behaves the same with this bot's name, and one for another bot is not ours", () => {
    for (const command of ["/space", "/space new api ~/p", "/tab", "/tab new x fix it", "/tab close", "/tabs", "/exit", "/help", "/screen", "/status", "/compact"]) {
      const [head, ...rest] = command.split(" ")
      assert.strictEqual(withoutBotName([`${head}@Herdr_Bot`, ...rest].join(" "), "herdr_bot"), command)
      assert.strictEqual(withoutBotName(command, "herdr_bot"), command)
    }
    assert.isUndefined(withoutBotName("/space@other_bot", "herdr_bot"))
    assert.strictEqual(withoutBotName("plain text @herdr_bot", "herdr_bot"), "plain text @herdr_bot")
  })
})
