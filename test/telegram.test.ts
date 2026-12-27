import { assert, describe, it } from "@effect/vitest"
import { allSpecs, helpText, menuOf } from "../src/adapters/telegram/Help.ts"
import { agentFor, buttonRows, menu, parseCommand, richLabelled, richMarkdown, splitRich, toHtml, usage, withoutBotName } from "../src/adapters/telegram/Text.ts"
import { specs as commandSpecs } from "../src/bridge/Commands.ts"
import {
  exitHint,
  exitPlan,
  isOwnTopic,
  isSpaceRoom,
  isTab,
  labelled,
  maxTopicName,
  ownCommand,
  tabTopicName,
  topicOf,
  Topics
} from "../src/adapters/telegram/Topics.ts"
import type { CommandSpec } from "../src/protocol/Chat.ts"

describe("toHtml", () => {
  it("escapes HTML and keeps code verbatim", () => {
    assert.strictEqual(toHtml("a < b & \"c\""), "a &lt; b &amp; &quot;c&quot;")
    assert.strictEqual(toHtml("run `ls **x**` now"), "run <code>ls **x**</code> now")
    assert.strictEqual(toHtml("```ts\nconst a = 1 < 2\n```"), "<pre><code class=\"language-ts\">const a = 1 &lt; 2</code></pre>")
    // A longer fence holds ``` and tags verbatim (a desk prompt).
    assert.strictEqual(toHtml("**🖥 you** ·\n````\na ```b``` <kbd> \\n\n````"), "<b>🖥 you</b> ·\n<pre>a ```b``` &lt;kbd&gt; \\n</pre>")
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
    assert.deepStrictEqual(exitPlan(topics, "10"), { _tag: "close", room: "10", name: "api" })
    topics.add("10", "✳️1")
    assert.deepStrictEqual(exitPlan(topics, "10"), { _tag: "close", room: "10", name: "api" })
    topics.add("10", "✳️review")
    assert.deepStrictEqual(exitPlan(topics, "10", "space"), { _tag: "confirm", room: "10", name: "api", labels: ["✳️1", "✳️review"] })
  })
})

describe("Topics (one topic per tab)", () => {
  it("names a tab's topic after its space and tab, cut to Telegram's 128 characters", () => {
    assert.strictEqual(tabTopicName("api", "✳️fix"), "api · ✳️fix")
    const long = tabTopicName("a".repeat(100), `✳️${"b".repeat(60)}`)
    assert.isAtMost(long.length, maxTopicName)
    assert.isTrue(long.startsWith(`${"a".repeat(100)} · ✳️b`))
    assert.isTrue(long.endsWith("…"))
    // Never half an emoji.
    const emoji = tabTopicName("a".repeat(124), "🐱🐱🐱")
    assert.isAtMost(emoji.length, maxTopicName)
    assert.notMatch(emoji, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
  })

  it("tells a space without a topic, a topic of ours and General apart", () => {
    const topics = new Topics()
    const room = topics.newSpace("api", 1000)
    assert.isTrue(isSpaceRoom(room))
    assert.isFalse(isSpaceRoom("123"))
    assert.isFalse(isSpaceRoom("123:abc"))
    assert.isTrue(isOwnTopic("123"))
    assert.isFalse(isOwnTopic("1")) // General
    assert.isFalse(isOwnTopic(room))
    assert.isFalse(isOwnTopic("123:abc"))
    assert.strictEqual(topics.spaces.get(room), "api")
  })

  it("never lets the archive's cleanup reach General: the archive room has no topic, and General is not ours", () => {
    // closed = delete: the bridge sends thread.delete for archived topics and room.delete for the
    // archive room; both act only on isOwnTopic ids.
    const topics = new Topics()
    const archive = topics.newSpace("📦 archive")
    assert.isTrue(isSpaceRoom(archive))
    assert.isFalse(isOwnTopic(archive))
    for (const general of ["1", "", "General"]) assert.isFalse(isOwnTopic(general))
  })

  it("maps each topic to its tab, a space's open tabs, and keeps an archived one out", () => {
    const topics = new Topics()
    const api = topics.newSpace("api")
    const web = topics.newSpace("web")
    topics.tabTopics.set("11", { room: api, label: "✳️1" })
    topics.tabTopics.set("12", { room: api, label: "✳️review" })
    topics.tabTopics.set("21", { room: web, label: "✳️ui" })
    assert.deepStrictEqual(topics.tabsIn(api).map(([topic]) => topic), ["11", "12"])
    topics.status("12", "working")
    assert.strictEqual(topics.tabTopic("12")?.state, "working")
    topics.tabTopics.get("11")!.archived = true
    assert.isUndefined(topics.tabTopic("11"))
    assert.deepStrictEqual(topics.tabsIn(api).map(([topic]) => topic), ["12"])
  })

  it("/exit in a tab's topic closes its space, after a confirm with 2+ tabs", () => {
    const topics = new Topics()
    const api = topics.newSpace("api")
    topics.tabTopics.set("11", { room: api, label: "✳️1" })
    assert.deepStrictEqual(exitPlan(topics, "11", "tab"), { _tag: "close", room: api, name: "api" })
    topics.tabTopics.set("12", { room: api, label: "✳️review" })
    assert.deepStrictEqual(exitPlan(topics, "12", "tab"), { _tag: "confirm", room: api, name: "api", labels: ["✳️1", "✳️review"] })
    assert.deepStrictEqual(exitPlan(topics, "99", "tab"), { _tag: "hint" })
    assert.include(exitHint("tab"), "tab's topic")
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
    assert.strictEqual(topic[1], "`/tab new [name] [task]` — open another agent tab in this space (start with an agent's name to pick it), e.g. `/tab new review check the README`")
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
      assert.include(text, "`//exit`, `//help`: send the command to the agent instead of the bot")
      assert.include(text, "`/mode [mode]`")
    }
  })

  it("explains a topic per tab: the topic is the tab, General takes tasks", () => {
    const topic = helpText(bridge, "topic", "tab").split("\n")
    const elsewhere = helpText(bridge, "elsewhere", "tab")
    assert.strictEqual(topic[0], "**This topic is a tab**: everything you write here goes to its agent")
    assert.include(elsewhere, "A message in General = a task")
    assert.include(elsewhere, "A new topic in the group: pick its space")
    assert.notInclude(elsewhere, "Swipe-reply")
    for (const text of [topic.join("\n"), elsewhere]) {
      assert.include(text, "`topics`")
      for (const spec of allSpecs(bridge)) assert.include(text, `\`${usage(spec)}\``)
      const out = toHtml(text)
      assert.notMatch(out.replace(/<\/?(b|code)>/g, ""), /[<>]/)
    }
  })

  it("covers every command of the menu, from the same list (no drift)", () => {
    const text = helpText(bridge, "topic")
    for (const spec of allSpecs(bridge)) assert.include(text, `\`${usage(spec)}\``)
    const menu = menuOf(bridge)
    assert.deepStrictEqual(menu.map((m) => m.command), ["screen", "mode", "status", "space", "tab", "tabs", "exit", "settings", "help"])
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
    assert.deepStrictEqual(ownCommand("/settings", "herdr_bot"), { name: "settings", sub: "", rest: "" })
    assert.isUndefined(ownCommand("/mode", "herdr_bot")) // the bridge's: it reads the tab's screen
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

describe("rich messages", () => {
  it("passes the agent's Markdown through: headings, tables, task lists, footnotes, code, kept tags", () => {
    const md = [
      "# Release check",
      "",
      "| Step | State |",
      "|:-----|:-----:|",
      "| build | ✅ |",
      "",
      "- [x] typecheck",
      "- [ ] fix the login test",
      "",
      "==Important== see the note[^1], <u>this</u>, H<sub>2</sub>O, <tg-spoiler>secret</tg-spoiler>.",
      "",
      "<details><summary>More</summary>",
      "",
      "inside",
      "",
      "</details>",
      "",
      "```ts",
      "const a: Array<string> = [] // <kbd>x</kbd> stays",
      "```",
      "",
      "[^1]: A footnote. See <https://example.com> or <me@example.com>."
    ].join("\n")
    assert.strictEqual(richMarkdown(md), md)
  })

  it("makes raw HTML Telegram would drop show instead: <kbd> as code, <br>, other tags escaped", () => {
    assert.strictEqual(richMarkdown("Press <kbd>Ctrl</kbd>+<kbd>C</kbd>."), "Press `Ctrl`+`C`.")
    assert.strictEqual(richMarkdown("one<br>two"), "one\\\ntwo")
    assert.strictEqual(richMarkdown("| a<br/>b | c |"), "| a b | c |")
    assert.strictEqual(richMarkdown("returns Promise<T> or <div class=\"x\">"), "returns Promise\\<T> or \\<div class=\"x\">")
    assert.strictEqual(richMarkdown("<!-- note --> and </span>"), "\\<!-- note --> and \\</span>")
    assert.strictEqual(richMarkdown("a < b and c > d"), "a < b and c > d")
    // Not inside code: spans and fences stay as written.
    assert.strictEqual(richMarkdown("`<div>` and ``<kbd>x</kbd>``"), "`<div>` and ``<kbd>x</kbd>``")
    assert.strictEqual(richMarkdown("~~~html\n<div><kbd>x</kbd></div>\n~~~\n<div>"), "~~~html\n<div><kbd>x</kbd></div>\n~~~\n\\<div>")
  })

  it("puts the tab's label on its own first paragraph, so a leading heading stays a heading", () => {
    assert.strictEqual(richLabelled("✳️1", "# Done\n\nAll green."), "**✳️1** ·\n\n# Done\n\nAll green.")
    assert.strictEqual(richLabelled("✳️1", ""), "")
  })

  it("splits only past the rich limits, on block boundaries, never inside a table or a fence", () => {
    const short = "# a\n\n| x | y |\n|---|---|\n| 1 | 2 |"
    assert.deepStrictEqual(splitRich(short), [short])
    // By characters: paragraphs packed up to the limit.
    const para = "word ".repeat(39).trim() // 194 chars
    const parts = splitRich(Array.from({ length: 10 }, () => para).join("\n\n"), 600)
    assert.isAbove(parts.length, 1)
    for (const part of parts) {
      assert.isAtMost([...part].length, 600)
      assert.notMatch(part, /^\n|\n$/)
    }
    assert.strictEqual(parts.join("\n\n"), Array.from({ length: 10 }, () => para).join("\n\n"))
    // A heading never ends a message: it starts the next, with its section.
    const sections = Array.from({ length: 12 }, (_, i) => `## Part ${i}\n\n${para}`).join("\n\n")
    const bySection = splitRich(sections, 700)
    assert.isAbove(bySection.length, 2)
    for (const part of bySection) {
      assert.match(part, /^## Part \d+\n\n/)
      assert.match(part, /word$/)
    }
    // A table stays whole.
    const table = ["| a | b |", "|---|---|", ...Array.from({ length: 30 }, (_, i) => `| ${i} | x |`)].join("\n")
    const withTable = splitRich(`${para}\n\n${table}\n\n${para}`, 400)
    assert.isTrue(withTable.some((part) => part.includes(table)))
    // By blocks: 600 list items → parts under the block limit (an item counts 2).
    const list = Array.from({ length: 600 }, (_, i) => `- item ${i}`).join("\n\n")
    const byBlocks = splitRich(list)
    assert.isAbove(byBlocks.length, 1)
    for (const part of byBlocks) assert.isAtMost(part.split("\n\n").length * 2, 480)
  })

  it("cuts a code block too big for one message by lines, its fence closed and reopened", () => {
    const code = "```python\n" + Array.from({ length: 100 }, (_, i) => `print(${i})  # ${"x".repeat(20)}`).join("\n") + "\n```"
    const parts = splitRich(`intro\n\n${code}`, 1000)
    assert.isAbove(parts.length, 2)
    assert.match(parts[0]!, /^intro\n\n```python\n/)
    for (const part of parts) {
      assert.isAtMost([...part].length, 1000)
      assert.match(part, /\n```$/) // every part closes its fence
      assert.strictEqual(part.split("\n").filter((line) => line.startsWith("```")).length, 2)
    }
    for (const part of parts.slice(1)) assert.match(part, /^```python\n/) // and reopens it with the language
    const lines = parts.flatMap((part) => part.split("\n").filter((line) => line.startsWith("print(")))
    assert.deepStrictEqual(lines, Array.from({ length: 100 }, (_, i) => `print(${i})  # ${"x".repeat(20)}`))
  })
})

describe("which agent a new tab gets", () => {
  const claude = { name: "claude", emoji: "✳️" }
  const codex = { name: "codex", emoji: "🌀" }
  it("a leading name or emoji picks it, else the first", () => {
    assert.deepStrictEqual(agentFor([claude, codex], "codex api fix it"), { agent: codex, rest: "api fix it" })
    assert.deepStrictEqual(agentFor([claude, codex], "🌀api"), { agent: codex, rest: "api" })
    assert.deepStrictEqual(agentFor([claude, codex], "✳api"), { agent: claude, rest: "api" })
    assert.deepStrictEqual(agentFor([claude, codex], "api codex"), { agent: claude, rest: "api codex" })
    // With one agent its name is no choice, just a word.
    assert.deepStrictEqual(agentFor([claude], "claude fix"), { agent: claude, rest: "claude fix" })
  })
})
