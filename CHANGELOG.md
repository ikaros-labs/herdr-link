# Changelog

What changed in each release of herdr-link. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[semantic versioning](https://semver.org/) (before 1.0, a minor version may
change the config or the chat protocol). Where it's heading:
[roadmap](docs/roadmap.md).

## Unreleased

## 0.8.1 (2026-12-28)

### Added

- Telegram: `/space` → New space can use the home folder itself: "✅ Use this
  folder" is there at `~` too, and the space is called `home` (`home-2`… when
  taken).

### Fixed

- Claude Code's "Trust this folder?" (asked in every new session in the home
  folder) reaches the topic of a new tab, with **Trust** and **Don't trust**
  buttons. It was posted nowhere when it came up before the tab had its
  topic, and the Allow button's key did nothing in that question. A first task
  waits for the answer.

## 0.8.0 (2026-12-27)

### Added

- **Codex works as Claude Code does.** `herdr-link upgrade` (or `setup`) sets
  it up when it is installed: an `[agents.codex]` section (🌀) and the shared
  hook in `~/.codex/hooks.json`, beside your own hooks. Codex then asks you
  once to trust the hook ("Hooks need review", or `/hooks`); `status` and
  `doctor` say when that is still to do. Then, in a Codex tab:
  - the final reply is posted in its topic, formatted, instead of "✅ Done"
    alone; so are plans, and `[file: …]` lines
  - prompts typed at the computer are mirrored, long turns show notes
  - approval prompts show the command and get Allow / Allow always / Deny, with
    the keys Codex names on screen; questions get their options as buttons
  - a turn that failed, or a question at startup (folder, hooks, update), is
    said in the topic, and a message is no longer typed into an open question
- Telegram: pick the agent of a new tab or space: `/tab new codex [name]
  [task]`, a leading emoji in a new topic's name, a button in the wizards
  (with more than one agent in the config).

### Changed

- `/mode` in a Codex tab points to Codex's own `/permissions` and `/plan`.

### Fixed

- A Codex tab's topic is named after its thread only: no `| project` after it,
  no "Action Required". It keeps its name while Codex has none (a new session,
  `/new`) instead of flipping to the tab's number and back, and waits for the
  settled name instead of taking the raw prompt first.
- A first message to an agent still drawing its start is sent once it is ready
  instead of being refused.

## 0.7.4 (2026-12-21)

### Changed

- Claude Code's background-task notices (a backgrounded command, agent or
  monitor finishing) are no longer mirrored as if you had typed them: each
  becomes one silent line in the tab's topic, `⚙️ background task done ·
  Create the builder (exit 0)`, or `⚠️ background task failed · … (exit 1)` /
  `(killed)`. A prompt that mixes notices with your own text shows the text
  as before, then the lines. New machine setting `task_notices` (/settings →
  Background task notices): `compact` (default) or `off` (nothing posted).

### Fixed

- A desk prompt with `<tags>`, backslashes or backticks shows verbatim (as a
  code block) instead of losing its tags and leaving stray backslashes.

## 0.7.3 (2026-12-19)

### Changed

- Topics (Discord: channels) are named after what herdr-app shows for the
  tab: a name given in herdr (the tab's, or its terminal's `--name`), else
  the terminal's title (Claude Code's session title, its ✳ and spinner
  glyphs taken off; "Claude Code", a shell or a path don't count), else its
  place as before. `tend · ✳️2` becomes `tend · ✳️ Tend missing resource
  types` (a space now follows the emoji). Topic names stop at Telegram's 128
  characters with `…`.
- A title change renames a topic at most once every 10 minutes (each rename
  posts a line in the topic); the latest title follows when the window ends.
  A name given in herdr applies at once. On the first start of 0.7.3,
  existing topics are renamed once to the new names.
- With a topic per space, `/tabs`, the tab buttons and each tab's posts use
  the same labels; so does `/status`.

## 0.7.2 (2026-12-19)

### Changed

- A closed tab's topic (Discord: its channel) is now deleted as soon as the
  tab closes, however it was closed: from the chat, `/tab close`, `/exit` or
  at the computer. Closed topics no longer pile up in the group. The new
  setting `closed` (`/settings` → **Closed tabs' topics**, or `[settings]`
  in the config) brings back the old way: `archive` closes the topic and
  deletes it after 7 days. Switching to `delete`, and the first start of
  0.7.2, deletes what waits in `📦 archive` and then the empty archive
  room; General and topics herdr-link didn't make are never touched.

## 0.7.1 (2026-12-19)

### Fixed

- `herdr-link setup` no longer names the machine after the hostname. The
  bridge adds `machine` to every topic and the archive name (`api · box`),
  which is noise with one computer. Setup now writes it only with `--machine
  <name>` (several machines in one group) and keeps one already in the
  config. The "connected" message still shows the hostname.

## 0.7.0 (2026-12-19)

The first release of the fork, published as **`@ikaros-labs/herdr-link`**
(upstream: [`@thl-ai/herdr-link`](https://www.npmjs.com/package/@thl-ai/herdr-link)).
It gathers five pieces of work: F1 no herdr-app needed (`layout = "core"`,
the socket found as `hc` finds it), F2 machine settings (`/settings`,
`/mode`, desk prompts, `//` passthrough, a quieter acknowledgement), F3 voice
notes transcribed into prompts, F4 a Telegram topic per tab, and F5 an
install a coding agent can do, without sudo. The commands keep their names
(`herdr-link`, `herdr-link-telegram`, `herdr-link-discord`).

### Added

- `herdr-link setup` (`npx -y @ikaros-labs/herdr-link@latest setup`): a
  Telegram install in one command, for people and for their coding agents
  ([INSTALL.md](INSTALL.md)). It checks the token, the group (Topics on, the
  bot an admin with Manage Topics) and the owner, and stops with the exact
  Telegram clicks when something is missing; pins a copy into
  `~/.local/share/herdr-link/<version>` with commands in `~/.local/bin`;
  writes the token only to `~/.config/herdr-link/.env` (0600) and a config
  (`layout = "core"`, Claude, `machine`, `[transcription]` with an OpenAI
  key); installs the Claude Code hook and the user service; waits for the
  bridge to log in and posts "✅ herdr-link is connected on <machine>" in the
  group. A hidden token prompt in a terminal, else `TELEGRAM_TOKEN` or
  `--token-stdin`; `--json` step results, `--dry-run`, documented exit codes.
  It starts an installed but stopped herdr-core (`hc server start`), so the
  service gets its socket. Re-running it repairs and never duplicates anything.
- `herdr-link upgrade [--to <spec>]` (a new pinned version, the previous one
  kept), `herdr-link rollback`, `herdr-link uninstall [--purge]`.
- `herdr-link status` also shows the service's state, the installed and
  previous versions and the last log lines.

- Telegram: a topic per tab again, now the default (setting `topics`, in
  `/settings` as **Telegram topics**: `tab` or `space`). A tab's topic is
  named `space · ✳️tab` and renamed with it; everything written in it goes to
  that tab (voice notes, files, `//` passthrough, `/screen`, `/mode`, the
  acknowledgement), and its status, progress, replies and desk prompts come
  back there. `/tab new [name] [task]` in a tab's topic opens a sibling tab in
  the same space with its own topic; `/tabs` lists the space's tabs with
  links; `/tab close` or closing the topic closes the tab, and its topic stays
  closed for a week (the archive). A task written in General, `/tab new` in
  General, or a topic the owner creates asks which space with buttons, then
  opens a tab there. Switching the setting restarts the adapter, which makes
  the new topics first and then deletes the old ones (`deleteForumTopic`,
  never General or a topic it didn't make); the first start after this
  upgrade moves an existing group to a topic per tab the same way. Protocol:
  `room.ensure` may answer a new id, and the bridge deletes the replaced room
  once its threads have moved (kept in the store as `retired` until then);
  `thread.deleted` takes `archive` (closed from the chat, thread kept).

- Voice notes: a Telegram voice message or round video note in a tab's topic
  is transcribed (OpenAI `gpt-4o-transcribe`, any language), shown as a
  silent `🎙` reply, and typed into the agent as text under a short note that
  it was auto-transcribed, instead of a file the agent can't listen to. One
  in a new topic becomes the new tab's first task. Without `OPENAI_API_KEY`
  in `.env`, or when it fails, the reply says why and nothing is typed. New
  optional `[transcription]` section; protocol: `Attachment.kind: "voice"`,
  `space.create`'s `voice` ([agents](docs/agents.md#voice-notes)).

- `/mode` in a tab: the tab's Claude permission mode, read from Claude
  Code's footer, with **Bypass**, **Accept edits**, **Manual** and **Plan**
  buttons (`/mode manual` switches straight away). A switch presses shift+tab
  one key at a time, reading the footer after each, until it shows the chosen
  mode, and stops where it started when the mode is not in the tab's cycle
  (plan, in a bypass-started Claude). Never types text; a footer it can't
  read gets an answer and no keys ([agents](docs/agents.md#claude-codes-permission-mode)).
- Machine settings: `[settings]` in the config (`ack`, `mirror`, `claude_mode`,
  `claude_model`, `folders`), changed from the chat with `/settings`
  (Telegram: buttons in the private chat or General; in a topic it points to
  `/mode` and the private chat). A change is kept in `settings.json`, applies
  at once and wins until **Reset to config**; each value says where it comes
  from. New Claude tabs get `--permission-mode` / `--model` from them; new
  spaces' folders and the folder picker start at `folders`
  ([configuration](docs/configuration.md#settings)).
- Desk prompts: a prompt typed into a Claude tab at the computer shows in
  the tab's thread, quoted under **🖥 you** and silent, before the turn's
  progress and reply; what herdr-link typed itself is not repeated.
  `mirror = "off"` (or `/settings`) turns it off. It comes through a new hook
  event, `UserPromptSubmit`: run `herdr-link hooks install` (or `doctor
  --fix`) and restart running Claude sessions
  ([agents](docs/agents.md#desk-prompts)).
- Telegram: a message starting with `//` goes to the agent with one slash
  less (`//exit` → `/exit`, `//help` → `/help`), since the bot keeps `/exit`,
  `/help`… for itself.
- Chat protocol: `message.delete`; `settings.get` / `settings.set`; a
  command's reply may carry `actions` (buttons).

- No herdr-app needed: `layout = "core"` makes and closes spaces and tabs
  with herdr-core alone (the `herdr-app` document and `terminal.run`), for a
  machine without the app window. The default `auto` uses the app when
  `herdr-app` is on PATH. Agents started this way outlive the bridge; a
  program name is looked up on PATH, `~/.local/bin` and the login shell; Claude
  Code's "trust this folder?" is answered yes under the home folder
  ([configuration](docs/configuration.md#layout)).
- `/space new name` without a folder: `~/<name>`, used if it exists and made
  if not (the name sanitized: one plain folder in home, never hidden, never
  home itself); `space.create`'s `folder` is optional too.
- Capability `archive: false`: a closed tab's thread is deleted at once
  instead of moving to the archive room.
- `TELEGRAM_API_BASE` (listed in the section's `env`) points the Telegram
  adapter at another Bot API server, such as a local double for tests.

### Changed

- The service runs Node by its real path (fnm's per-shell links resolved; a
  warning for an nvm / fnm / volta Node), with the herdr-core socket found at
  install time (`HC_SOCKET`), `NODE_OPTIONS=--dns-result-order=ipv4first
  --no-network-family-autoselection` and a 10 s stop timeout; on macOS the
  same as the LaunchAgent's `EnvironmentVariables`. On Linux, setup turns on
  linger without sudo where allowed, and otherwise prints the command.
- Published as `@ikaros-labs/herdr-link`.
- `herdr-link doctor` no longer warns about a missing herdr-app with
  `layout = "core"`, which doesn't need it.
- Your message to an agent is acknowledged with a silent "⏳ on it…" reply
  instead of 👀 (`ack = "message"`, the new default). It becomes the turn's
  progress message, edited as the turn goes, and is deleted when the turn
  ends: the reply, or a permission or question prompt, then comes as a new
  message, so it pushes. One progress message per turn whatever the mode;
  `ack = "reaction"` keeps 👀, `none` posts nothing until the reply.
- Telegram: text edits of one message at most every 3 s (a newer one
  replaces one that waits); edits that change buttons go at once.

- Telegram: one topic per herdr space instead of one per tab. A tab's
  messages start with its name in bold; replying to one talks to that tab, a
  plain message goes to the tab last replied to, else the most recently active
  one. `/tab new [name]`, `/tab close` (after a confirm) and `/tabs` work in a
  space's topic. A topic the owner creates is a new space with an agent tab;
  closing a space's topic asks, then closes the space; deleting it closes the
  space. The old per-tab topics are deleted on the first start.
- Telegram `/exit` in a space's topic closes the space: its agents end, it
  leaves herdr and the topic is deleted. With one tab it acts at once; with
  more, one confirm button lists them. In General or the DM it says where to
  use it.
- Telegram `/help` everywhere (`/start` in the private chat too): every
  command with its syntax and an example, plus how messages pick a tab. Inside
  a space's topic it leads with the topic's commands. The `/` menu and the help
  come from one list.
- Telegram `/space` alone opens a wizard: one message, edited step by step,
  with buttons to make a space (a folder picker over `~` that never offers `~`
  itself, hidden folders or anything outside it, then the name; the space is
  made at once, with no message to the agent, and the message ends as
  "✅ name · ~/folder" with a "💬 Open name" button to the new topic), close
  one (a confirm listing its tabs) or list them with their tabs' states and a
  "💬 Open" button per space. `/space new <name> …` stays
  as the typed shortcut. Inside a space's topic, `/tab` alone gives New tab /
  Close a tab / Tabs. Only the owner's taps count; a wizard expires after 10
  minutes, one per chat.
- Telegram `/space` → New space asks the folder first, then the name: the
  folder's own name is offered as a button (`-2`, `-3`… when a space has it)
  and another can be typed. "🆕 New folder…" asks a folder name and makes
  `~/<it>`. The ForceReply prompt is deleted as soon as it is answered or
  cancelled, and the wizard's own text no longer repeats its question. `/tab`
  → New tab ends with a "💬 Open" button to the space's topic. A typed
  `/space new name folder task` still passes its task.
- A closed space's room whose deletion fails (a network error) stays in the
  bridge's store and the next sync deletes it, instead of being dropped and
  logged as deleted; the Telegram adapter forgets a topic only once it is
  really deleted.
- Telegram wizards know where they are. `/space` in a space's topic offers
  "Close this space" first (as `/exit`: at once with one tab, else a confirm
  listing them), with no picker of the other spaces. `/tab` offers "Close tab
  <the one you talk to>", plus "Other tab…" for the picker.
- Telegram buttons go one per row (two short ones share a row), so phones no
  longer cut their labels; wizard labels stay under 30 characters.
- Telegram commands sent with the bot's name (`/tab@bot`, from the `/` menu in
  a group) act exactly as without it. A command for another bot is ignored,
  never forwarded to an agent, and commands now work in a space whose topic
  has no tab yet.
- herdr-core's socket is found as `hc` finds it: `HC_TERMINAL_SOCKET` or
  `HC_SOCKET`, else the first that exists of `$XDG_RUNTIME_DIR/herdr-core/`,
  `/run/user/<uid>/herdr-core/`, the path herdr-core records in its
  `core.lock`, and the old `~/.local/state/herdr-core/default/default.sock`.
  On Linux the bridge used to look only at the last one and loop on "cannot
  connect" until `HC_TERMINAL_SOCKET` was set by hand. The bridge logs the
  socket it uses; `herdr-link doctor` shows it, or every place it looked.
- Telegram: an agent's replies and its progress messages are rich messages
  (Bot API 10.1+, `sendRichMessage`): its Markdown reaches Telegram as
  written, so headings, tables, task lists, footnotes, code blocks with their
  language, quotes, `<details>` and `==marks==` render instead of showing as
  raw pipes and hashes. The tab's label is its own first line, so a reply that
  starts with `# heading` keeps it. Raw HTML Telegram would drop shows
  literally (`<kbd>X</kbd>` as code). A long reply is split at 32768
  characters / 500 blocks between blocks, a heading kept with its section, a
  too-big code block cut by lines with its fence reopened. Buttons stay; if
  Telegram refuses a rich message, it is sent once more as before (HTML) with
  a warning in the log. Bot replies, wizards and the DM stay plain HTML, now
  cut at 4096 by the adapter (a `/screen` keeps its last lines).
- `layout = core`: Claude's "trust this folder?" is answered one key at a
  time, each after looking at the screen: `down` while the cursor is on "No,
  exit", `enter` only once it shows on "Yes", and once. Sending both keys
  together (or answering twice while the dialog lingered) could pick "No,
  exit", ending the agent and its new space at once.
- Telegram commands work in the group's General topic too (`/space new`,
  `/status`, `/space@bot …`), answered there.

## 0.6.5 (2026-11-04)

### Added

- Agents send files: a line `[file: /path]` in a reply (the form the
  owner's attachments reach the agent in) is taken out of the text and the
  file goes with the message, up to 8 MB, to adapters that take files; the
  others get its path ([agents](docs/agents.md#files)).

## 0.6.4 (2026-11-04)

### Added

- `hello` lists the agents the bridge can start (`agents`: name, emoji,
  logo), so a program can offer them without reading the `space new`
  command's choices.

### Changed

- A tab started by an adapter that named its agent (`thread.created` with
  `agent`) gets no "✳️ claude is starting in …" post: the program asked for
  it and needs no echo.

## 0.6.3 (2026-11-03)

### Fixed

- A question whose options have previews (shown beside a preview box) is
  answered from the chat: a press picks the option with its digit and Enter,
  where the digit alone only moved the cursor. Such a question has no "Type
  something", so writing in the thread closes the form and sends the text as
  a message.

## 0.6.2 (2026-11-03)

### Fixed

- The Herdr bar's panel opens under the bar, not wherever the pointer last
  was in the main window.
- A space nobody named gets its room named as herdr shows it, after where its
  terminal is now (its repo or folder), and the room follows a `cd`. It was
  named after the folder the space was made in (`~`).
- A tab nobody named is called by its place (1, 2…), as in herdr. Its empty
  name crashed the bridge, which then made a new room on every restart.
- A message the chat protocol refuses fails on its own instead of stopping
  the bridge.
- Discord: a rename or topic change held by Discord's rate limit is
  postponed to the next sync, as intended. It failed the whole sync, because
  discord.js names that error after its route.

## 0.6.1 (2026-11-03)

### Changed

- The package ships compiled JavaScript instead of TypeScript run through
  tsx: installing no longer pulls in tsx and esbuild, and npm no longer
  warns about esbuild's install script.

## 0.6.0 (2026-11-03)

### Added

- **Install with an agent:** tell your coding agent "Read
  https://thl-ai.github.io/herdr-link/install.md and install herdr-link for
  me." It checks your computer, installs what's missing (asking first),
  walks you through the bot and checks the result; the bot token never goes
  through the agent. On the site as
  [Install with an agent](docs/install-with-an-agent.md).
- **Adapters that drive agents.** The Chat protocol gains what a program
  (not only a chat app) needs to run agents through herdr-link:
  - `space.create`: make a herdr space, with a first tab running an agent on
    a task; answers with its room and thread;
  - `thread.created` takes `agent` and `task`: the tab starts at once with
    that agent and its first message;
  - `room.deleted`: deleting a space's room closes the space in herdr. On
    Discord: delete a space's category, and the space closes; its channels
    go to the archive;
  - `thread.status` (with the new `status` capability): every agent's state
    as data, on each change.

## 0.5.0 (2026-11-03)

### Added

- **Question forms in the chat.** When Claude Code asks with its question
  form (AskUserQuestion), each question arrives in the tab's thread with its
  options as buttons: one tap for a single choice, check marks and Next for
  a multi select, Submit at the end. Write your own answer in the thread
  instead; on a multi-select question that closes the form and your words go
  to the agent as a message. Answered in herdr, the buttons go away.
- **At the desk or away.** At the desk, messages still arrive in the chat,
  without a push (Discord's silent messages, Telegram's
  `disable_notification`); away, every message pushes as before.
  `herdr-link desk on | off`.
- **A bar in the Herdr window** (`herdr-link mod install`): whether the link
  works (green, yellow, red), your chat apps, the desk switch. Click it for
  the panel: turn a chat app or its DM status on and off, update the hooks,
  restart, run the doctor, read the log.
- `herdr-link status [--json]`: what the running bridge reports (chat apps
  connected or their last error, the hooks, the desk switch), from
  `~/.local/state/herdr-link/status.json`.
- `herdr-link adapter <name> on | off` and `herdr-link adapter <name>
  dashboard on | off`: change one line of the config, keep the rest
  (comments too), restart the service.
- `herdr-link service restart`.
- Chat protocol: optional `silent` on `message.post` and `ask`. Adapters
  that can't post silently post normally.

## 0.4.0 (2026-11-03)

### Added

- **Telegram**, built in (`herdr-link-telegram`): every herdr tab is a topic
  `✳️space / tab` of one forum group; the bot's private chat is the control
  room. Buttons, a `/` command menu, files. Deleting or closing a topic
  closes its tab.
- `herdr-link telegram`: finds the group and user ids, checks Topics and the
  bot's admin rights, prints the config section.
- **Progress on long turns:** a turn still working after 45 s gets one
  status message in its thread, edited live with the time spent and the
  agent's latest notes, shrunk to "✅ worked 12 min" at the end. The hook
  also runs on `PreToolUse` now: run `herdr-link hooks install` again.
- New threads in chat apps without rooms: the name says the space
  (`✳️api / fix`), or the bot asks which. Messages written before the tab
  is up become its agent's first task.
- `enabled = false` and `dashboard = false` in an adapter's section.

### Fixed

- The DM dashboard was reposted after every layout change; it is now edited
  in place and reposted only when the old message is gone.

## 0.3.4 (2026-11-02)

### Added

- `herdr-link init` installs herdr when it is missing (after asking).
- A [roadmap](docs/roadmap.md) to 1.0, and Getting started on the site.

## 0.3.3 (2026-11-02)

### Fixed

- No stalls behind Discord's rate limits: a rename Discord postpones is
  skipped and retried by the next sync, and every call to an adapter times
  out after 30 s.

## 0.3.2 (2026-11-02)

### Fixed

- `herdr-link doctor` waits out Discord's rate limit (it shares the bot
  token with the running bridge) instead of failing.

## 0.3.1 (2026-11-02)

### Added

- The site: a landing page and the docs, on GitHub Pages.
- Docs for agents: adding one, finding its keys.

## 0.3.0 (2026-11-02)

### Added

- Docs: configuration, agents, writing an adapter (the protocol, examples,
  a small Python adapter), troubleshooting.
- `herdr-link doctor --fix [--yes]`: every check knows its fix (hooks, the
  service, Discord's Message Content intent, starting herdr-core, `init`).
- Adapters without rooms: tabs become top-level threads `<space> / <tab>`.

## 0.2.0 (2026-11-02)

### Added

- **Split tabs:** several panes share their tab's thread; their messages are
  signed, a reply goes back to the pane that wrote the message, a leading
  agent emoji picks that agent, else the bot asks "Who is this for?".
- **Several machines:** spaces on another herdr machine carry its name; a
  `machine` setting names this computer when herdr-link runs on several.

## 0.1.1 (2026-11-02)

### Changed

- Published through npm trusted publishing, with provenance.

## 0.1.0 (2026-11-02)

First release: herdr spaces as private rooms and tabs as threads on
Discord, agent replies through a shared hook, permission prompts with
Allow / Allow always / Deny, new tabs from new threads, an archive for
closed tabs, `/screen`, `/status`, `/space new`, the DM control room. The
`herdr-link` CLI: `init`, `doctor`, `service`, `hooks`.
