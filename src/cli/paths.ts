/** Where herdr-link keeps things, and where it is installed. */
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveCoreSocket } from "../core/Socket.ts"

export const configDir = join(homedir(), ".config", "herdr-link")
export const configFile = process.env.HERDR_LINK_CONFIG || join(configDir, "config.toml")
export const envFile = join(configDir, ".env")
export const packageRoot = fileURLToPath(new URL("../..", import.meta.url))
export const binFile = join(packageRoot, "bin", "herdr-link.mjs")

const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { name: string; version: string }
export const packageName = manifest.name
export const version = manifest.version

/**
 * `herdr-link setup` pins installs here: `<version>/` (an npm prefix), with
 * `current` and `previous` links to two of them. Commands on PATH are shims in
 * `~/.local/bin` that run `current`.
 */
export const installDir = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "herdr-link")
export const shimDir = join(homedir(), ".local", "bin")
/** The package inside an install folder (`<version>`, `current`…). */
export const packageIn = (folder: string) => join(installDir, folder, "node_modules", ...packageName.split("/"))
/** This copy is one of setup's pinned installs (not npx's cache, not a checkout or a global install). */
export const pinned = packageRoot.startsWith(installDir + sep)

/**
 * The agent hook. A pinned install's agents run it through `current`, so an
 * upgrade or a rollback needs no hook change (nor restarted agents).
 */
export const hookFile = join(pinned ? packageIn("current") : packageRoot, "hooks", "herdr-link-hook.mjs")
/** herdr-core's socket, looked up afresh (a core just started may have made it). */
export const coreSocket = () => resolveCoreSocket()
