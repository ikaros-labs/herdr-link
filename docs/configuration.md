# Configuration

`herdr-link init` writes all of this for you. This page is the reference.

## Files

| what | where |
| --- | --- |
| config | `~/.config/herdr-link/config.toml` (or `$HERDR_LINK_CONFIG`, or `herdr-link run <path>`) |
| secrets | `~/.config/herdr-link/.env` (`KEY=value` lines, readable only by you) |
| hook socket | `~/.local/state/herdr-link/hooks.sock` (or `$HERDR_LINK_SOCKET`) |
| herdr-core socket | found as `hc` finds it: `$HC_TERMINAL_SOCKET` or `$HC_SOCKET` if set, else the first that exists of `$XDG_RUNTIME_DIR/herdr-core/default.sock`, `/run/user/<uid>/herdr-core/default.sock`, the path herdr-core wrote into `~/.local/state/herdr-core/default/core.lock`, and `~/.local/state/herdr-core/default/default.sock`. The bridge logs which one it uses; `herdr-link doctor` shows it, or where it looked |
| logs | macOS: `~/Library/Logs/herdr-link.log`; Linux: `journalctl --user -u herdr-link` |
| state | herdr-core's own document store (doc `herdr-link`): which room and thread belong to which space and tab |

Unknown keys are an error, so a typo doesn't go unnoticed. Secrets never go in
the TOML.

## config.toml

```toml
machine = "laptop"   # optional
layout = "auto"      # optional

[adapters.discord]
command = ["herdr-link-discord"]
env = ["DISCORD_TOKEN"]
owner = "123456789012345678"
guild = "123456789012345678"

[agents.claude]
template = "claude"
emoji = "✳️"
logo = "claude"
allow = ["1"]
always = ["2"]
deny = ["esc"]
```

### `machine`

Only when herdr-link runs on several computers with the same chat server (each
with its own bot): this computer's name, added to its room names
(`api · laptop`) and to its archive. Spaces on another herdr machine
(`hc machine add`) get that machine's name without it.

### `layout`

Who makes and closes spaces and tabs when you do it from chat:

| value | |
| --- | --- |
| `auto` (default) | `app` when `herdr-app` is on PATH, else `core` |
| `app` | the herdr-app window, through `herdr-app do …`; it must be running |
| `core` | herdr-core alone, for a machine without the app (a server, a VM). herdr-link edits the layout the app keeps in the core document `herdr-app` (an app that runs elsewhere picks the change up) and starts the agent with `terminal.run`, without a parent, so it outlives herdr-link. |

With `core`, an agent's program that is a bare name (`template = "claude"`)
is looked up on PATH, then `~/.local/bin`, then in your login shell: herdr-core
starts programs without your shell setup. Claude Code's "trust this folder?"
is answered yes for folders under your home folder. In the home folder itself
and elsewhere it is yours to answer: the thread asks, with **Trust** and
**Don't trust** buttons (in the home folder Claude Code asks in every new
session).

### `[settings]`

This machine's defaults. The owner changes them from the chat with
`/settings` (Telegram: in the private chat or General); a value set there is
kept in `settings.json` (see [While it runs](#while-it-runs)), wins over the
one here, and applies at once, without a restart, until **Reset to config**.

| key | |
| --- | --- |
| `ack` | how your message to an agent is acknowledged: `message` (default) posts a silent "⏳ on it…" reply that becomes the turn's progress message and is deleted when the turn ends, so the reply (or a prompt) comes as a new message that pushes; `reaction` puts 👀 on it; `none` posts nothing until the reply. |
| `mirror` | `on` (default): a prompt typed into a Claude or Codex tab at the computer shows in its thread, quoted, silent ([desk prompts](agents.md#desk-prompts)); a prompt with `<`, `\\` or a backtick goes as a code block, verbatim; `off`: not shown. |
| `claude_mode` | `--permission-mode` for the Claude tabs herdr-link starts: `default` (no flag: Claude's own settings decide), `bypassPermissions`, `acceptEdits`, `manual`, `plan` (also `auto`, `dontAsk`). Not added when the agent's `argv` already passes `--permission-mode` or `--dangerously-skip-permissions`. |
| `claude_model` | `--model` for those tabs: `default` (no flag), an alias `claude --help` documents (`fable`, `opus`, `sonnet`) or a full model name. Not added when `argv` already passes `--model`. |
| `topics` | Telegram: `tab` (default) gives every tab a forum topic of its own, `<space> · <tab>`; `space` gives every space one topic with its tabs inside. Changing it restarts the adapter, which makes the new topics first and then deletes the old ones (General and topics herdr-link didn't make are never touched). |
| `closed` | a closed tab's thread (Telegram: its topic): `delete` (default) deletes it as soon as the tab closes, however it was closed (from the chat, `/tab close`, `/exit`, or at the computer); `archive` moves it to `📦 archive` (Telegram: closes the topic) and deletes it after 7 days. Switching to `delete` (and the first start of 0.7.2) deletes what is waiting in the archive, then the empty archive room; General and topics herdr-link didn't make are never touched. Applies to Discord too (the channel is deleted instead of archived); means nothing with Telegram's `topics = space` or adapters without rooms, whose tabs' threads are always deleted. |
| `task_notices` | Claude Code's background-task notices (a backgrounded command, agent or monitor finishing, which Claude Code submits as a prompt of its own): `compact` (default) posts one silent line each in the tab's thread, `⚙️ background task done · <description> (exit 0)` or `⚠️ background task failed · … (exit 1)` / `(killed)`; `off` posts nothing for them. Independent of `mirror`. |
| `folders` | where new spaces' default folders go (`<folders>/<name>`) and where the `/space` folder picker starts (it never goes above it): `~` (default) or a folder inside it. |

A Claude tab is an agent whose program (or template) is `claude`. `/mode` in a
tab switches the mode of one running Claude; see [agents](agents.md#claude-codes-permission-mode).

```toml
[settings]
ack = "reaction"
claude_model = "opus"
```

### `[transcription]`

Voice notes (Telegram voice and round video notes) are transcribed and typed
into the agent as text: see [agents](agents.md#voice-notes). The key is
`OPENAI_API_KEY` in `.env`; only the bridge reads it, no adapter sees it.
Without a key, a voice note is answered "⚠️ Couldn't transcribe" and nothing
is typed. The section is optional:

| key | |
| --- | --- |
| `provider` | `openai` (default; the only one). |
| `model` | `gpt-4o-transcribe` (default), or another model of OpenAI's `/v1/audio/transcriptions`. |

```toml
[transcription]
model = "gpt-4o-transcribe"
```

### `[adapters.<name>]`

One section per chat app. The bridge starts each as its own process.

| key | |
| --- | --- |
| `command` | the adapter's argv. Built-in adapters are named by their command (`herdr-link-discord`, `herdr-link-telegram`) and need nothing on PATH. |
| `env` | environment variables the adapter may see, besides `PATH`, `HOME`, `USER`, `LANG`…: its token, for instance. Values come from your environment or the `.env` file. |
| `enabled` | `false` turns the adapter off without deleting its section. Default `true`. |
| `dashboard` | `false`: no live status message in your private chat with the bot; `/status` still shows it when you ask. Default `true`. |
| anything else | sent to the adapter in `hello`: its own settings. |

The Discord adapter's settings:

| key | |
| --- | --- |
| `owner` | your Discord user ID: the only person the bot listens to |
| `guild` | the server ID where your spaces become categories |

The Telegram adapter's settings (`herdr-link telegram` finds both; env
`TELEGRAM_TOKEN`):

| key | |
| --- | --- |
| `owner` | your Telegram user ID: the only person the bot listens to |
| `group` | the ID of your group (`-100…`): a supergroup with **Topics** on, where every herdr tab becomes a topic (or every space, with `topics = "space"` in `[settings]`) |

```toml
[adapters.telegram]
command = ["herdr-link-telegram"]
env = ["TELEGRAM_TOKEN"]
owner = "123456789"
group = "-1001234567890"
```

Other adapters document their own; see [writing an adapter](adapters.md).

`herdr-link adapter <name> on | off` and `herdr-link adapter <name> dashboard
on | off` change `enabled` and `dashboard` for you (the rest of the file,
comments too, stays as it is) and restart the service.

## While it runs

`~/.local/state/herdr-link/` (`$HERDR_LINK_STATE`) holds what changes without
a restart, next to the hook socket:

- `state.json`: `{"desk": true}` while you are at the computer: new messages
  go out without a push. Written by `herdr-link desk on | off` and the Herdr
  bar; read on every message.
- `settings.json`: the [settings](#settings) changed from the chat
  (`/settings`), e.g. `{"ack": "reaction"}`; read when a value is needed, so a
  change applies at once. Delete it to go back to `config.toml`'s.
- `status.json`: what the bridge is doing (version, each chat app connected or
  its error, the hooks, the desk switch), rewritten on every change and at
  least every 30 s, `running: false` when it stops. `herdr-link status
  [--json]` and the Herdr bar read it.

### `[agents.<name>]`

| key | |
| --- | --- |
| `template` or `argv` | exactly one: how a new tab starts the agent. `template = "claude"` runs `claude`; `argv` is a full command. |
| `emoji` | a Unicode emoji, used in thread names (`✳️api`) and to pick the agent when you create a thread or start a message with it |
| `logo` | optional: the name of a custom emoji your chat app has for this agent (on Discord, an application emoji) |
| `allow`, `always`, `deny`, `trust` | keys that answer the agent's permission prompt; a button appears for each one set |

See [agents](agents.md) for how to find the right keys.
