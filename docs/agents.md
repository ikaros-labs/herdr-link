# Agents

An agent is any program running in a herdr tab. herdr-link knows an agent from
its `[agents.*]` entry in the config: how to start it, which emoji names it,
and which keys answer its permission prompts. Claude Code, Codex and
Grok come set up; adding another is configuration, not code.

## What herdr-link uses

| feature | comes from |
| --- | --- |
| "✅ Done", "⚠️ Needs you", 🔐 permission prompts | the agent's **status in herdr** (`working`, `done`, `blocked` with kind `permission` / `question` / `auth`). herdr reports it for the agents it supports. |
| the agent's reply in the chat | the **shared hook** (below), after each turn |
| progress on a long turn | the agent's status (`working`) for the time, and the shared hook for its latest notes |
| typing your messages | `terminal.send`: works with any program |
| Allow / Deny buttons | the agent's `allow` / `always` / `deny` / `trust` keys, pressed with `terminal.keys` (Codex: the keys its prompt names on screen) |
| question forms with buttons | the shared hook's `PreToolUse` of Claude Code's `AskUserQuestion` (the questions and options), then the form's keys: an option's digit, `tab`, "Type something" for your own words, `1` to submit. Codex's questions (Plan mode) the same way. Without it a question shows as "⚠️ Needs you". |
| starting it in a new tab | `argv`, or `template` (run as a program of that name) |
| recognizing it in a tab | `template`, then the status's `app` (`claude-code` → `claude`), then the program's name |

An agent herdr has no status for still works for messages and replies; it
just never shows "Done", "Needs you" or buttons.

## Adding one

```toml
[agents.aider]
argv = ["aider"]       # how a new tab starts it (or: template = "aider")
emoji = "🟦"           # a Unicode emoji: used in thread names and to pick it (🟦api)
logo = "aider"         # optional: a custom emoji the chat adapter knows, for buttons
allow = ["1"]          # keys for "yes" on its permission prompt
always = ["2"]         # optional: "yes, and don't ask again"
deny = ["esc"]         # "no"
trust = ["y"]          # optional: "do you trust this folder?"
```

### Finding the keys

Don't guess them: an agent's prompt changes between versions, and a wrong key
can approve the wrong thing.

1. Start the agent in a throwaway folder in a mode that asks before acting.
2. Ask it for something that needs permission (`rm` a file, run a command).
3. Look at the prompt: does a digit act at once, or does it need Enter? Is
   `esc` "no"? Note any option that turns on "approve everything": never map a
   button to it.
4. Press your candidate keys with `hc keys <terminal> <keys…>` and watch the
   result (`hc read <terminal>`, `hc get <terminal>` for the status).

Verified so far (also in `config.example.toml`):

- **Claude Code 2.1**: `1` Yes, `2` Yes and don't ask again, `esc` No (it then
  asks what to do instead).
- **Grok Build**: `3` Yes, `2` always allow this command, `4` No; `1` turns on
  always-approve for everything, so it is never used. A new folder first asks
  "do you trust this folder?" (`y`).
- **Codex 0.180.0**: none in the config. Its prompts differ in their choices
  and name the key of each (`1. Yes, proceed (y)`), so herdr-link reads the
  prompt on screen and offers what is there. One it can't read gets no
  buttons: answer it in herdr.

## Codex

`herdr-link setup` (and `upgrade`) sets Codex up when it is installed: an
`[agents.codex]` section (🌀) and the hook in `~/.codex/hooks.json`
(`$CODEX_HOME`), beside your own hooks, the file backed up once.

**Codex asks you to trust the hook, once.** Until you do, its replies don't
reach the chat, only "✅ Done". Start `codex` in a terminal: at "Hooks need
review", review herdr-link's three (`Stop`, `PreToolUse`, `UserPromptSubmit`:
`node '…/herdr-link-hook.mjs' --codex`) and trust them; or type `/hooks` in
Codex. Then restart the Codex sessions that were open. herdr-link never does
this for you; `herdr-link status` and `doctor` say whether it is done. The
command stays the same in every version, so an upgrade doesn't ask again.

What is particular to it:

- **Which tab.** Codex runs the hooks of all its tabs in one background
  process that can't say which tab a turn belongs to. herdr-link finds it by
  the screen that shows the prompt (after a restart of the bridge, the reply).
  When two tabs show the same new prompt in the same folder at the same
  moment, it can't tell them apart and posts neither: you get "✅ Done", never
  a reply in the wrong thread.
- **Names.** The thread is named after Codex's own name for the session,
  without the spinner and the project Codex adds (`Fix the login | my-app`). A
  session with no name yet (new, or after `/new`) keeps the thread's name, and
  a new name counts once it stood for 10 s: at first Codex shows your prompt.
- **Startup questions** (trust this folder, review hooks, an update): the
  thread says so. Under your home folder herdr-link answers the folder one
  itself in the tabs it starts, as with Claude (not in the home folder
  itself: answer it in herdr); the others are yours, and a
  message sent meanwhile is refused rather than typed into the question.
- **After a plan** (Plan mode) Codex asks "Implement this plan?". A message
  from the chat closes that question and goes in as your answer.
- **Your own words to a question** close the form and go in as a message.
- **`/mode`** is for Claude tabs. In a Codex tab send `//permissions` and pick
  in herdr, or `//plan`.

## Claude Code's permission mode

`/mode` in a tab's thread (Telegram: the tab's topic; with a topic per
space, for the tab your next message goes to) reads Claude Code's footer ("⏵⏵ bypass permissions on",
"⏸ manual mode on", "⏵⏵ accept edits on", "⏸ plan mode on") and offers
**Bypass**, **Accept edits**, **Manual**, **Plan**; `/mode manual` (or
`bypass`, `edits`, `plan`, `auto`) switches straight away. A switch presses
shift+tab one key at a time and reads the footer after each, never typing
text, until the footer shows the chosen mode.

Which modes shift+tab cycles through depends on how Claude started (seen on
Claude Code 2.1.352): started in bypass, bypass → auto → manual → accept edits
→ bypass; started in plan, plan → auto → manual → accept edits → plan. So
herdr-link reads, never counts: when the start comes round again the mode is
not in this tab's cycle (plan, in a bypass-started Claude) and it stops there
and says what it saw; `//plan` asks Claude to plan instead. A footer it can't
read (a dialog on screen, not Claude) gets an answer and no keys.

The mode of the Claude tabs herdr-link starts is a [setting](configuration.md#settings)
(`claude_mode`, and `claude_model` for `--model`).

## Replies: the shared hook

After each turn, the agent's final answer goes to the chat through one hook
script, `hooks/herdr-link-hook.mjs`. On a long turn, the same hook also
brings the agent's latest note (the short text it writes between actions)
before each tool call; herdr-link shows the last few in the turn's status
message. In Claude Code it also brings every prompt submitted in the tab
(`UserPromptSubmit`): one typed at the computer is shown in the tab's thread
(see [Desk prompts](#desk-prompts)). `herdr-link hooks install` registers it
for Claude Code (`~/.claude/settings.json`), Codex (`~/.codex/hooks.json`,
with `--codex`; see [Codex](#codex)) and Grok (`~/.grok/hooks/`).
Outside herdr (no `HC_TERMINAL_ID`) the hook does nothing.

Any agent with **Claude-compatible hooks** can use it as is: register the
command `node <path>/hooks/herdr-link-hook.mjs` for its `Stop`, `StopFailure`,
`Notification` and `PreToolUse` events (and `UserPromptSubmit`, whose
`prompt` is mirrored). The hook reads the event from stdin
(`hook_event_name` / `hookEventName`, and `last_assistant_message`,
`lastAssistantMessage` or `transcript_path` for the reply; notes come from the
end of a Claude Code style `transcript_path`).

An agent with another hook system (or a wrapper script) can talk to the
bridge directly. Connect to the unix socket
`~/.local/state/herdr-link/hooks.sock` (or `$HERDR_LINK_SOCKET`) and write one
JSON line:

```json
{"terminal": "t7", "event": "Stop", "text": "Fixed: the import was missing."}
```

- `terminal`: the herdr terminal, from the `HC_TERMINAL_ID` environment
  variable every herdr terminal has. Only Codex's messages lack it, and carry
  `session` and `cwd` instead.
- `event`: `Stop` (a turn ended; `text` is the reply), `StopFailure` (a turn
  failed; `error` says why), `Notification`, or `PreToolUse` (`text` is the
  agent's latest note, shown in the turn's progress; send it only when it
  changed is fine, repeats are ignored; `questions`, the form the agent is
  about to show, in Claude Code's AskUserQuestion shape: `[{question, header?,
  multiSelect, options: [{label, description?}]}]`), or `UserPromptSubmit`
  (`text` is a prompt submitted in the tab).
- Keep it fast and never fail the agent: if the socket is missing, no bridge
  is running; just exit.

## Desk prompts

A prompt you type into a Claude or Codex tab at the computer shows in that tab's
thread as a silent message, quoted under **🖥 you** (cut at about 3500
characters), before the turn's progress and reply, so the chat tells the
whole conversation. What herdr-link typed itself (your chat messages, a new
tab's first task) is not repeated: it remembers what it sent to which
terminal and skips a prompt with the same text (whitespace aside) within
30 minutes, or any prompt in that terminal within 10 s of its own.

Claude Code fires `UserPromptSubmit` only for prompts that reach the model:
`/clear`, `/model`, `/context` and other local commands never show, while a
command that becomes a prompt (`/init`, your own commands) shows as typed.
A prompt typed while the agent works shows when you submit it.

A prompt with `<tags>`, backslashes or backticks shows as a code block,
verbatim.

Claude Code submits a prompt of its own when a background task (a
backgrounded command, agent or monitor) finishes, `<task-notification>…`.
That is not mirrored as yours: each notice becomes one silent line,
`⚙️ background task done · Create the builder (exit 0)` or
`⚠️ background task failed · … (exit 1)` / `(killed)`, after your text if
the prompt held some. `task_notices = "off"` (**Background task notices** in
`/settings`) posts nothing for them.

Turn desk prompts off with `mirror = "off"` in [settings](configuration.md#settings) or
**Mirror desk prompts** in `/settings`. The hook event is new: run
`herdr-link hooks install` (or `herdr-link doctor --fix`) once, and restart
Claude sessions that were already running.

## Voice notes

A voice note (Telegram: a voice message or a round video note) in a tab's
thread is transcribed (OpenAI `gpt-4o-transcribe`, language detected, so
mixed languages work; see [`[transcription]`](configuration.md#transcription)).
The transcript is posted as a silent reply to it, `🎙 …`, and stays; the agent
gets it instead of the file, after the caption if there is one:

```
[Voice message, auto-transcribed: may contain transcription errors. If a word looks wrong, go with the most likely meaning, or ask if it matters.]
<transcript>
```

It goes where typed text would (the replied-to tab, else the last one). In a
new topic or thread, it becomes the new tab's first task. If it can't be
transcribed (no key, an API error, no answer in 60 s, no speech, over 25 MB),
the reply says why and nothing is typed. Voice notes in the private chat are
not transcribed.

## Files

The owner's attachments reach the agent as lines `[file: /path]` (each file
put beside the terminal). The other way round, a line of the same form in a
reply sends that file: the line is taken out of the text, and the file (an
absolute path or one under `~`, at most 8 MB) goes to every chat that takes
files; the others get its path. Lines inside code blocks are left alone. An
agent learns this from its instructions, for example a line in
`~/.claude/CLAUDE.md` or `~/.codex/AGENTS.md`:

```markdown
To send the owner a file (a screenshot, a log), put `[file: /absolute/path]`
on its own line in your reply.
```
