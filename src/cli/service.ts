/**
 * The bridge as a user service: a launchd agent on macOS, a systemd user unit
 * on Linux. It runs through the user's login shell (so tools like
 * `herdr-app`, nvm and pnpm are on PATH) with absolute paths to a Node and an
 * install (this one, or the pinned one `herdr-link setup` made), the
 * herdr-core socket found now, and IPv4 first (Telegram over a broken IPv6
 * route hangs otherwise). Nothing needs root: systemd `--user`, a LaunchAgent.
 */
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { dirname, join } from "node:path"
import { binFile, coreSocket } from "./paths.ts"

const label = "local.herdr-link"
const unitName = "herdr-link.service"

export interface Target {
  readonly shell: string
  readonly node: string
  readonly bin: string
  readonly home: string
  /** Set in the service's environment. */
  readonly env?: Readonly<Record<string, string>>
}

export const nodeOptions = "--dns-result-order=ipv4first --no-network-family-autoselection"

/** The service's environment: IPv4 first, and the herdr-core socket when one is there now. */
export const serviceEnv = (): Record<string, string> => {
  const socket = coreSocket()
  return { ...(socket.found ? { HC_SOCKET: socket.path } : {}), NODE_OPTIONS: nodeOptions }
}

export const currentTarget = (overrides: Partial<Target> = {}): Target => ({
  shell: process.env.SHELL || "/bin/sh",
  node: process.execPath,
  bin: binFile,
  home: homedir(),
  env: serviceEnv(),
  ...overrides
})

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`
const command = (target: Target) => `exec ${quote(target.node)} ${quote(target.bin)} run`
const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

export const launchdLog = (home: string) => join(home, "Library", "Logs", "herdr-link.log")

export const launchdPlist = (target: Target) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(target.shell)}</string><string>-lic</string><string>${xml(command(target))}</string></array>
  <key>WorkingDirectory</key><string>${xml(target.home)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(launchdLog(target.home))}</string>
  <key>StandardErrorPath</key><string>${xml(launchdLog(target.home))}</string>
  <key>EnvironmentVariables</key>
  <dict>${
  Object.entries(target.env ?? {}).map(([key, value]) => `\n    <key>${xml(key)}</key><string>${xml(value)}</string>`).join("")
}
  </dict>
</dict>
</plist>
`

/** One `Environment=` line: the whole assignment in double quotes, `\\`, `"` and `%` escaped. */
const environment = (key: string, value: string) =>
  `Environment="${`${key}=${value}`.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`

export const systemdUnit = (target: Target) => `[Unit]
Description=herdr-link: herdr agents in your chat app
After=network-online.target

[Service]
ExecStart=${target.shell} -lic ${quote(command(target)).replaceAll("%", "%%")}
WorkingDirectory=%h
${Object.entries(target.env ?? {}).map(([key, value]) => `${environment(key, value)}\n`).join("")}Restart=always
RestartSec=10
TimeoutStopSec=10

[Install]
WantedBy=default.target
`

export interface Linger {
  readonly ok: boolean
  readonly changed?: boolean
  readonly text: string
  /** The command the owner runs when it couldn't be done without sudo. */
  readonly fix?: string
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

const run = (file: string, args: ReadonlyArray<string>) => {
  try {
    return { ok: true, output: execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) }
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string }
    return { ok: false, output: `${e.stdout ?? ""}${e.stderr ?? ""}` }
  }
}

const launchd = () => {
  const plist = join(homedir(), "Library", "LaunchAgents", `${label}.plist`)
  const domain = `gui/${userInfo().uid}`
  return {
    file: plist,
    render: launchdPlist,
    install: (target: Target = currentTarget()) => {
      mkdirSync(dirname(plist), { recursive: true })
      mkdirSync(dirname(launchdLog(homedir())), { recursive: true })
      writeFileSync(plist, launchdPlist(target))
      run("launchctl", ["bootout", `${domain}/${label}`])
      // bootout returns before the old agent is gone; bootstrap fails (5: I/O error) until it is.
      let loaded = run("launchctl", ["bootstrap", domain, plist])
      for (let attempt = 0; !loaded.ok && attempt < 10; attempt++) {
        sleep(500)
        loaded = run("launchctl", ["bootstrap", domain, plist])
      }
      if (!loaded.ok) throw new Error(`launchctl bootstrap failed: ${loaded.output.trim()}`)
      return [`launchd agent ${label} (${plist})`, `logs: ${launchdLog(homedir())}`]
    },
    /** A LaunchAgent runs while the user is logged in; nothing to keep it up after logout. */
    linger: (): Linger => ({ ok: true, text: "starts at login (LaunchAgent)" }),
    uninstall: () => {
      run("launchctl", ["bootout", `${domain}/${label}`])
      rmSync(plist, { force: true })
      return [`removed ${plist}`]
    },
    restart: () => {
      const restarted = run("launchctl", ["kickstart", "-k", `${domain}/${label}`])
      if (!restarted.ok) throw new Error(`launchctl kickstart failed: ${restarted.output.trim()}`)
      return [`restarted ${label}`]
    },
    status: () => {
      if (!existsSync(plist)) return { installed: false, running: false, details: "not installed" }
      const info = run("launchctl", ["print", `${domain}/${label}`]).output
      const pick = (key: string) => info.match(new RegExp(`\\n\\s*${key} = (.*)`))?.[1] ?? "?"
      return { installed: true, running: pick("state") === "running", details: `${pick("state")}, pid ${pick("pid")}` }
    },
    logs: () => {
      const log = launchdLog(homedir())
      return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").slice(-15).join("\n") : ""
    }
  }
}

const systemd = () => {
  const unit = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", unitName)
  const systemctl = (...args: Array<string>) => run("systemctl", ["--user", ...args])
  return {
    file: unit,
    render: systemdUnit,
    install: (target: Target = currentTarget()) => {
      mkdirSync(dirname(unit), { recursive: true })
      writeFileSync(unit, systemdUnit(target))
      systemctl("daemon-reload")
      const started = systemctl("enable", "--now", unitName)
      if (!started.ok) throw new Error(`systemctl --user enable failed: ${started.output.trim()}`)
      systemctl("restart", unitName)
      return [`systemd user unit ${unit}`, `logs: journalctl --user -u ${unitName}`]
    },
    /**
     * Without lingering, the user's systemd (and the bridge) stops at logout and
     * starts only at the next login. Turning it on for yourself needs no sudo
     * where polkit allows it (most desktops); elsewhere the owner runs it with sudo.
     */
    linger: (): Linger => {
      const user = userInfo().username
      if (run("loginctl", ["show-user", user, "--property=Linger"]).output.trim() === "Linger=yes") {
        return { ok: true, text: "keeps running after logout (linger on)" }
      }
      const turned = run("loginctl", ["enable-linger", user])
      if (turned.ok && run("loginctl", ["show-user", user, "--property=Linger"]).output.trim() === "Linger=yes") {
        return { ok: true, changed: true, text: "turned on linger: keeps running after logout" }
      }
      return {
        ok: false,
        text: "linger is off: herdr-link stops when you log out and starts at your next login",
        fix: `sudo loginctl enable-linger ${user}`
      }
    },
    uninstall: () => {
      systemctl("disable", "--now", unitName)
      rmSync(unit, { force: true })
      systemctl("daemon-reload")
      systemctl("reset-failed", unitName)
      return [`removed ${unit}`]
    },
    restart: () => {
      const restarted = systemctl("restart", unitName)
      if (!restarted.ok) throw new Error(`systemctl --user restart failed: ${restarted.output.trim()}`)
      return [`restarted ${unitName}`]
    },
    status: () => {
      if (!existsSync(unit)) return { installed: false, running: false, details: "not installed" }
      const state = systemctl("is-active", unitName).output.trim()
      return { installed: true, running: state === "active", details: state }
    },
    logs: () => run("journalctl", ["--user", "-u", unitName, "-n", "15", "--no-pager"]).output.trim()
  }
}

export const manager = () => {
  if (process.platform === "darwin") return { name: "launchd", ...launchd() }
  if (process.platform === "linux") return { name: "systemd", ...systemd() }
  throw new Error(`no service manager for ${process.platform}: run \`herdr-link run\` yourself`)
}
