/**
 * Claude Code's background-task notices. When a background command, agent
 * or monitor finishes, Claude Code submits a prompt of its own, and its
 * UserPromptSubmit hook reports it like one typed at the computer (Claude
 * Code 2.1.353, captured):
 *
 *   <task-notification>
 *   <task-id>btmz684rq</task-id>
 *   <tool-use-id>toolu_01…</tool-use-id>
 *   <output-file>/tmp/…/tasks/btmz684rq.output</output-file>
 *   <status>completed</status>
 *   <summary>Background command "Sleep three seconds" completed (exit code 0)</summary>
 *   </task-notification>
 *
 * Statuses seen: `completed`, `failed` ("… failed with exit code 1"),
 * `killed` ("… was stopped"), `stopped` (agents that didn't finish before the
 * session ended). The summary's text is HTML-escaped (`&amp;`, `&gt;`).
 * Such a prompt becomes one line per notice (setting `task_notices`), not a
 * desk prompt; whatever else the prompt holds is the owner's text.
 */

export interface Notice {
  readonly status: string
  readonly label: string
  readonly exit?: number
}

const tag = (body: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body)?.[1]?.trim()

const unescape = (text: string) =>
  text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")

const maxLabel = 200

/** What the summary names: the quoted description or command, else the whole summary, else the task id. */
const labelOf = (summary: string | undefined, id: string | undefined) => {
  const text = summary === undefined ? "" : unescape(summary).replace(/\s+/g, " ").trim()
  const quoted = /^[^"]*"(.*)"[^"]*$/.exec(text)?.[1]
  const label = quoted !== undefined && quoted.trim() !== "" && !quoted.includes("\"") ? quoted.trim() : text || id || "?"
  const chars = [...label]
  return chars.length > maxLabel ? `${chars.slice(0, maxLabel).join("").trimEnd()}…` : label
}

/** The notices in a prompt, and the rest of it (the owner's own text, trimmed). An unclosed or bodiless notice stays in the rest. */
export const parse = (prompt: string): { readonly notices: ReadonlyArray<Notice>; readonly rest: string } => {
  const notices: Array<Notice> = []
  const rest = prompt.replace(/<task-notification>([\s\S]*?)<\/task-notification>/g, (whole, body: string) => {
    const status = tag(body, "status")
    const summary = tag(body, "summary")
    const id = tag(body, "task-id")
    if (status === undefined || (summary === undefined && id === undefined)) return whole
    const exit = summary === undefined ? undefined : /exit code (-?\d+)/.exec(summary)?.[1]
    notices.push({ status, label: labelOf(summary, id), ...(exit === undefined ? {} : { exit: Number(exit) }) })
    return ""
  })
  return { notices, rest: notices.length === 0 ? prompt.trim() : rest.trim() }
}

/** Markdown-significant characters: such a label goes as inline code (backticks in it become '). */
const special = /[<>\\`*_~|[\]]/

/** `⚙️ background task done · Sleep three seconds (exit 0)`, or `⚠️ … failed · … (exit 1)` / `(killed)`. */
export const line = (notice: Notice) => {
  const failed = notice.status === "failed" || notice.status === "killed" || notice.status === "stopped" ||
    (notice.exit !== undefined && notice.exit !== 0)
  const why = notice.exit !== undefined ? ` (exit ${notice.exit})` : notice.status === "killed" || notice.status === "stopped" ? ` (${notice.status})` : ""
  const label = special.test(notice.label) ? `\`${notice.label.replace(/`/g, "'")}\`` : notice.label
  return `${failed ? "⚠️" : "⚙️"} background task ${failed ? "failed" : "done"} · ${label}${why}`
}
