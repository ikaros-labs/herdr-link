/**
 * Where herdr-core listens. Resolved like `hc` 0.1.21 does it (checked against
 * its binary): `HC_SOCKET`, else `$XDG_RUNTIME_DIR/herdr-core/<session>.sock`,
 * with `/run/user/<uid>` when that variable is unset (a systemd service, an
 * ssh shell). The core also writes the path it really listens on into
 * `core.lock` in its state folder; that is read next, on every platform
 * (macOS included, whose runtime folder is not documented), before the old
 * `~/.local/state/herdr-core/<session>/<session>.sock`.
 */
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export interface Candidate {
  readonly path: string
  /** Where the path came from, for logs and `doctor`. */
  readonly source: string
}

export interface Resolved extends Candidate {
  /** Whether a file is there (false: nothing found, the last default used). */
  readonly found: boolean
  /** Every place looked at, in order. */
  readonly tried: ReadonlyArray<Candidate>
}

export interface Probe {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly home: string
  readonly uid: number | undefined
  readonly exists: (path: string) => boolean
  readonly read: (path: string) => string | undefined
}

const live = (): Probe => ({
  env: process.env,
  home: homedir(),
  uid: process.getuid?.(),
  exists: existsSync,
  read: (path) => {
    try {
      return readFileSync(path, "utf8")
    } catch {
      return undefined
    }
  }
})

const set = (value: string | undefined) => (value === undefined || value.trim() === "" ? undefined : value.trim())

/** The places to look, in order. An explicit variable is the only one, and is used as given. */
export const candidates = (probe: Probe): { readonly explicit?: Candidate; readonly look: ReadonlyArray<Candidate> } => {
  const terminal = set(probe.env.HC_TERMINAL_SOCKET)
  if (terminal !== undefined) return { explicit: { path: terminal, source: "HC_TERMINAL_SOCKET" }, look: [] }
  const own = set(probe.env.HC_SOCKET)
  if (own !== undefined) return { explicit: { path: own, source: "HC_SOCKET" }, look: [] }
  const session = set(probe.env.HC_SESSION) ?? "default"
  const look: Array<Candidate> = []
  const runtime = set(probe.env.XDG_RUNTIME_DIR)
  if (runtime !== undefined) look.push({ path: join(runtime, "herdr-core", `${session}.sock`), source: "XDG_RUNTIME_DIR" })
  if (probe.uid !== undefined) look.push({ path: `/run/user/${probe.uid}/herdr-core/${session}.sock`, source: `/run/user/${probe.uid}` })
  const states = [...new Set([set(probe.env.XDG_STATE_HOME), join(probe.home, ".local", "state")].filter((dir) => dir !== undefined))]
  for (const state of states) {
    const lock = join(state, "herdr-core", session, "core.lock")
    const recorded = set(probe.read(lock)?.split("\n")[0])
    if (recorded !== undefined && recorded.startsWith("/")) look.push({ path: recorded, source: `recorded in ${lock}` })
  }
  look.push({ path: join(probe.home, ".local", "state", "herdr-core", session, `${session}.sock`), source: "the old default" })
  // The same path from two sources: looked at once.
  return { look: look.filter((c, i) => look.findIndex((d) => d.path === c.path) === i) }
}

/** The first place that exists; an explicit variable always; else the last default, `found: false`. */
export const resolveCoreSocket = (probe: Probe = live()): Resolved => {
  const { explicit, look } = candidates(probe)
  if (explicit !== undefined) return { ...explicit, found: probe.exists(explicit.path), tried: [explicit] }
  const hit = look.find((c) => probe.exists(c.path))
  if (hit !== undefined) return { ...hit, found: true, tried: look }
  return { ...look.at(-1)!, found: false, tried: look }
}

/** One line for the log and `doctor`. */
export const describe = (resolved: Resolved) =>
  resolved.found
    ? `herdr-core socket ${resolved.path} (${resolved.source})`
    : resolved.tried.length === 1
    ? `herdr-core socket ${resolved.path} (${resolved.source}; nothing there yet)`
    : `no herdr-core socket found; looked at ${resolved.tried.map((c) => c.path).join(", ")}; using ${resolved.path}`
