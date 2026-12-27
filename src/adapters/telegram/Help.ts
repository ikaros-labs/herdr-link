/**
 * The Telegram adapter's commands, its `/` menu and `/help`, from one list:
 * the bridge's commands (from `hello`) plus the adapter's own. A command's
 * syntax in the help is its spec's usage, so menu and help cannot drift.
 */
import type { CommandSpec } from "../../protocol/Chat.ts"
import { menu, usage } from "./Text.ts"
import type { Mode } from "./Topics.ts"

/** The adapter's own commands, answered without the bridge and never forwarded to an agent. */
export const ownSpecs: ReadonlyArray<CommandSpec> = [
  {
    name: "tab new",
    description: "Open another agent tab in this space (start with an agent's name to pick it)",
    options: [
      { name: "name", description: "The tab's name", type: "string", required: false },
      { name: "task", description: "Its first message", type: "string", required: false }
    ]
  },
  { name: "tabs", description: "This space's tabs and what they are doing", options: [] },
  { name: "tab close", description: "Close this tab (asks first)", options: [] },
  { name: "exit", description: "Close this space, its agents and the topic (asks first with 2+ tabs)", options: [] },
  { name: "settings", description: "This machine's settings: acknowledgement, new Claude tabs' mode and model, folders, task notices", options: [] },
  { name: "help", description: "What you can do here", options: [] }
]

/** Commands that act on the space whose topic they are sent in. */
const inTopic = new Set(["tab new", "tabs", "tab close", "exit", "screen", "mode"])

/** One concrete example for a command that takes arguments. */
const examples: Readonly<Record<string, string>> = {
  "space new": "/space new api ~/Projects/api claude fix the login",
  "tab new": "/tab new review check the README"
}

export const allSpecs = (bridge: ReadonlyArray<CommandSpec>) => [...bridge, ...ownSpecs]

/** Telegram's `/` menu. */
export const menuOf = (bridge: ReadonlyArray<CommandSpec>) => menu(allSpecs(bridge))

const line = (spec: CommandSpec) => {
  const description = spec.description.charAt(0).toLowerCase() + spec.description.slice(1)
  const example = examples[spec.name]
  return `\`${usage(spec)}\` — ${description}${example === undefined ? "" : `, e.g. \`${example}\``}`
}

/**
 * `/help`, as Markdown (the adapter sends it as Telegram HTML), for the
 * `topics` setting's layout. In a space's (or tab's) topic the topic's
 * commands come first; elsewhere making a space does.
 */
export const helpText = (bridge: ReadonlyArray<CommandSpec>, where: "topic" | "elsewhere", mode: Mode = "space") => {
  const specs = allSpecs(bridge)
  const order = [...inTopic]
  const topic = specs.filter((spec) => inTopic.has(spec.name))
    .sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name))
    .map(line)
  const anywhere = specs.filter((spec) => !inTopic.has(spec.name)).map(line)
  const settings = "• /settings: this machine's settings, `topics` among them: a topic per tab, or per space with its tabs inside"
  if (mode === "tab") {
    const spaces = [
      "**Spaces**: just send /space for buttons: make one (folder, then name, then 💬 Open), close one, list them",
      "• A message in General = a task: pick its space, and a new tab with its own topic starts on it",
      "• A new topic in the group: pick its space, and it becomes a new tab there",
      ...anywhere,
      settings
    ]
    const tabs = [
      where === "topic" ? "**This topic is a tab**: everything you write here goes to its agent" : "**Every tab has its own topic** (`space · tab`): what you write there goes to its agent",
      ...topic,
      "• /tab alone gives buttons; closing the topic closes the tab, and its topic is deleted (`closed` in /settings: or archived 7 days)",
      "• `//exit`, `//help`: send the command to the agent instead of the bot",
      "• Buttons under a prompt (🔐 Allow / Allow always / Deny) answer the agent"
    ]
    return (where === "topic" ? [...tabs, "", ...spaces] : [...spaces, "", ...tabs]).join("\n")
  }
  const spaces = [
    "**Spaces**: just send /space for buttons: make one (folder, then name, then 💬 Open), close one, list them",
    "• A new topic in the group = a new space with an agent, in `~/<name>` (made if missing)",
    ...anywhere,
    settings
  ]
  const tabs = [
    where === "topic" ? "**This topic is a space**: /tab alone gives buttons" : "**Inside a space's topic**: /tab alone gives buttons",
    ...topic,
    "• A plain message → the tab you last replied to, else the most recently active one",
    "• Swipe-reply to a tab's message → that tab",
    "• `//exit`, `//help`: send the command to the agent instead of the bot",
    "• Buttons under a prompt (🔐 Allow / Allow always / Deny) answer the agent"
  ]
  return (where === "topic" ? [...tabs, "", ...spaces] : [...spaces, "", ...tabs]).join("\n")
}
