# herdr-link

Control the coding agents running in herdr from a messenger. Discord already gives us a server, a phone app, push notifications,
history, buttons and slash commands, so instead of building a mobile client we
link herdr-core to chat apps through adapters.

Personal notes for the maintainer's own machine live in `CLAUDE.local.md`
(git-ignored). Code, comments, commits and docs are in English.

## Commands

```
pnpm typecheck        # tsc --noEmit
pnpm test             # vitest
pnpm schema           # regenerate schema/chat.openrpc.json (a test checks it)
pnpm start            # the bridge in the foreground (= herdr-link run)
```

The `herdr-link` CLI (`src/cli/`): `setup` (`install.ts`, Telegram, for
agents and people, no sudo: `npx -y @ikaros-labs/herdr-link@latest setup`
pins a copy into `~/.local/share/herdr-link/<version>` with `current` /
`previous` links and shims in `~/.local/bin`, checks the bot / group / owner
and stops with the owner's Telegram steps, writes `.env` and merges
`config.toml` (`setKey`, comments kept; `[agents.codex]` when Codex is installed), hooks through `current`, service with
absolute paths, `HC_SOCKET`, `NODE_OPTIONS` ipv4first, linger tried without
sudo; waits for the login in `status.json`, runs the pinned `doctor`, posts in
the group; `--json`, `--dry-run`, exit codes in `INSTALL.md`), `upgrade` /
`rollback` (pin or pick a version, then run that version's `setup`),
`uninstall [--purge]`, `init` (setup wizard: token, intent, owner
and guild found through the Discord API, agents on PATH, config + `.env`,
hooks, service; Discord only), `telegram` (reads the bot's recent updates:
groups with topics/admin checks and user ids, prints the config section),
`status [--json]` (reads `status.json`; the service, versions and last log lines), `desk on | off`, `adapter <name>
on | off` / `adapter <name> dashboard on | off` (one line of the TOML, then a
service restart), `mod install | uninstall` (the herdr-app bar),
`doctor [--fix] [--yes]` (shows the herdr-core socket it found, or where it
looked; every check knows its fix: hooks,
service, Message Content intent, `hc server start`, `init`; installing herdr
through its official script `curl -fsSL https://releases.herdr.dev/core/install.sh | sh`
(app: `.../app/install.sh`) only after asking), `run`, `service install | uninstall | status |
logs | restart` (launchd on macOS, a systemd user unit on Linux, both through the
user's login shell with this Node), `hooks install | uninstall`. In a checkout
the pnpm scripts `hooks:install`, `service:install`… call it.

`CHANGELOG.md` (Keep a Changelog): every user-facing change goes under
`## Unreleased` as it lands; a release renames that to `## <version>
(date)`, and the release workflow refuses a tag without its section and uses
it as the GitHub release notes. It is also a page of the site.

Published to npm as `@ikaros-labs/herdr-link` (this fork; upstream is
`@thl-ai/herdr-link`, and `herdr-link` is taken by an unrelated package) by `.github/workflows/release.yml` on a `v*` tag matching
`package.json`, through npm trusted publishing (OIDC from GitHub Actions; no
npm token, provenance included). The package ships JavaScript compiled
into `dist/` (`pnpm build`, `tsconfig.build.json`, run by `prepack`; imports
rewritten from `.ts`), not the sources: no tsx or esbuild for users (npm 11
warns about esbuild's install script). `files` in `package.json` lists what
goes in. CI runs on Ubuntu and macOS, and installs the packed tarball once.

## Architecture

```
 adapter processes (any language)     Discord   Telegram   ...
        ⇅ JSON-RPC over stdin/stdout (the Chat protocol)
 bridge core: Space ↔ Room, Tab ↔ Thread, routing, prompts, archive
        ⇅ JSON-RPC over the hc unix socket          ⇅ herdr-app CLI
 herdr-core (terminals, statuses, send/keys/read/put, events, docs)
        ⇡ one JSON line per agent turn
 shared agent hook (Codex `Stop`, `PreToolUse`, `UserPromptSubmit`; Claude Code / Grok `Stop`, `StopFailure`, `Notification`, `PreToolUse`; Claude Code `UserPromptSubmit`)
```

Rule: the bridge core never says "Discord", "channel" or "category". It speaks
Room / Thread / Place / Action / capabilities; platform specifics stay in
adapters. Each port is an Effect `Context.Service`; tests use fakes.

- `src/protocol/`: the Chat protocol. `Chat.ts` (types), `Methods.ts` (method
  tables), `JsonRpc.ts` (envelope, error codes), `Rpc.ts` (method defs),
  `Peer.ts` (bidirectional JSON-RPC over a line `Transport`: notifications in
  order, requests concurrently, a handler may call back), transports for
  stdio, unix sockets and in-memory pairs, `OpenRpc.ts` (the export).
- `src/chat/`: the `Chat` port. `Adapters.ts` spawns one process per
  `[adapters.*]` section (`AdapterProcess.ts`: `hello`, stderr to the log,
  restart with backoff, not after InvalidConfig / UnsupportedProtocol; only
  the env vars listed in `env` plus PATH, HOME, LANG…; built-in adapters are
  resolved by bin name).
- `src/core/`: the `HerdrCore` port (`call` over `Methods.ts` on one shared
  connection reopened after a core restart; `events`: a snapshot, then decoded
  events, a fresh snapshot after a reconnect or `missed`), `Spaces.ts` (the
  `herdr-app` document), `HerdrApp.ts` (`herdr-app do tab.new / tab.close /
  space.new`), `CoreLayout.ts` (the same without the app: edits the
  `herdr-app` document with version retries, `terminal.run` with the
  `herdr.space` / `herdr.tab` labels and no parent; config `layout = auto |
  core | app`).
- `src/bridge/`: `Bridge.ts` (the router, one loop over core events, chat
  events, hook messages and timers, so its state needs no locks), `Store.ts`
  (id mapping in the core doc `herdr-link`), `Hooks.ts` (the hook socket),
  `Commands.ts`, `Text.ts` (splitting at `maxText`, code fences balanced),
  `Settings.ts` (the machine settings: config `[settings]`, overridden by
  `settings.json`, read on use), `Modes.ts` (Claude's footer → its permission
  mode; shift+tab one key per footer read), `Codex.ts` (what is
  particular to Codex: titles, screens, dialogs; pure).
- `src/adapters/discord/main.ts`: the Discord adapter, its own process.
- `src/adapters/telegram/`: the Telegram adapter (`main.ts`: Bot API through
  `fetch` and long polling, no SDK; `Text.ts`: Markdown → Telegram HTML,
  rich Markdown made safe and split (`richMarkdown`, `splitRich`), command
  arguments parsed from text, the `/` menu; `SettingsWizard.ts`: `/settings`).
- `src/cli/`: the `herdr-link` command (`main.ts` dispatches; `init`,
  `doctor`, `service`, `hooks`, Discord REST for setup, local probes).
- `docs/`: user docs (configuration, agents, writing an adapter,
  troubleshooting). `docs/install-with-an-agent.md` is written for a coding
  agent installing herdr-link; the site also serves it raw as `/install.md`
  (the link people give their agent), so it uses absolute links and must
  match what the CLI really asks. Keep them true to the code; the README stays chat-agnostic
  (Discord is the built-in adapter, not the product).
- `src/bridge/LocalState.ts`: `~/.local/state/herdr-link/state.json` (the
  desk switch, written by the CLI and the mod, read on every post) and
  `status.json` (written by `main.ts` on a change, at least every 30 s);
  `settings.json` beside them (`Settings.ts`, written by `settings.set`).
- `mod/herdr-link/`: the herdr-app mod (gpui-kit JS, not TypeScript; types in
  `~/.config/herdr-app/*.d.ts`). A kept `window` overlay (shipped layouts
  refuse new blocks), opened by `mod install` with `herdr-app do mod.open`;
  `link.js` (node, bin, state paths) is written at install. Check it with
  `herdr-app check <folder>`; a click target must stop mouse-down
  propagation or the press drags the window.
- `hooks/herdr-link-hook.mjs`: the shared agent hook (plain Node, fast). `bin/`:
  entry points runnable from anywhere (`bin/load.mjs`: `src/` through tsx in
  a checkout, `dist/` in the package; `herdr-link` loads
  `~/.config/herdr-link/.env`, or a `.env` in a checkout).

## Behaviour

- **herdr is the source of truth.** A herdr space → a private room (Discord:
  a category only the owner and the bot see), each tab → a thread named
  `<agent emoji> <label>`. Names as herdr-app shows them: an unnamed space is
  called after where its first terminal is now (the terminal's `where`
  label, "ram / main"; a `labels` event that changes it resyncs); a tab's
  label (`Labels.ts`) is its name given in herdr (tab, else terminal `name`;
  made-up names like `2`, `✳️2`, `claude`, `new` don't count), else its
  agent terminal's title (glyphs/spinners stripped; "Claude Code", shells,
  paths skipped), else its place (1, 2…). A title change renames a thread at
  most once per 10 min (`Renames`, in memory; trailing rename at the window's
  end; `HERDR_LINK_RENAME_WINDOW_MS` for tests); a given name goes at once. Rooms and threads made by hand are never touched. An
  adapter without `rooms` gets top-level threads named `<space> / <tab>`, and
  a closed tab's thread is deleted (no archive); so is one of an adapter with
  `archive: false`.
- **Telegram: a topic per tab (setting `topics = tab`, default) or per space
  (`space`).** Read at `hello` (`settings.get`); `/settings` changing it makes
  the adapter confirm its updates and exit, the bridge restarts it, and the
  sync moves everything: `room.ensure` answers a new room id, the bridge
  ensures the threads (saving at every changed id), then `room.delete`s the
  replaced room (store `retired` until done). Tab mode: rooms are `s…` ids
  in the adapter's memory (no topic; `📦 archive` is one too), a thread is
  the topic id, named `<space> · <label>` (128 max); `capabilities.archive`
  true, so a closed tab's topic is closed (`thread.ensure` without a name)
  and deleted by the sweep (`closed = archive`; with `delete` the sync deletes it at once); `/tab close` and closing the topic send
  `thread.deleted` with `archive: true`; an owner-made topic and a General
  task (or `/tab new` there) ask "Which space?" (`tg:in:` / `tg:nt:`), the
  picked topic's early messages replayed after `thread.created`. Never
  deletes General (1) or a non-numeric id.
- **Telegram, topic per space.** Rooms are forum topics; a tab is a thread
  `<topic>:<key>` inside one (`Topics.ts`): its posts start with `**label** ·`,
  the owner's message goes to the replied-to tab, else the one last replied
  to, else the most recently active (`thread.status`). `/tab new|close`,
  `/tabs`, `/exit` (closes the space: `room.deleted`, and the bridge's next
  sync deletes the topic; confirm only with 2+ tabs), `/settings` and `/help`
  (`Help.ts`: menu and help from one list) are the adapter's own, never
  forwarded; `//x` goes to the agent as `/x`, checked before anything else
  (Telegram marks no command in it); `/settings` in the DM or General opens
  `SettingsWizard.ts` (buttons `c:<id>:<action>`, typed values by ForceReply),
  in a topic it answers with a `?start=settings` link to the DM; text edits of
  one message wait 3 s since its last (a newer one replaces a waiting one;
  edits with buttons go at once);
  `/space` and `/tab` alone open a wizard (`Wizard.ts`: a pure state
  machine; one message edited step by step, buttons `w:<id>:<action>` with
  the state in memory, one per chat, 10 min; a button per other agent when the config has several; folders only inside `~`,
  symlinks resolved, `~` itself too; New space: folder, then name
  (default the folder's, `home` for `~`, `-2`… if taken), then made at once with no task
  and a "💬 Open" URL button (`https://t.me/c/<group without -100>/<topic>`;
  also under List and New tab), "🆕 New folder…" makes `~/<typed>`; in a space's topic `/space` offers
  closing that space first, `/tab` the addressed tab); `/x@bot` is
  normalised to `/x` before anything else (`withoutBotName`); buttons go one
  per row, two only when both are short (`buttonRows`); an owner-made topic → `space.create` (its
  `room.ensure` takes that topic); closing a space's topic asks first. A stored
  thread that is a bare topic id (per-tab topics) is deleted and replaced on
  the first sync (that is the move from a topic per tab).
- **Owner → agent:** a message in a tab's thread → `terminal.send` to the tab's
  agent terminal (attachments via `terminal.put` first), then the `ack`
  setting: `message` (default) posts a silent "⏳ on it…" reply that is the
  turn's progress message (kept as it is until 45 s, then edited like one) and
  is deleted (`message.delete`; MethodNotFound → edited to the one-liner) when
  the turn ends (Stop hook, `done`, `blocked`), so the reply or the prompt is
  a new message that pushes; none if the turn already shows one; one the
  agent never starts on goes after 60 s. `reaction` = 👀, `none` = nothing; a
  program that is no agent always gets 👀. `blocked` / `finished` errors are
  answered in the thread.
- **Voice notes:** an attachment with `kind: "voice"` (Telegram `voice`,
  `video_note` as `.mp4`) in a thread is transcribed off the loop
  (`Transcribe.ts`, OpenAI `gpt-4o-transcribe`, no language, 60 s, ≤ 25 MB,
  key `OPENAI_API_KEY` in the bridge's env only), the transcript posted as a
  silent "🎙 …" reply that stays, then routed back through the loop
  (`voiced`) as text: caption, then the `[Voice message, auto-transcribed…]`
  line and the transcript; the file is not passed on. Failure → "⚠️ Couldn't
  transcribe: …" and nothing typed. A new thread's tab start waits for its
  voice notes; a Telegram new topic's voice notes go in `space.create`'s
  `voice`. Threads not ours are never transcribed; the DM isn't either.
- **Split tabs** (several panes in one tab) share the tab's thread. With more
  than one live pane, the bridge signs each pane's messages ("✳️ claude ·
  …", numbered when two look alike) and routes the owner's message: a reply →
  the pane that posted the replied-to message (remembered in memory, last
  2000), a leading agent emoji → that agent's pane (emoji stripped), only one
  pane → it, else an `ask` "Who is this for?" with the panes.
- **Machines:** a space on another herdr machine (`hc machine add`; the space's
  `machine` in the `herdr-app` doc) has its room named `api · build-box`. With
  herdr-link on several computers, each runs its own bot (two bridges on one
  bot would both answer the DM and commands; a bot cannot see another bot's
  private categories, so this is not detected) and sets `machine` in its
  config: its rooms and its archive get that suffix. Room names with the
  machine are also used in the dashboard, topics and quick-task choices.
- **Agent → owner:** the hook's `Stop` reply goes to the thread. `done` without
  a hook reply within 4 s → "✅ Done"; `blocked` → "⚠️ Needs you". A reply's
  own lines `[file: /path]` (absolute or `~/…`, ≤ 8 MB, not in code blocks;
  the form the owner's attachments reach the agent in) are taken out and the
  files posted with it; an adapter without `files` gets the paths.
- **Progress:** a turn still `working` after 45 s gets one status message in
  its thread ("⏳ working · 6 min" and the agent's last 3 notes: the first line
  of its text between actions, which the hook reads from the transcript's end
  on `PreToolUse`). It is edited, never reposted (edits don't push), at most
  every 15 s and only on a change; `blocked` shows "⏸ waiting for you"; at
  the end it shrinks to "✅ worked 12 min" / "⏹ stopped after 3 min". Quick
  turns get none. With `ack = message` it is deleted at the end instead (and
  on `blocked`, before the prompt). In memory: after a restart a working agent
  starts a new one.
- **Permission prompts** (`blocked` + kind `permission`) → Allow / Allow
  always / Deny buttons for the keys the agent has in config, sent with
  `terminal.keys`; the message is edited to the outcome, or to "answered in
  herdr". Grok's "trust this folder?" question gets only a Trust button (`trust`
  keys); Claude Code's (2.1.358: `blocked` / `permission`, "trust this folder",
  a menu without digits; in `~` Yes lasts one session) gets Trust / Don't
  trust, answered by its cursor (`answerFolderTrust`), `esc` = No, Claude
  exits. A prompt that came before its tab had a thread is posted when the
  layout has the tab (`repostPrompts`). One open prompt per terminal, in
  memory; after a restart the snapshot reopens prompts still blocked and stale buttons are cleared.
- **Question forms** (Claude Code's AskUserQuestion): the hook's `PreToolUse`
  brings the questions, `blocked` + kind `question` says the form is on
  screen (up to 1.5 s apart, either order; without the hook's copy the plain
  "⚠️ Needs you" goes out). One message per question, options as buttons:
  single select → its digit (moves on; the only question submits), multi
  select → digits toggle, Next/Submit → `tab`; a form of several questions or
  a multi select ends on a review screen → `1`. A message in the thread is the
  owner's own answer: single select → the "Type something" digit, then
  `terminal.send` with `force`; multi select can't take typed text (digits go
  into it), so `esc` closes the form and the text is sent as a message. Keys
  that change the screen are 400 ms apart, in a fork. In memory only.
- **New threads:** a thread the owner creates in one of the bot's space rooms
  → a new tab there (`herdr-app do tab.new`). A leading agent emoji (`✳️api`,
  compared without U+FE0F) picks the agent; otherwise "Who works here?" with
  buttons and logo reactions. Without rooms, the name says the space
  (`✳️api / fix`), else "Which space?" first. The tab starts 2 s after the
  thread appears (scheduled through the loop's own input queue), and messages
  written in the thread until then (or while a question is open) become its
  agent's first task (`task` of `tab.new`): Telegram creates a topic only
  together with its first message. The thread is linked before the layout
  change lands, so the sync renames it instead of making another.
- **Closed in herdr:** with the setting `closed = delete` (default) a tab's
  thread is deleted at once, and the archive (left from before, or from
  `archive`) is emptied and its room deleted on the next sync (a switch syncs
  at once); with `closed = archive` it moves to `📦 archive` and is deleted
  after 7 days (hourly sweep, at most 45 kept). A closed space's room is
  deleted. An empty layout archives nothing (likely the app restarting).
- **Deleted by the owner:** the tab is closed in herdr (`tab.close`, else
  `terminal.kill`). The bot's own creations and deletions are never reported
  back by the adapter.
- **Commands:** `/screen` (the tab's screen), `/status`, `/space new name
  folder agent? task?`, `/mode [bypass|edits|manual|plan|auto]` (a Claude tab
  only: the footer read with `terminal.read`; buttons `mode:<terminal>:<mode>`
  in the command's reply; a switch forks, presses `shift+tab` once, polls the
  footer until it changes (2.5 s), and stops on the target, back at the start
  (not in the cycle: it depends on the start mode), or after 6; no key without
  a readable footer).
- **Desk prompts:** the hook's `UserPromptSubmit` (Claude Code and Codex; Grok's
  hook file lacks it) → `postToTab` silent "**🖥 you** ·" + the prompt
  quoted, cut at 3500 (`deskPrompt`), unless the bridge typed it: `typed`
  remembers each `terminal.send` (and a `newTab` / `newSpace` task, any
  terminal); a prompt with the same folded text within 30 min, or any in that
  terminal within 10 s, is ours (each entry once). Setting `mirror`. Local
  slash commands (`/clear`, `/model`) never fire it; `/init` does.
- **Background-task notices:** Claude Code's own `<task-notification>`
  prompts (UserPromptSubmit, captured on 2.1.353: statuses `completed`,
  `failed`, `killed`, `stopped`) become one silent line each
  (`TaskNotices.ts`, setting `task_notices` `compact` | `off`); the rest of
  the prompt is mirrored as a desk prompt. A desk prompt with `<`, `\` or a
  backtick goes as a code block (Telegram's rich messages drop `\<tag>`, the
  backslash left).
- **Settings** (`/settings`): `ack`, `mirror`, `claude_mode`, `claude_model`, `folders`, `topics`, `closed`, `task_notices`
  (`Settings.ts`; `settings.get` / `settings.set`). Claude agents (program or
  template `claude`) get `--permission-mode` / `--model` unless their argv has
  them (or `--dangerously-skip-permissions`); `defaultFolder` and the wizard's
  picker use `folders` (the picker never goes above it).
- **DM = control room:** a dashboard message edited at most every 10 s (edits
  don't push; reposted only when the edit says NotFound; `dashboard = false`
  in an adapter's section turns it off, editing the last one to say so once)
  and quick tasks: a DM text → "where?" with the spaces → a new tab whose
  agent gets the text as its first message.
- **At the desk / away:** while `state.json` says `desk`, every
  `message.post` and `ask` carries `silent: true` (Discord
  SuppressNotifications, Telegram `disable_notification`); edits never push
  anyway. Switched from the Herdr bar or `herdr-link desk`.
- Later idea: give a client read-only access to one project channel.

## Chat protocol (v1)

JSON-RPC 2.0, one message per line, both sides send requests and
notifications; stderr is the adapter's log. Exported for adapter authors as
`schema/chat.openrpc.json`.

- Bridge → adapter: `hello` (first: protocol version, the adapter's config
  section, the commands to register, `agents` {name, emoji, logo?}, optional
  in the schema since older bridges lack it; the adapter validates its config,
  connects and answers with name, version, capabilities), `room.ensure`,
  `room.delete`, `thread.ensure` (create, or reuse by id: move, rename),
  `thread.delete`, `message.post` (text, files, actions), `message.edit`,
  `message.delete` (MethodNotFound if the platform can't), `react`, `ask` (returns at once; the answer comes as `action.pressed`,
  button or reaction).
- Adapter → bridge: `thread.created` (`agent?`, `task?`: a program starts a
  tab at once), `thread.deleted`, `room.deleted` (closes the space),
  `message.received`, `reaction.added`, `action.pressed` (notifications),
  `command.invoked` (request; the result is the reply, `actions?` its
  buttons), `settings.get` / `settings.set` (requests: the machine settings
  with their source and choices), `space.create`
  (request: the space, its room and first thread linked before the layout
  change lands, like `startTab`).
- Bridge → adapter notification `thread.status` (`thread`, `terminal`,
  `state`, `kind?`, `text?`), only with `capabilities.status`: on every state
  change, `gone` when a live terminal is removed, and every agent's state
  right after `hello`.
- Not every adapter is a chat app: a program with its own interface (a
  pipeline, a board) is an adapter that drives agents through the same
  protocol.
- A message lives in a `Place`: a thread, or `direct` (the owner's DM). Ids are
  opaque strings the bridge stores and never parses. The bridge splits text at
  `capabilities.maxText`. The adapter authenticates its senders (owner check);
  the bridge trusts only the adapters in its config.

## Config

`~/.config/herdr-link/config.toml` (or `$HERDR_LINK_CONFIG`, or `herdr-link
run <path>`), written by `herdr-link init`, decoded with Effect Schema,
unknown keys rejected. Secrets live in `~/.config/herdr-link/.env` (0600) or a
checkout's `.env`, never in the TOML. See
`config.example.toml`. `[settings]`: the machine settings' defaults. Bridge keys of an adapter section: `command`, `env`,
`enabled` (false: not started), `dashboard` (false: no DM dashboard); the
rest goes to the adapter in `hello`. Agent keys verified live:

- Claude Code 2.1.316: `1` Yes, `2` Yes and don't ask again, `3` auto mode,
  `4` No, `esc` cancels (= No; status goes `idle`, not `done`). A new folder
  first shows a trust dialog (no herdr status then; 2.1.358 has one).
- Claude Code 2.1.352 modes (footer): "⏵⏵ bypass permissions on (shift+tab to
  cycle)", "⏵⏵ auto mode on", "⏸ manual mode on · ? for shortcuts", "⏵⏵ accept
  edits on", "⏸ plan mode on". shift+tab (`terminal.keys` `shift+tab`) cycles
  bypass → auto → manual → accept edits when started in bypass (no plan:
  `/plan`), plan → auto → manual → accept edits when started in plan.
  `--permission-mode` takes acceptEdits, auto, bypassPermissions, manual,
  dontAsk, plan; `--model` an alias (fable, opus, sonnet) or a full name. With
  bypass as the default, a first plain `claude` may ask once whether auto mode
  should become the default (esc keeps bypass).
- Claude Code 2.1.317 AskUserQuestion: a tab bar (questions, Submit) when
  there are several; `1`..`n` pick (single select, moves on) or toggle (multi
  select, cursor stays), `n+1` "Type something" (single: cursor there, typed
  text + Enter answers), then "Chat about this" (declines the form); `tab`
  next; review screen `1` Submit answers, `2` Cancel; `esc` cancels.
  `terminal.send` refuses a blocked terminal unless `force`. Options with
  previews (a preview box beside the list): a digit only moves the cursor,
  `enter` picks, no "Type something" (the hook marks such a question
  `preview`).
- Grok Build: `1` always-approve everything (never send), `2` always allow this
  command, `3` Yes, `4` No (goes `idle`), `5` never allow; digits act at once.
  Safe commands run without asking. A new folder asks "trust this folder?"
  (`y` / `n`, reported as `permission`). Signed out: `auth` / "Sign in to Grok".

## Security

- Every inbound message, reaction, button and command is checked against the
  owner's user id in the adapter: channel access means code execution.
- Nobody else on the server should have Administrator / Manage Channels /
  Manage Roles. Restrict the slash commands in Server Settings → Integrations.
- The hook socket is `0600` in a `0700` directory; one bridge per user (it
  exits if the socket already answers).
- Don't send secrets through the bridge; the chat platform sees everything.

## herdr-core facts

- JSON-RPC 2.0, one message per line; unix socket found as `hc` 0.1.21 finds
  it (`core/Socket.ts`): `$HC_TERMINAL_SOCKET` (set inside herdr terminals) or
  `$HC_SOCKET`, else the first that exists of
  `$XDG_RUNTIME_DIR/herdr-core/<HC_SESSION|default>.sock`,
  `/run/user/<uid>/herdr-core/…` (hc's fallback without `XDG_RUNTIME_DIR`),
  the path the core wrote into `<state>/herdr-core/<session>/core.lock` (any
  platform; macOS's runtime folder is undocumented), then the old
  `~/.local/state/herdr-core/default/default.sock`. `hc` with an `HC_SESSION`
  that has no core starts one. Full schema: `hc schema`. Handshake `hello` with
  `generation: 1`.
- After `events.subscribe` a plain connection carries **only** notifications,
  so subscriptions use their own connection. Notifications: `event`
  `{seq, type, terminal?, data}`, `heartbeat` `{seq}` every 15 s, `missed`.
  Event `data` on core 0.1.15: `created` → Terminal, `status` →
  `{status, records, reported}`, `title` → `{title}`, `labels` → `{labels}`,
  `foreground` → Foreground or null, `keep` → `{keep}`, `finished` →
  `{exit_code, finished_ms, reason, signal}`, `removed` → `{}`, `doc` →
  `{name, version}`.
- Errors: code -32000 with `data.kind` (`not_found`, `finished`, `blocked`,
  `conflict`, `unavailable`, …).
- Spaces and tabs live in the core document `herdr-app`: `spaces[] {id, name,
  folder, tabs[] {id, name, root}}`, `root` a pane tree (`row` / `block` with
  `content.terminal`). A tab can hold several terminals. The home space has
  `name: ""` (shown as `~`).
- Every herdr terminal has `HC_TERMINAL_ID` in its env. `terminal.send` from an
  API client without `caller` arrives as plain text (`hc send` from a terminal
  wraps it in `<hc from="t7">`).
- herdr-core starts programs without the user's interactive shell setup, so
  the bridge runs through `zsh -lic`; herdr-app wraps `argv` in the user's
  login shell itself.
- herdr-app CLI: `herdr-app do <command> '<json object>'` prints JSON, exit 0,
  or `{"error": …}` and exit 1; needs the app window running.

## Codex (0.180.0, verified live 2026-12-27)

- **Hooks run in a daemon** (`app-server`) shared by all tabs, with the
  environment of the tab that started it: `HC_TERMINAL_ID` there is wrong, so
  the hook (`--codex`) sends `session` / `cwd` and no terminal. The bridge
  (`findTerminal`) binds a session to a terminal at `UserPromptSubmit`: a Codex
  terminal whose turn began just then and whose screen shows the prompt (cwd
  breaks a tie); a `Stop` without a binding (bridge restarted) goes by the
  reply on screen. Not exactly one → posted nowhere, logged.
- **Trust:** Codex runs a hook only after its user trusted its definition
  (`[hooks.state."<file>:<event>:<group>:<handler>"] trusted_hash` in
  `config.toml`, event in snake case). `cli/hooks.ts` only reads and compares
  it (status `untrusted`). **Never write it, never pass
  `--dangerously-bypass-hook-trust`.** The definition is byte-stable through
  `current`, and a right entry is never moved.
- **Title:** `<spinner> <thread name> | <project>` (`project-name`: git root,
  else the folder with `.codex`, else cwd; 48 / 24 characters, `...`), blocked
  `[ ! ] Action Required | …` blinking with `[ . ]`. New session or `/new`: the
  project alone → the thread keeps its stored `label` (`Store.ThreadEntry`).
  The name is the raw prompt for ~2 s, so a new one must hold 10 s.
- **Approvals:** `blocked` / `permission` without a message; the screen is read
  0.4 s later (`Codex.approval`) for the text and the keys it names: `y`, `p`
  or `a` (always), `esc`. Digits are not safe (option 2 may be another thing).
- **Questions** (`request_user_input`, Plan mode): the AskUserQuestion shape; a
  digit picks and moves on, the last submits, no review; `esc` interrupts.
- **Dialogs:** at startup the status is null and `records` has `startup/trust`,
  `startup/hooks` or `startup/update`; a digit moves the cursor, Enter
  confirms, so pasted text + Enter would answer it: nothing is typed then.
  After a plan "Implement this plan?" shows while the status is `done` (`esc`
  first). The start animation makes `terminal.send` answer `unavailable`
  ("still starting"): retried.
- **Rollout** (`transcript_path`): notes are `event_msg` / `item_completed`
  items `AgentMessage` with `phase: "commentary"`, a plan is an item `Plan`
  (`last_assistant_message` is then empty). Only items of the hook's own
  `turn_id` count; another shape gives no note. A failed turn has no hook:
  status `error`.
- `test/e2e/telegram-codex.mjs` runs two real Codex tabs in a `CODEX_HOME` of
  its own.

## Agent hooks

- Claude Code and Grok share the hook format. Grok's global hooks live in
  `~/.grok/hooks/*.json`; docs in `~/.grok/docs/user-guide/10-hooks.md`.
- `Stop` carries the final reply: `last_assistant_message` (Claude Code; else
  read `transcript_path`) or `lastAssistantMessage` (Grok, which also fires a
  session-end `Stop` with `reason` ≠ `end_turn`). Subagent stops carry
  `agent_id` / `subagentType` and are skipped.
- `PreToolUse` fires before every tool call (no matcher = all tools); the hook
  reads only the transcript's last 256 KB (transcripts reach tens of MB) and
  waits at most 0.5 s for the bridge. In a Claude Code transcript the text
  between actions is its own `assistant` line, written before the `tool_use`.
- `UserPromptSubmit` (Claude Code 2.1.352): `prompt`, at submit time (a prompt
  queued during a turn fires when queued); waits for the hook, whose stdout
  would be added to the prompt, so the hook prints nothing and waits 0.5 s.

## Stack

Node 24, pnpm, TypeScript 7 (`tsc --noEmit`, strict,
`exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`,
`verbatimModuleSyntax`, `.ts` imports), tsx in development, Effect 4, vitest 5 +
`@effect/vitest`, discord.js 14. Effect 4 differs a lot from v3: read
`node_modules/effect/AGENTS.md` and its ai-docs before writing Effect code.

Telegram (Bot API, verified live 2026-11-03): one forum supergroup, the bot an
admin with Manage topics; `owner` / `group` in the section, `TELEGRAM_TOKEN`.
A topic is created by clients only with its first message
(`forum_topic_created`, then that message). Bots never hear of a deleted
topic: `editForumTopic` with the same name answers `TOPIC_NOT_MODIFIED` for a
live one and `TOPIC_ID_INVALID` for a deleted one, so the adapter checks its
topics every minute and reports `thread.deleted`; a closed topic
(`forum_topic_closed`) is reported at once and then deleted. Sending to a
deleted topic fails ("message thread not found"), never lands in General. In
a topic, a message that replies to nothing has `reply_to_message` = the
topic's creation message. A tab's posts (agent replies, progress) are rich
messages (Bot API 10.1+, verified live 2026-12-18): `sendRichMessage` with
`rich_message: {markdown}` (GFM: headings, tables ≤ 20 columns, task lists,
footnotes, code with language, `<details>`, `==mark==`, math; limits 32768
chars, 500 blocks counting list items and table rows, 16 levels), answered
with `Message.rich_message.blocks` and no `text`; inline buttons work;
`editMessageText` takes `rich_message` (and a plain `text` edit of a rich
message works). Raw tags other than u, ins, sup, sub, tg-spoiler, details,
summary, collage, slideshow are dropped silently, their text kept, so the
adapter escapes them first. A refused rich message is resent as HTML with a
WARN. The adapter advertises a large `maxText` and splits itself (rich on
block boundaries, HTML at 4096). Everything else is HTML parse mode (`<b>`,
`<pre><code class="language-x">`, `<blockquote>`); refused markup is resent
plain. Text 4096, callback data 64 bytes (longer action ids get short keys in memory),
rate limits ~20 messages a minute per group (429 `retry_after`: waited up to
20 s). One `getUpdates` reader per token (409 otherwise). Private chats with
the bot may have topics on (messages carry a thread id; replies to the chat
id land fine).

Discord limits: 2000 chars per message, ~5 messages / 5 s per channel, 500
channels per guild, 50 per category, **2 renames per channel per 10 minutes**
(rename only on a real change). `CHANNEL_CREATE` has no author. discord.js
queues within limits; waits over 5 s are refused (`rest.rejectOnRateLimit`), and
a refused rename or topic is skipped with a log line (the next sync retries),
so nothing holds the bridge's single loop. Every bridge → adapter call also
times out after 30 s (`callTimeout` in `chat/Adapters.ts`). Gateway identifies
(1000 a day) happen once per adapter start; resumes don't count.
