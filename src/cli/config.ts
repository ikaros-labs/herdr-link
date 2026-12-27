/** Writes `config.toml` and `.env` for `herdr-link init`. */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

/** Agents herdr-link knows how to drive, with keys verified against their real prompts. */
export const codexAgent = `[agents.codex]
template = "codex"
emoji = "🌀"
logo = "codex"         # its approval prompts name their own keys: allow / always / deny are not needed`

const knownAgents: Record<string, string> = {
  claude: `[agents.claude]
template = "claude"
emoji = "✳️"
logo = "claude"        # an application emoji with this name, if you upload one
allow = ["1"]          # Claude Code: 1 = Yes
always = ["2"]         # 2 = Yes, and don't ask again
deny = ["esc"]         # esc = No; Claude then asks what to do instead`,
  grok: `[agents.grok]
template = "grok"
emoji = "⚪"
logo = "grok"
allow = ["3"]          # Grok Build: 3 = Yes, proceed
always = ["2"]         # 2 = always allow this command (never 1: global always-approve)
deny = ["4"]           # 4 = No, reject
trust = ["y"]          # "Do you trust this folder?"`,
  codex: codexAgent
}

export const knownAgentNames = Object.keys(knownAgents)

export const renderConfig = (options: {
  owner: string
  guild: string
  agents: ReadonlyArray<string>
  shell: string
  machine?: string
}) =>
  [
    `# herdr-link config. Secrets go in .env next to it, never here.
${options.machine === undefined ? "" : `
machine = "${options.machine}"   # this computer, added to category names (herdr-link runs on several)
`}
[adapters.discord]
command = ["herdr-link-discord"]
env = ["DISCORD_TOKEN"]
owner = "${options.owner}"   # your Discord user id: only you can drive the agents
guild = "${options.guild}"   # the server with your agents' channels`,
    ...options.agents.flatMap((name) => (knownAgents[name] === undefined ? [] : [knownAgents[name]])),
    `[agents.shell]
argv = ["${options.shell}", "-l"]
emoji = "🐚"`
  ].join("\n\n") + "\n"

/** Sets `KEY=value` in an env file, keeping its other lines; readable by the owner only. */
export const writeEnv = (file: string, key: string, value: string) => {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l !== "" && !l.startsWith(`${key}=`)) : []
  writeFileSync(file, `${[...lines, `${key}=${value}`].join("\n")}\n`, { mode: 0o600 })
  chmodSync(file, 0o600)
}

export const readEnv = (file: string, key: string) =>
  existsSync(file)
    ? readFileSync(file, "utf8").split("\n").find((l) => l.startsWith(`${key}=`))?.slice(key.length + 1).trim()
    : undefined

export type TomlValue = string | boolean | ReadonlyArray<string>

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export const tomlValue = (value: TomlValue): string =>
  typeof value === "boolean"
    ? String(value)
    : typeof value === "string"
    ? JSON.stringify(value)
    : `[${value.map((item) => JSON.stringify(item)).join(", ")}]`

/** Whether a TOML text has the table `[section]`. */
export const hasSection = (text: string, section: string) => sectionHeader(section).test(text)

const sectionHeader = (section: string) => new RegExp(`^\\s*\\[\\s*${escapeRegExp(section)}\\s*\\]\\s*(#.*)?$`, "m")

/**
 * Sets `key = value` in a TOML text, keeping every other line (comments too):
 * in `[section]`, or at the top (before the first table) when `section` is
 * undefined. The key's line is replaced, else added under the header (or
 * before the first table); a missing section is appended, or an error with
 * `create: false`.
 */
export const setKey = (
  text: string,
  section: string | undefined,
  key: string,
  value: TomlValue,
  options: { readonly create?: boolean } = {}
): string => {
  const line = `${key} = ${tomlValue(value)}`
  const lines = text.split("\n")
  const keyLine = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=`)
  const isTable = (l: string) => /^\s*\[/.test(l)
  if (section === undefined) {
    let end = lines.findIndex(isTable)
    if (end === -1) end = lines.length
    const at = lines.findIndex((l, i) => i < end && keyLine.test(l))
    if (at !== -1) lines[at] = line
    else {
      // Before the blank lines that separate the top from the first table.
      let insert = end
      while (insert > 0 && lines[insert - 1]?.trim() === "") insert--
      lines.splice(insert, 0, line)
    }
    return lines.join("\n")
  }
  const header = sectionHeader(section)
  const start = lines.findIndex((l) => header.test(l))
  if (start === -1) {
    if (options.create === false) throw new Error(`no [${section}] section in the config`)
    const body = text.replace(/\n*$/, "")
    return `${body}${body === "" ? "" : "\n\n"}[${section}]\n${line}\n`
  }
  let end = lines.findIndex((l, i) => i > start && isTable(l))
  if (end === -1) end = lines.length
  const at = lines.findIndex((l, i) => i > start && i < end && keyLine.test(l))
  if (at === -1) lines.splice(start + 1, 0, line)
  else lines[at] = line
  return lines.join("\n")
}
