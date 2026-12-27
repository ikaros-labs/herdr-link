# Install herdr-link (for coding agents)

You are installing herdr-link for the person you work with (the owner). It
links the coding agents they run in [herdr](https://herdr.dev) to a Telegram
group: one topic per herdr tab, replies and permission prompts on their phone.
Everything below runs as the owner's user. **Never use sudo**; nothing is
written outside `$HOME` (plus their own systemd `--user` unit or LaunchAgent).

## Rules

- **The bot token is a secret** (it lets anyone type into the owner's
  terminals). Best: the owner types it into setup's hidden prompt in a
  terminal of their own. If they hand it to you anyway, pass it in the
  environment (`TELEGRAM_TOKEN=…`) or on stdin (`--token-stdin`), never as an
  argument, and don't print it, log it or `cat ~/.config/herdr-link/.env`.
- Give the owner manual steps as a numbered list, one action per step. When
  setup stops, relay its `fix` lines as they are.
- Talk to the owner in their language; commands stay as they are.

## 1. Requirements

```sh
uname -s          # Linux or Darwin; anything else is not supported
node --version    # v24 or newer
hc --version      # herdr-core (optional now: herdr-link waits for it)
```

- **No Node 24** (or no Node): install it for the user, no sudo:
  `curl -fsSL https://fnm.vercel.app/install | bash`, open a new shell (or
  `eval "$(fnm env)"`), then `fnm install 24 && fnm default 24`.
  (nvm works too: `nvm install 24 && nvm alias default 24`.)
- **No herdr-core:** `curl -fsSL https://releases.herdr.dev/core/install.sh | sh`
  (installs into `~/.local/bin`), then `hc server start`.

## 2. Ask the owner for the Telegram side

Programs can't create bots or groups. Give the owner these steps:

1. In Telegram, open **@BotFather**, send `/newbot`, pick a name and a
   username ending in `bot`. Keep the token it shows for step 7.
2. **New Group**: add the bot, create it (a group only you are in is best).
3. Group → its name → **Edit** (pencil) → turn on **Topics** → Save.
4. Group → **Administrators** → **Add Admin** → the bot → keep **Manage
   Topics** on → Save.
5. Write any message in the group.
6. Open your private chat with the bot and press **Start**.
7. Run in a terminal of yours: `npx -y @ikaros-labs/herdr-link@latest setup`
   and paste the token at the hidden prompt. Tell me when it's done.

If the owner prefers you to run it (they gave you the token in the
environment), skip step 7 and run step 3 below.

## 3. The one command

```sh
npx -y @ikaros-labs/herdr-link@latest setup --json
```

It checks the bot, the group and the owner, pins a copy into
`~/.local/share/herdr-link/<version>` with commands in `~/.local/bin`, writes
`~/.config/herdr-link/.env` (0600) and `config.toml`, installs the reply
hook for Claude Code (and Codex, when installed) and the user service, waits for the bridge to log in and posts
"✅ herdr-link is connected on <machine or hostname>" in the group. Re-running it is safe:
it repairs and never adds anything twice.

**From a tarball** (an unpublished build, a test): `npx -y
--package=/path/to/ikaros-labs-herdr-link-<version>.tgz herdr-link setup
--json`. (`npx -y /path/to.tgz` runs the path as a program and fails with
"Permission denied".) Setup pins the copy from that same tarball. From any
other copy (a checkout, a manual `npm install`), add `--from <tarball|spec>`:
without it setup pins `@ikaros-labs/herdr-link@<its version>` from npm.

Useful flags: `--dry-run` (show the plan, change nothing), `--machine <name>`
(only for several machines in one group: this computer's name, added to its
topic names; by default none is set, and one already in the config is kept), `--group <id>` /
`--owner <id>` (when setup says it can't choose), `--token-stdin`,
`--openai-key-env <NAME>` (voice notes transcribed; `OPENAI_API_KEY` is used
when set), `--timeout <s>` (wait for the login, default 90), `--from
<tarball|spec>` (what to pin), `--node <path>` (another Node 24 for the
service).

`TELEGRAM_API_BASE` in the environment points setup and the bridge at another
Bot API server (a local fake one in tests) and is saved to `.env`. It is
never needed with real Telegram: if it is set and nobody told you why, stop
and ask the owner (the token would go to that server).

`--json` prints one object: `{ok, code, version, steps: [{step, status,
detail, fix?}]}`, `status` one of `ok`, `changed`, `planned`, `warn`, `fail`.
A `warn` step lists what to tell the owner (e.g. linger, below); the last
`fail` step says why it stopped.

### Exit codes

| Code | Meaning | What you do |
| --- | --- | --- |
| 0 | Installed, connected, `doctor` all good | Tell the owner to look at the group |
| 1 | Unexpected error | Read the `detail`; retry once; report it |
| 2 | Bad flags | Fix the command |
| 3 | No token (no terminal to ask in) | Ask the owner to run it themselves (step 2.7) |
| 4 | Telegram refuses the token | Owner: @BotFather → `/mybots` → the bot → API Token |
| 5 | Owner must act in Telegram (group, Topics, admin, a message, which group/owner) | Relay the `fix` lines, wait, run again |
| 6 | Node < 24, or not Linux/macOS | Install Node 24 (section 1) |
| 7 | `npm install` of the pinned copy failed | Check network / npm registry, run again |
| 8 | The service didn't start or the bridge didn't log in | `herdr-link status` shows log lines; on Linux run from a login session (`systemctl --user` needs one) |
| 9 | Running, but `herdr-link doctor` reports problems | Fix each ✗ it lists, then run setup again (it restarts the service) |

**Linux, after logout:** without "linger" the service stops when the owner
logs out. Setup tries `loginctl enable-linger` itself; when that's refused it
warns, and only the owner can run `sudo loginctl enable-linger <user>`. Ask;
don't run sudo yourself.

## 4. Verify

```sh
herdr-link status     # service active, telegram: connected, last log lines
herdr-link doctor     # every line ✓
```

**With Codex on the machine**, setup ends with a warning: Codex runs a new hook
only after its user trusts it. That is the owner's to do, not yours: start
`codex` in a terminal and, at "Hooks need review", review and trust
herdr-link's three (or `/hooks` in Codex). `herdr-link status` then shows
`codex hook: ok`. It is asked once, not at every upgrade.

Then the owner restarts running Claude Code and Codex sessions (hooks load at start)
and writes in a tab's topic: the reply comes back there. A closed tab's topic
is deleted at once; `/settings` → **Closed tabs' topics** → **Archived** keeps
it closed for 7 days instead.

## Upgrade, roll back, remove

```sh
herdr-link upgrade             # newest from npm (or --to <version|tarball>); keeps the previous one
herdr-link rollback            # back to the previous version
herdr-link uninstall           # service, hooks, commands and installs; keeps ~/.config/herdr-link
herdr-link uninstall --purge   # also the config, the token and the state
```

`upgrade` and `rollback` run that version's `setup`, so they print (and
`--json` returns) the same steps and exit codes.
