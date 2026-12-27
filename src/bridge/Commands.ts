/**
 * The commands the bridge registers with every adapter (slash commands on
 * Discord). Adapters answer only the owner.
 */
import type { Agent } from "../Config.ts"
import type { CommandSpec } from "../protocol/Chat.ts"

export const specs = (agents: Readonly<Record<string, Agent>>): ReadonlyArray<CommandSpec> => [
  {
    name: "screen",
    description: "Show the screen of this tab's agent",
    options: []
  },
  {
    name: "mode",
    description: "This tab's permission mode (Claude tabs only); buttons switch it",
    options: [
      {
        name: "mode",
        description: "Switch straight to it",
        type: "string",
        required: false,
        choices: ["bypass", "edits", "manual", "plan", "auto"]
      }
    ]
  },
  {
    name: "status",
    description: "What every agent is doing",
    options: []
  },
  {
    name: "space new",
    description: "Make a herdr space",
    options: [
      { name: "name", description: "Space name", type: "string", required: true },
      {
        name: "folder",
        description: "Folder its terminals start in, e.g. ~/Projects/api (default ~/<name>, made if missing)",
        type: "string",
        required: false
      },
      { name: "agent", description: "Who works in its first tab", type: "string", required: false, choices: Object.keys(agents) },
      { name: "task", description: "First message for the agent", type: "string", required: false }
    ]
  }
]
