/**
 * Text helpers of the Telegram adapter: the bridge's Markdown (the Discord
 * subset) as Telegram HTML, and slash command arguments parsed from text.
 */
import type { CommandArgs, CommandSpec } from "../../protocol/Chat.ts"

const escape = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;")

/** Bold, italics, strike-through, spoilers and links in text already escaped. */
const spans = (text: string) =>
  text
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, "<a href=\"$2\">$1</a>")
    .replace(/\*\*([^*\n]+?)\*\*/g, "<b>$1</b>")
    .replace(/__([^_\n]+?)__/g, "<u>$1</u>")
    .replace(/~~([^~\n]+?)~~/g, "<s>$1</s>")
    .replace(/\|\|([^|\n]+?)\|\|/g, "<tg-spoiler>$1</tg-spoiler>")
    .replace(/(^|[^*\w])\*([^*\n]+?)\*(?![*\w])/g, "$1<i>$2</i>")
    .replace(/(^|[^_\w])_([^_\n]+?)_(?![_\w])/g, "$1<i>$2</i>")

/** Headings and Discord's small text as bold / italic lines, `>` lines as a quote. */
const lines = (text: string) => {
  const out: Array<string> = []
  let quote: Array<string> = []
  const flush = () => {
    if (quote.length > 0) out.push(`<blockquote>${quote.join("\n")}</blockquote>`)
    quote = []
  }
  for (const line of text.split("\n")) {
    const quoted = /^&gt; ?(.*)$/.exec(line)
    if (quoted !== null) {
      quote.push(quoted[1]!)
      continue
    }
    flush()
    const heading = /^#{1,3} (.+)$/.exec(line)
    const small = /^-# (.+)$/.exec(line)
    out.push(heading !== null ? `<b>${heading[1]}</b>` : small !== null ? `<i>${small[1]}</i>` : line)
  }
  flush()
  return out.join("\n")
}

/** Text outside code blocks: inline code kept verbatim, the rest formatted. */
const inline = (text: string) => {
  const parts: Array<string> = []
  let last = 0
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    parts.push(spans(escape(text.slice(last, match.index))))
    parts.push(`<code>${escape(match[1]!)}</code>`)
    last = match.index + match[0].length
  }
  parts.push(spans(escape(text.slice(last))))
  return lines(parts.join(""))
}

/**
 * Markdown as Telegram HTML. Anything it gets wrong makes Telegram refuse the
 * message; the adapter then sends the original text plain.
 */
export const toHtml = (markdown: string): string => {
  const out: Array<string> = []
  let last = 0
  // A fence of 3+ backticks closes with the same run (a desk prompt with ``` in it gets a longer one).
  for (const match of markdown.matchAll(/(`{3,})(?:([\w+-]*)\n)?([\s\S]*?)\1(?!`)/g)) {
    out.push(inline(markdown.slice(last, match.index)))
    const lang = match[2] ?? ""
    const code = escape(match[3]!.replace(/\n$/, ""))
    out.push(lang === "" ? `<pre>${code}</pre>` : `<pre><code class="language-${lang}">${code}</code></pre>`)
    last = match.index + match[0].length
  }
  out.push(inline(markdown.slice(last)))
  return out.join("")
}

/** Words of a command line; "double quotes" keep spaces. */
const words = (text: string) => [...text.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!)

export const usage = (spec: CommandSpec) =>
  `/${spec.name} ${spec.options.map((o) => (o.required ? `<${o.name}>` : `[${o.name}]`)).join(" ")}`.trim()

export type Parsed =
  | { readonly _tag: "command"; readonly command: string; readonly args: CommandArgs }
  | { readonly _tag: "usage"; readonly text: string }
  | { readonly _tag: "unknown" }

/**
 * `/space new api ~/Projects/api claude fix the login`: positional
 * arguments in the spec's order. An optional argument with choices is taken
 * only when the word is one of them; the last text argument takes the rest.
 * `/status@herdr_bot` is accepted when `bot` is that name.
 */
export const parseCommand = (text: string, specs: ReadonlyArray<CommandSpec>, bot: string): Parsed => {
  const head = /^\/([a-z0-9_]+)(?:@(\w+))?(?:\s+|$)/i.exec(text)
  if (head === null || (head[2] !== undefined && head[2].toLowerCase() !== bot.toLowerCase())) return { _tag: "unknown" }
  const name = head[1]!.toLowerCase()
  let rest = words(text.slice(head[0].length))
  let spec = specs.find((s) => s.name === `${name} ${rest[0]?.toLowerCase()}`)
  if (spec !== undefined) rest = rest.slice(1)
  else spec = specs.find((s) => s.name === name)
  if (spec === undefined) {
    const subs = specs.filter((s) => s.name.startsWith(`${name} `))
    return subs.length === 0 ? { _tag: "unknown" } : { _tag: "usage", text: subs.map(usage).join("\n") }
  }
  const args: Record<string, string | number | boolean> = {}
  const options = spec.options
  for (const [index, option] of options.entries()) {
    if (rest.length === 0) {
      if (option.required) return { _tag: "usage", text: usage(spec) }
      continue
    }
    const word = rest[0]!
    if (option.choices !== undefined) {
      if (option.choices.includes(word)) {
        args[option.name] = word
        rest = rest.slice(1)
      } else if (option.required) return { _tag: "usage", text: `${usage(spec)}\n${option.name}: one of ${option.choices.join(", ")}` }
      continue
    }
    const last = index === options.length - 1
    if (option.type === "string") {
      args[option.name] = last ? rest.join(" ") : word
      rest = last ? [] : rest.slice(1)
    } else if (option.type === "integer") {
      const value = Number(word)
      if (!Number.isInteger(value)) return { _tag: "usage", text: usage(spec) }
      args[option.name] = value
      rest = rest.slice(1)
    } else {
      args[option.name] = /^(true|yes|on|1)$/i.test(word)
      rest = rest.slice(1)
    }
  }
  return { _tag: "command", command: spec.name, args }
}

/** Top-level commands for Telegram's menu: `space new` shows up as `space`. */
export const menu = (specs: ReadonlyArray<CommandSpec>) => {
  const top = new Map<string, string>()
  for (const spec of specs) {
    const [name, sub] = spec.name.split(" ") as [string, string | undefined]
    const description = sub === undefined ? spec.description : `${usage(spec).slice(1)}: ${spec.description}`
    top.set(name, top.has(name) ? `${top.get(name)}; ${description}` : description)
  }
  return [...top].map(([command, description]) => ({
    command: command.replace(/-/g, "_"),
    description: description.slice(0, 256)
  }))
}

/**
 * The agent a new tab or space is for, and the rest of the words: the first
 * word when it is an agent's name (`codex fix the login`) or starts with its
 * emoji (`🌀api`), else the first agent.
 */
export const agentFor = <A extends { readonly name: string; readonly emoji: string }>(
  agents: ReadonlyArray<A>,
  text: string
): { readonly agent: A | undefined; readonly rest: string } => {
  const plain = (s: string) => s.replaceAll("\uFE0F", "")
  const trimmed = text.trim()
  const byEmoji = agents.find((agent) => agent.emoji !== "" && plain(trimmed).startsWith(plain(agent.emoji)))
  if (byEmoji !== undefined) return { agent: byEmoji, rest: plain(trimmed).slice(plain(byEmoji.emoji).length).trim() }
  const [first = "", ...rest] = trimmed.split(/\s+/)
  const byName = agents.length < 2 ? undefined : agents.find((agent) => agent.name === first.toLowerCase())
  return byName === undefined ? { agent: agents[0], rest: trimmed } : { agent: byName, rest: rest.join(" ") }
}

/** A label short enough to share a row with another (phones cut longer ones in a row of two). */
export const shortLabel = 10

/**
 * Buttons in rows for a phone: one per row, except two short ones in a row
 * (◀ ▶, Skip · Cancel, Close it · Back).
 */
export const buttonRows = <A>(buttons: ReadonlyArray<A>, label: (button: A) => string): Array<Array<A>> => {
  const rows: Array<Array<A>> = []
  const short = (button: A) => [...label(button)].length <= shortLabel
  for (const button of buttons) {
    const last = rows.at(-1)
    if (last !== undefined && last.length === 1 && short(last[0]!) && short(button)) last.push(button)
    else rows.push([button])
  }
  return rows
}

/**
 * A command as if typed without the bot's name: `/screen@this_bot x` →
 * `/screen x` (Telegram adds the name from the `/` menu in groups), so every
 * command behaves the same either way. Undefined for one addressed to another bot.
 */
export const withoutBotName = (text: string, bot: string): string | undefined => {
  const head = /^\/(\w+)@(\w+)/.exec(text.trimStart())
  if (head === null) return text
  if (head[2]!.toLowerCase() !== bot.toLowerCase()) return undefined
  return `/${head[1]}${text.trimStart().slice(head[0].length)}`
}

// Rich messages (Bot API 10.1+): the agent's Markdown goes to Telegram as it is

/** Telegram's limits for one rich message (UTF-16 safe margin under 32768; blocks counted with margin). */
export const richMaxChars = 32000
export const richMaxBlocks = 480

/** The raw HTML tags rich Markdown keeps; Telegram drops any other tag silently (its text too, for `<word>`). */
const richTags = new Set(["u", "ins", "sup", "sub", "tg-spoiler", "details", "summary", "tg-collage", "tg-slideshow"])

/** A fence line: its marker (``` or ~~~, 3+) and what follows. */
const fenceOf = (line: string) => /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)

/** Applies `change` to the text outside fenced code blocks and inline code spans. */
const outsideCode = (text: string, change: (prose: string) => string) => {
  const out: Array<string> = []
  let fence: string | undefined
  let prose: Array<string> = []
  const flush = () => {
    if (prose.length === 0) return
    // Inline code spans (a run of backticks to the same run) stay as they are.
    out.push(prose.join("\n").split(/(`+[^`]*?`+)/).map((part, i) => (i % 2 === 1 ? part : change(part))).join(""))
    prose = []
  }
  for (const line of text.split("\n")) {
    const open = fenceOf(line)
    if (fence === undefined && open !== null) {
      flush()
      fence = open[1]![0]!.repeat(open[1]!.length)
      out.push(line)
    } else if (fence !== undefined) {
      out.push(line)
      if (open !== null && open[1]!.startsWith(fence) && open[2]!.trim() === "") fence = undefined
    } else prose.push(line)
  }
  flush()
  return out.join("\n")
}

/**
 * An agent's Markdown made safe for rich messages, and nothing more: `<kbd>X</kbd>`
 * becomes `X` as code, `<br>` a line break (a space in a table row), and any other
 * raw tag Telegram does not keep (`<div>`, `<T>`, `<!-- -->`) is escaped so it shows
 * literally instead of vanishing. Code, autolinks and the kept tags are untouched.
 */
export const richMarkdown = (text: string) =>
  outsideCode(text, (prose) =>
    prose
      .split("\n")
      .map((line) => {
        const inTable = /^\s*\|/.test(line)
        return line
          .replace(/<kbd>([^<]*)<\/kbd>/gi, (_, key: string) => (key.includes("`") ? key : `\`${key}\``))
          .replace(/<br\s*\/?>/gi, inTable ? " " : "\\\n")
          .replace(/<(!--|\/?([A-Za-z][\w-]*))([^<>]*)>/g, (tag, head: string, name: string | undefined, rest: string) => {
            if (name !== undefined && richTags.has(name.toLowerCase())) return tag
            if (name !== undefined && /^[:@]/.test(rest)) return tag // an autolink: <https://…>, <me@x.org>
            if (head === "!--" || name !== undefined) return `\\${tag}`
            return tag
          })
      })
      .join("\n"))

/** The tab's label as its own first paragraph, so a leading `# heading` stays a heading. */
export const richLabelled = (label: string, text: string) => (text.trim() === "" ? text : `**${label}** ·\n\n${text}`)

/** About how many blocks Telegram counts for a line (a list item or quote line holds a paragraph too). */
const blockWeight = (line: string) => (line.trim() === "" ? 0 : /^\s*([-*+]|\d+[.)]|>)\s/.test(line) ? 2 : 1)

/**
 * Splits rich Markdown under Telegram's limits, on block boundaries (blank
 * lines outside code; never inside a table or a fence). A single block too
 * big for one message (a huge code block) is cut by lines, its fence closed
 * and reopened with the same language.
 */
export const splitRich = (text: string, maxChars = richMaxChars, maxBlocks = richMaxBlocks): Array<string> => {
  // Blocks: runs of lines between blank lines, a fenced block kept whole.
  const blocks: Array<{ text: string; weight: number; fence?: string }> = []
  let current: Array<string> = []
  let fence: { marker: string; open: string } | undefined
  const push = () => {
    if (current.length === 0) return
    const body = current.join("\n")
    blocks.push({ text: body, weight: current.reduce((sum, line) => sum + blockWeight(line), 0), ...(fence === undefined ? {} : { fence: fence.open }) })
    current = []
  }
  for (const line of text.split("\n")) {
    const mark = fenceOf(line)
    if (fence === undefined) {
      if (mark !== null) {
        push()
        fence = { marker: mark[1]![0]!.repeat(mark[1]!.length), open: line }
        current.push(line)
      } else if (line.trim() === "") push()
      else current.push(line)
    } else {
      current.push(line)
      if (mark !== null && mark[1]!.startsWith(fence.marker) && mark[2]!.trim() === "") {
        // A whole fenced block is one block.
        blocks.push({ text: current.join("\n"), weight: 1, fence: fence.open })
        current = []
        fence = undefined
      }
    }
  }
  if (fence !== undefined) blocks.push({ text: current.join("\n"), weight: 1, fence: fence.open }), current = []
  push()

  // A block over the limit alone: cut by lines (a fence closed and reopened on each piece).
  const pieces: Array<{ text: string; weight: number }> = []
  for (const block of blocks) {
    if ([...block.text].length <= maxChars && block.weight <= maxBlocks) {
      pieces.push(block)
      continue
    }
    const open = block.fence
    const lines = block.text.split("\n")
    const body = open === undefined ? lines : lines.slice(1, fenceOf(lines.at(-1) ?? "") !== null && lines.length > 1 ? -1 : undefined)
    const close = open === undefined ? "" : open.trimStart().match(/^(`{3,}|~{3,})/)![1]!
    let part: Array<string> = []
    let size = 0
    const room = maxChars - (open === undefined ? 0 : open.length + close.length + 2)
    const emit = () => {
      if (part.length === 0) return
      const inner = part.join("\n")
      pieces.push({ text: open === undefined ? inner : `${open}\n${inner}\n${close}`, weight: open === undefined ? part.length : 1 })
      part = []
      size = 0
    }
    for (const line of body) {
      const len = [...line].length + 1
      if (len > room) {
        // One line longer than a message: cut it.
        emit()
        const chars = [...line]
        for (let i = 0; i < chars.length; i += room) {
          part = [chars.slice(i, i + room).join("")]
          emit()
        }
        continue
      }
      if (size + len > room || (open === undefined && part.length + 1 > maxBlocks)) emit()
      part.push(line)
      size += len
    }
    emit()
  }

  // Pack pieces into messages.
  const out: Array<string> = []
  let chunk: Array<{ text: string; weight: number }> = []
  let chars = 0
  let weight = 0
  for (const piece of pieces) {
    const len = [...piece.text].length + 2
    if (chunk.length > 0 && (chars + len > maxChars || weight + piece.weight > maxBlocks)) {
      // A heading goes with its section: one that would end a message starts the next.
      const carried: Array<{ text: string; weight: number }> = []
      while (chunk.length > 1 && /^ {0,3}#{1,6}\s/.test(chunk.at(-1)!.text) && !chunk.at(-1)!.text.includes("\n")) carried.unshift(chunk.pop()!)
      out.push(chunk.map((part) => part.text).join("\n\n"))
      chunk = carried
      chars = carried.reduce((sum, part) => sum + [...part.text].length + 2, 0)
      weight = carried.reduce((sum, part) => sum + part.weight, 0)
    }
    chunk.push(piece)
    chars += len
    weight += piece.weight
  }
  if (chunk.length > 0) out.push(chunk.map((part) => part.text).join("\n\n"))
  return out.length === 0 ? [text] : out
}
