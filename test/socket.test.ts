import { describe, it } from "@effect/vitest"
import { assert } from "vitest"
import { describe as describeSocket, type Probe, resolveCoreSocket } from "../src/core/Socket.ts"

const home = "/home/u"
const probe = (env: Record<string, string>, files: ReadonlyArray<string>, locks: Record<string, string> = {}, uid: number | undefined = 1000): Probe => ({
  env,
  home,
  uid,
  exists: (path) => files.includes(path),
  read: (path) => locks[path]
})
const oldDefault = "/home/u/.local/state/herdr-core/default/default.sock"
const runUser = "/run/user/1000/herdr-core/default.sock"
const xdg = "/xdg/herdr-core/default.sock"

describe("herdr-core socket", () => {
  it("HC_TERMINAL_SOCKET wins, even over HC_SOCKET and existing files, and is used as given", () => {
    const r = resolveCoreSocket(probe({ HC_TERMINAL_SOCKET: "/t.sock", HC_SOCKET: "/h.sock", XDG_RUNTIME_DIR: "/xdg" }, [xdg, runUser]))
    assert.deepStrictEqual([r.path, r.source, r.found, r.tried.length], ["/t.sock", "HC_TERMINAL_SOCKET", false, 1])
    assert.match(describeSocket(r), /nothing there yet/)
  })

  it("then HC_SOCKET (herdr-core's own override)", () => {
    const r = resolveCoreSocket(probe({ HC_SOCKET: "/h.sock", XDG_RUNTIME_DIR: "/xdg" }, ["/h.sock", xdg]))
    assert.deepStrictEqual([r.path, r.source, r.found], ["/h.sock", "HC_SOCKET", true])
  })

  it("then $XDG_RUNTIME_DIR/herdr-core/default.sock when it exists", () => {
    const r = resolveCoreSocket(probe({ XDG_RUNTIME_DIR: "/xdg" }, [xdg, runUser, oldDefault]))
    assert.deepStrictEqual([r.path, r.source], [xdg, "XDG_RUNTIME_DIR"])
  })

  it("then /run/user/<uid> (a service or ssh shell without XDG_RUNTIME_DIR: the dev-env case)", () => {
    assert.strictEqual(resolveCoreSocket(probe({}, [runUser, oldDefault])).path, runUser)
    // XDG_RUNTIME_DIR set but empty there: on to /run/user
    assert.strictEqual(resolveCoreSocket(probe({ XDG_RUNTIME_DIR: "/xdg" }, [runUser])).path, runUser)
    assert.strictEqual(resolveCoreSocket(probe({ XDG_RUNTIME_DIR: "  " }, [runUser])).source, "/run/user/1000")
  })

  it("then the path herdr-core recorded in core.lock (macOS, any platform), XDG_STATE_HOME first", () => {
    const mac = "/var/folders/x/T/herdr-core/default.sock"
    const r = resolveCoreSocket(probe({}, [mac], { "/home/u/.local/state/herdr-core/default/core.lock": `${mac}\n` }, undefined))
    assert.deepStrictEqual([r.path, r.found], [mac, true])
    assert.match(r.source, /core\.lock/)
    const both = resolveCoreSocket(probe({ XDG_STATE_HOME: "/st" }, ["/a.sock", "/b.sock"], {
      "/st/herdr-core/default/core.lock": "/a.sock",
      "/home/u/.local/state/herdr-core/default/core.lock": "/b.sock"
    }))
    assert.strictEqual(both.path, "/a.sock")
    // a lock without an absolute path is ignored
    assert.strictEqual(resolveCoreSocket(probe({}, [oldDefault], { "/home/u/.local/state/herdr-core/default/core.lock": "garbage" })).path, oldDefault)
  })

  it("then the old default; nothing anywhere → the old default, found false, with every place listed", () => {
    assert.strictEqual(resolveCoreSocket(probe({}, [oldDefault])).source, "the old default")
    const none = resolveCoreSocket(probe({ XDG_RUNTIME_DIR: "/xdg" }, []))
    assert.deepStrictEqual([none.path, none.found], [oldDefault, false])
    assert.deepStrictEqual(none.tried.map((c) => c.path), [xdg, runUser, oldDefault])
    assert.strictEqual(describeSocket(none), `no herdr-core socket found; looked at ${xdg}, ${runUser}, ${oldDefault}; using ${oldDefault}`)
  })

  it("HC_SESSION names the socket; the same path from two sources is looked at once", () => {
    const r = resolveCoreSocket(probe({ HC_SESSION: "zz", XDG_RUNTIME_DIR: "/run/user/1000" }, []))
    assert.deepStrictEqual(r.tried.map((c) => c.path), ["/run/user/1000/herdr-core/zz.sock", "/home/u/.local/state/herdr-core/zz/zz.sock"])
  })
})
