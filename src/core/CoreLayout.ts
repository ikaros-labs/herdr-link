/**
 * Spaces and tabs without the app: the same `HerdrApp` interface, done with
 * herdr-core alone, for a machine with no herdr-app window (a headless box).
 *
 * The layout is the core document `herdr-app` (see `Spaces.ts`), written with
 * optimistic versions: read, change, write with the version read, and on a
 * `conflict` (the app wrote meanwhile) read again, a few times at most. A new
 * tab's program runs with `terminal.run`, without a parent so it outlives the
 * bridge, and gets the labels `herdr.space` / `herdr.tab` (as the app's own)
 * only once its tab is in the layout: a running herdr-app adopts a labelled
 * terminal it cannot find into a space of its own.
 *
 * A program that is not a path is looked up on PATH (and `~/.local/bin`),
 * else in the login shell: herdr-core starts programs without the user's
 * shell setup. Claude Code asks "trust this folder?" in a folder it has not
 * seen, and so does Codex; under the home folder (never the home folder
 * itself) that is answered yes before the tab appears. In the home folder it
 * is the owner's to answer, as are Codex's other startup dialogs (hooks to
 * review, an update): a first task waits for them.
 */
import { Duration, Effect, Schedule, type Scope } from "effect"
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { accessSync, constants, statSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, isAbsolute, join, relative, resolve } from "node:path"
import { startupDialog } from "../bridge/Codex.ts"
import type { HerdrApp } from "./HerdrApp.ts"
import type { CoreError, HerdrCore } from "./HerdrCore.ts"
import type { Terminal } from "./Methods.ts"
import { docName } from "./Spaces.ts"

/** Tries of a document write that keeps meeting someone else's write. */
const maxTries = 5
/** How long a new program may take to be ready (or show its trust question) before its tab appears anyway. */
const readyWithin = Duration.seconds(10)
/** How long a task waits for its agent to be idle before it is sent anyway. */
const taskWithin = Duration.seconds(60)
const pollEvery = Duration.millis(400)

interface Node {
  type: string
  id: string
  content?: { terminal?: string }
  children?: Array<Node>
}
interface TabDoc {
  id: string
  name: string
  root: Node
}
interface SpaceDoc {
  id: string
  name: string
  folder: string
  tabs: Array<TabDoc>
}
interface LayoutDoc {
  spaces: Array<SpaceDoc>
}

export const newId = (prefix: "sp" | "tb" | "pb") => `${prefix}${randomBytes(16).toString("hex")}`

export const terminalsOf = (node: Node | undefined, found: Array<string> = []): Array<string> => {
  if (node === undefined) return found
  if (typeof node.content?.terminal === "string") found.push(node.content.terminal)
  for (const child of node.children ?? []) terminalsOf(child, found)
  return found
}

/** A tab holding one terminal, as herdr-app writes it (the root row has the tab's id). */
export const tabWith = (name: string, terminal: string): TabDoc => {
  const id = newId("tb")
  return { id, name, root: { type: "row", id, children: [{ type: "block", id: newId("pb"), content: { terminal } }] } }
}

/**
 * A `terminal.send` tried again while herdr says the terminal is still
 * drawing its start (Codex's animation; nothing was typed then).
 */
export const whenSettled = <A>(send: Effect.Effect<A, CoreError>, times: number) =>
  send.pipe(Effect.retry({
    times,
    schedule: Schedule.spaced(Duration.millis(500)),
    while: (error) => error.kind === "unavailable" && error.message.includes("still starting")
  }))

/** How long a first task waits for the owner to answer a startup dialog of its agent. */
const dialogWithin = Duration.minutes(30)

/** Keys that answer Claude Code's or Codex's "trust this folder?" with yes, when the screen shows it. */
export const trustKeys = (screen: string): ReadonlyArray<string> | undefined => {
  if (!/trust (this|the files in this) folder/i.test(screen)) return undefined
  const cursor = screen.split("\n").find((line) => line.trimStart().startsWith("❯") || /^\s*›\s*\d\./.test(line))
  // No cursor yet (the dialog still drawing): press nothing rather than guess; "No, exit" ends the agent.
  if (cursor === undefined) return undefined
  // One key a look: down until the cursor is seen on Yes, enter only then (keys sent together
  // can reach the dialog as one chunk, the enter before the down: "No, exit").
  return /\byes\b|\btrust and continue\b/i.test(cursor) ? ["enter"] : ["down"]
}

/** Claude Code's "trust this folder?" is on screen (2.1.358: `blocked` / `permission`, "trust this folder"). */
export const asksClaudeTrust = (status: Terminal["status"]) =>
  status?.app === "claude-code" && status.state === "blocked" && /^trust this folder\??$/i.test(status.msg?.trim() ?? "")

/** Under the home folder, not the home folder itself. */
export const trustable = (folder: string, home = homedir()) => {
  const path = relative(home, resolve(folder))
  return path !== "" && !path.startsWith("..") && !isAbsolute(path)
}

const executable = (path: string) => {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

const resolved = new Map<string, string>()

/** An absolute path for a program name: PATH, `~/.local/bin`, then the login shell's `command -v`. */
export const resolveProgram = (name: string, path = process.env.PATH ?? "", home = homedir()): string => {
  if (name.includes("/")) return name
  const known = resolved.get(name)
  if (known !== undefined) return known
  const dirs = [...path.split(delimiter), join(home, ".local", "bin")].filter((dir) => dir !== "")
  let found = dirs.map((dir) => join(dir, name)).find(executable)
  if (found === undefined && /^[\w.+-]+$/.test(name)) {
    try {
      const out = execFileSync(process.env.SHELL ?? "/bin/sh", ["-lic", `command -v ${name}`], {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"]
      })
      found = out.trim().split("\n").at(-1)?.trim()
      if (found !== undefined && !found.startsWith("/")) found = undefined
    } catch {
      found = undefined
    }
  }
  if (found === undefined) return name
  resolved.set(name, found)
  return found
}

const asError = (error: { readonly message: string }) => new Error(error.message)

export const make = Effect.fnUntraced(function*(
  core: HerdrCore["Service"],
  options: {
    readonly home?: string
    readonly resolve?: (name: string) => string
    readonly readyWithin?: Duration.Input
    readonly pollEvery?: Duration.Input
  } = {}
) {
  const scope: Scope.Scope = yield* Effect.scope
  const home = options.home ?? homedir()
  const resolveName = options.resolve ?? ((name: string) => resolveProgram(name))
  const poll = options.pollEvery ?? pollEvery

  /** Reads the layout, lets `change` edit it (false: nothing to write) and writes it, again on a conflict. */
  const update = (change: (doc: LayoutDoc) => boolean) =>
    Effect.gen(function*() {
      for (let attempt = 1;; attempt++) {
        const { value, version } = yield* core.call("doc.get", { name: docName })
        const doc = structuredClone(value ?? { spaces: [] }) as unknown as LayoutDoc
        if (!Array.isArray(doc.spaces)) doc.spaces = []
        if (!change(doc)) return
        const written = yield* core.call("doc.set", { name: docName, value: doc as never, version }).pipe(
          Effect.as(true),
          Effect.catchIf((error) => error.kind === "conflict" && attempt < maxTries, () => Effect.succeed(false))
        )
        if (written) return
        yield* Effect.logDebug(`${docName} changed meanwhile; writing again (${attempt})`)
      }
    })

  const status = (terminal: string) =>
    core.call("terminal.get", { terminal }).pipe(
      // A startup dialog of Codex's has a record only: no status until it is answered.
      Effect.map((t) => t.state === "live" ? t.status?.state ?? (startupDialog(t.records) === undefined ? undefined : "blocked") : "finished"),
      Effect.orElseSucceed(() => "finished" as string | undefined)
    )

  /**
   * Until the program says it is ready (any status but blocked) or the time is
   * up; a trust question on screen is answered yes when `trust`.
   */
  const settle = (terminal: string, trust: boolean, within: Duration.Input) =>
    Effect.gen(function*() {
      const until = Date.now() + Duration.toMillis(Duration.fromInputUnsafe(within))
      // Enter once at most, and only on a screen showing the cursor on Yes: the dialog stays
      // on screen a moment after a key, and a second answer lands on what comes next.
      let answered = false
      let pressed: { readonly screen: string; readonly at: number } | undefined
      while (Date.now() < until) {
        const state = yield* status(terminal)
        if (state !== undefined && state !== "blocked") return state
        if (trust && !answered) {
          const screen = yield* core.call("terminal.read", { terminal }).pipe(Effect.option)
          const text = screen._tag === "Some" ? screen.value.text : ""
          const keys = trustKeys(text)
          // After a down, wait for the screen to show it (or 2 s, if the key was lost).
          const waiting = pressed !== undefined && pressed.screen === text && Date.now() - pressed.at < 2000
          if (keys !== undefined && !waiting) {
            if (keys[0] === "enter") answered = true
            else pressed = { screen: text, at: Date.now() }
            yield* core.call("terminal.keys", { terminal, keys: [...keys] }).pipe(Effect.ignore)
            if (answered) yield* Effect.logInfo(`${terminal}: answered "trust this folder?" with yes`)
          }
        }
        yield* Effect.sleep(poll)
      }
      return undefined
    })

  /** Starts `argv` in `folder`, ready (or given up waiting) when it returns. Unlabelled until placed. */
  const start = (folder: string, argv: ReadonlyArray<string>) =>
    Effect.gen(function*() {
      const [program, ...rest] = argv
      if (program === undefined) return yield* Effect.fail(new Error("no program to run"))
      const terminal = yield* core.call("terminal.run", {
        argv: [resolveName(program), ...rest],
        cwd: folder,
        no_parent: true,
        outlive_parent: true
      })
      yield* settle(terminal.address, trustable(folder, home), options.readyWithin ?? readyWithin)
      return terminal.address
    })

  /** Labels a placed terminal with its space and tab, as herdr-app does. */
  const label = (terminal: string, space: string, tab: string) =>
    core.call("terminal.label", { terminal, labels: { "herdr.space": space, "herdr.tab": tab } }).pipe(
      Effect.catch((error) => Effect.logWarning(`cannot label ${terminal}: ${error.message}`))
    )

  /** Waits while a startup dialog (Codex's, or Claude's folder question) is open; fails when it stays so. */
  const afterDialog = (terminal: string) =>
    Effect.gen(function*() {
      const open = core.call("terminal.get", { terminal }).pipe(
        Effect.map((t) => t.state !== "live" ? undefined : asksClaudeTrust(t.status) ? "trust" : startupDialog(t.records)),
        Effect.orElseSucceed(() => undefined)
      )
      if ((yield* open) === undefined) return
      yield* Effect.logInfo(`${terminal}: the first task waits for a startup dialog`)
      const until = Date.now() + Duration.toMillis(dialogWithin)
      while (Date.now() < until) {
        yield* Effect.sleep(poll)
        // Answered: one dialog may follow another, then the agent gets ready.
        if ((yield* open) === undefined) {
          yield* settle(terminal, false, readyWithin)
          if ((yield* open) === undefined) return
        }
      }
      return yield* Effect.fail(new Error("its startup dialog was not answered"))
    })

  /** The first message, once the agent is idle (or after a minute anyway), in the background. */
  const sendTask = (terminal: string, task: string | undefined) =>
    task === undefined || task.trim() === ""
      ? Effect.void
      : settle(terminal, false, taskWithin).pipe(
        Effect.andThen(afterDialog(terminal)),
        Effect.andThen(whenSettled(core.call("terminal.send", { terminal, text: task }), 60)),
        Effect.catch((error) => Effect.logWarning(`cannot send the first task to ${terminal}: ${error.message}`)),
        Effect.forkIn(scope),
        Effect.asVoid
      )

  /** Ends and removes terminals; one that is already gone is fine. */
  const end = (terminals: ReadonlyArray<string>) =>
    Effect.forEach(terminals, (terminal) =>
      Effect.gen(function*() {
        yield* core.call("terminal.kill", { terminal }).pipe(Effect.ignore)
        for (let i = 0; i < 10; i++) {
          const removed = yield* core.call("terminal.rm", { terminal }).pipe(
            Effect.as(true),
            Effect.catch((error) => Effect.succeed(error.kind === "not_found"))
          )
          if (removed) return
          yield* Effect.sleep(Duration.millis(200))
        }
      }), { discard: true })

  const app: HerdrApp = {
    newTab: ({ space, name, folder, argv, task }) =>
      Effect.gen(function*() {
        const tab = tabWith(name, "")
        const terminal = yield* start(folder, argv)
        tab.root.children![0]!.content = { terminal }
        let found = false
        yield* update((doc) => {
          const target = doc.spaces.find((sp) => sp.id === space)
          found = target !== undefined
          target?.tabs.push(tab)
          return found
        }).pipe(Effect.tapError(() => end([terminal])))
        if (!found) {
          yield* end([terminal])
          return yield* Effect.fail(new Error(`no space ${space}`))
        }
        yield* label(terminal, space, tab.id)
        yield* sendTask(terminal, task)
        return { space, tab: tab.id, terminal }
      }).pipe(Effect.mapError(asError)),

    newSpace: ({ name, folder, tab: tabName, argv, task }) =>
      Effect.gen(function*() {
        const space: SpaceDoc = { id: newId("sp"), name, folder, tabs: [] }
        const tab = argv === undefined ? undefined : tabWith(tabName ?? "", "")
        const terminal = argv === undefined || tab === undefined ? undefined : yield* start(folder, argv)
        if (tab !== undefined && terminal !== undefined) {
          tab.root.children![0]!.content = { terminal }
          space.tabs.push(tab)
        }
        yield* update((doc) => {
          doc.spaces.push(space)
          return true
        }).pipe(Effect.tapError(() => end(terminal === undefined ? [] : [terminal])))
        if (terminal !== undefined && tab !== undefined) {
          yield* label(terminal, space.id, tab.id)
          yield* sendTask(terminal, task)
        }
        return {
          space: space.id,
          ...(tab === undefined ? {} : { tab: tab.id }),
          ...(terminal === undefined ? {} : { terminal })
        }
      }).pipe(Effect.mapError(asError)),

    closeTab: (id) =>
      Effect.gen(function*() {
        let ended: Array<string> | undefined
        yield* update((doc) => {
          for (const space of doc.spaces) {
            const index = space.tabs.findIndex((tab) => tab.id === id)
            if (index < 0) continue
            ended = terminalsOf(space.tabs[index]!.root)
            space.tabs.splice(index, 1)
            return true
          }
          return false
        })
        if (ended === undefined) return yield* Effect.fail(new Error(`no tab ${id}`))
        yield* end(ended)
      }).pipe(Effect.mapError(asError)),

    closeSpace: (id) =>
      Effect.gen(function*() {
        let ended: Array<string> | undefined
        yield* update((doc) => {
          const index = doc.spaces.findIndex((space) => space.id === id)
          if (index < 0) return false
          ended = doc.spaces[index]!.tabs.flatMap((tab) => terminalsOf(tab.root))
          doc.spaces.splice(index, 1)
          return true
        })
        if (ended === undefined) return yield* Effect.fail(new Error(`no space ${id}`))
        yield* end(ended)
      }).pipe(Effect.mapError(asError))
  }
  return app
})
