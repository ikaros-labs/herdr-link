/** Quick checks of the local herdr setup. */
import { execFileSync, spawnSync } from "node:child_process"
import { connect } from "node:net"
import type { Resolved } from "../core/Socket.ts"
import { coreSocket } from "./paths.ts"

type CoreProbe = ({ ok: true; version: string } | { ok: false; error: string }) & { readonly socket: Resolved }

/** herdr-core's version, or why it is not reachable; with the socket it tried. */
export const core = (): Promise<CoreProbe> =>
  new Promise((resolve) => {
    const where = coreSocket()
    const coreSocketPath = where.path
    const socket = connect(coreSocketPath)
    const timer = setTimeout(() => done({ ok: false, error: "no answer from herdr-core" }), 3000)
    let buffer = ""
    const done = (result: { ok: true; version: string } | { ok: false; error: string }) => {
      clearTimeout(timer)
      socket.destroy()
      resolve({ ...result, socket: where })
    }
    socket.on("error", (error) => done({ ok: false, error: `${coreSocketPath}: ${error.message}` }))
    socket.on("connect", () => socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: { generation: 1 } })}\n`))
    socket.on("data", (chunk) => {
      buffer += chunk.toString()
      const line = buffer.split("\n")[0]
      if (!buffer.includes("\n") || line === undefined) return
      try {
        const reply = JSON.parse(line)
        done(reply.result ? { ok: true, version: reply.result.version } : { ok: false, error: JSON.stringify(reply.error) })
      } catch {
        done({ ok: false, error: "unexpected answer from herdr-core" })
      }
    })
  })

/** Whether a program is on PATH. */
export const onPath = (program: string) => {
  try {
    execFileSync("/bin/sh", ["-c", `command -v ${program}`], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

/** herdr's official installers (https://herdr.dev). */
export const coreInstall = "curl -fsSL https://releases.herdr.dev/core/install.sh | sh"
export const appInstall = "curl -fsSL https://releases.herdr.dev/app/install.sh | sh"

/** Runs a shell command in the foreground, showing its output. */
export const shell = (command: string) => {
  const result = spawnSync("/bin/sh", ["-c", command], { stdio: "inherit" })
  if (result.status !== 0) throw new Error(`\`${command}\` failed (exit ${result.status})`)
}

export const startCore = () => {
  execFileSync("hc", ["server", "start"], { stdio: "inherit" })
}
