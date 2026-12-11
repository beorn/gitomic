/**
 * @failure A kept Git process (42107) that dies, idles, serves without end or outlives its host hangs a write, keeps
 *          the host from exiting or grows without bound; the kept ref transaction refuses a compare-and-swap other
 *          than the one-shot `update-ref` it replaced did; or a writer killed between its object writes and its ref
 *          commit leaves a lock, a broken store, or a ref naming a commit that is not whole.
 * @level l2
 * @consumer every store that writes through the shell backend: km2's git store and the root authority's gitomic apply
 * @reach fs-walk <fixture-only: disposable bare stores and wrapper executables under the OS temp directory>
 * @testonly none: real Git, and for the death and crash cases a wrapper around it, on temporary bare stores
 */
import childProcess, { type ChildProcess, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, test, vi } from "vitest"

import { main } from "../src/bin.js"
import { GitProcessEnded, GitSignaled, open } from "../src/index.js"
import { createShellBackend, createShellRuntime, inKeptSession, parseRefLockFailures } from "../src/shell.js"
import { createBareRepo, git } from "./helpers/git.js"

const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()
const gitInitHelp = spawnSync(realGit, ["init", "-h"], { encoding: "utf8" })
const refFormats = `${gitInitHelp.stdout}${gitInitHelp.stderr}`.includes("--ref-format")
  ? (["files", "reftable"] as const)
  : (["files"] as const)
const ZERO = "0".repeat(40)
const crashWitness = fileURLToPath(new URL("fixtures/kept-crash-witness.ts", import.meta.url))
const crashUpdateRef = fileURLToPath(new URL("fixtures/kept-crash-update-ref.mjs", import.meta.url))
const hostExit = fileURLToPath(new URL("fixtures/kept-host-exit.ts", import.meta.url))

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function store(refFormat?: "files" | "reftable"): Promise<{ repo: string; initial: string }> {
  const fixture = await createBareRepo(refFormat === undefined ? {} : { refFormat })
  cleanups.push(fixture.cleanup)
  return fixture
}

function runtimeFor(options: Parameters<typeof createShellRuntime>[0] = {}): ReturnType<typeof createShellRuntime> {
  const runtime = createShellRuntime(options)
  cleanups.push(() => runtime.close())
  return runtime
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "gitomic-kept-"))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** An executable `sh` script standing in for git; each line is a line of the script. */
function writeWrapper(dir: string, lines: readonly string[]): string {
  const path = join(dir, "git-wrapper")
  writeFileSync(path, ["#!/bin/sh", ...lines, ""].join("\n"))
  chmodSync(path, 0o755)
  return path
}

type Ending = { code: number | null; signal: NodeJS.Signals | null }
type Spawned = { child: ChildProcess; closed: Promise<Ending> }

/**
 * Every child this process spawns from now on, by the words its argv holds. Each one's close is watched from its
 * spawn, so a process that ends before the test asks about it is still seen ending.
 */
function watchSpawns(): (...words: string[]) => Spawned[] {
  const spawn = childProcess.spawn
  const seen: Spawned[] = []
  vi.spyOn(childProcess, "spawn").mockImplementation(((...args: unknown[]) => {
    const child = Reflect.apply(spawn, childProcess, args) as ChildProcess
    const closed = new Promise<Ending>((resolve) => child.once("close", (code, signal) => resolve({ code, signal })))
    seen.push({ child, closed })
    return child
  }) as typeof spawn)
  return (...words) => seen.filter(({ child }) => words.every((word) => child.spawnargs.includes(word)))
}

/** How many times `child`'s stdin is written from now on: one write is one kept request. */
function countWrites(child: ChildProcess): () => number {
  const stdin = child.stdin
  if (stdin === null) throw new Error("the kept process has no stdin")
  let writes = 0
  const write = stdin.write.bind(stdin) as (...args: unknown[]) => boolean
  stdin.write = ((...args: unknown[]) => {
    writes += 1
    return write(...args)
  }) as typeof stdin.write
  return () => writes
}

async function within<T>(promise: Promise<T>, what: string, ms = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms)
  })
  try {
    return await Promise.race([promise, late])
  } finally {
    clearTimeout(timer)
  }
}

async function until(check: () => boolean, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${ms} ms`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** No process at all: not even a zombie waiting to be reaped, which `kill` answers as alive. */
function gone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true
    throw error
  }
}

/** Lock files anywhere in the store: a ref lock, packed-refs.lock, reftable's tables.list.lock, an index lock. */
function locks(repo: string): string[] {
  return readdirSync(repo, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".lock"))
    .sort()
}

function expectFsckClean(repo: string): void {
  const fsck = spawnSync(realGit, ["--git-dir", repo, "fsck", "--full", "--no-dangling"], { encoding: "utf8" })
  expect(fsck.status, fsck.stderr).toBe(0)
  expect(`${fsck.stdout}${fsck.stderr}`.trim()).toBe("")
}

async function childOf(repo: string, parent: string, message: string): Promise<string> {
  return await git(repo, "commit-tree", `${parent}^{tree}`, "-p", parent, "-m", message)
}

describe("kept Git processes (42107)", () => {
  test("a kept process that died between requests is replaced at the next one", async () => {
    const fixture = await store()
    const spawned = watchSpawns()
    const runtime = runtimeFor()
    expect(await runtime.backend.head(fixture.repo, "refs/heads/main")).toBe(fixture.initial)
    const [first] = spawned("cat-file", "--batch")
    expect(first, "the first read starts the kept reader").toBeDefined()
    first!.child.kill("SIGKILL")
    expect(await within(first!.closed, "the killed reader's end")).toEqual({ code: null, signal: "SIGKILL" })

    expect(await runtime.backend.head(fixture.repo, "refs/heads/main")).toBe(fixture.initial)
    expect(spawned("cat-file", "--batch")).toHaveLength(2)
  })

  test("a reader that ends inside a request fails it with GitProcessEnded, and the next request starts afresh", async () => {
    const fixture = await store()
    const dir = scratch()
    // A reader that answers each name with a one-shot `cat-file --batch`, and exits 3 when asked for refs/heads/die.
    const wrapper = writeWrapper(dir, [
      'case " $* " in',
      '*" cat-file --batch "*)',
      "  while IFS= read -r name; do",
      '    if [ "$name" = refs/heads/die ]; then echo "simulated reader death" >&2; exit 3; fi',
      `    printf '%s\\n' "$name" | '${realGit}' "$@" || exit $?`,
      "  done",
      "  exit 0 ;;",
      "esac",
      `exec '${realGit}' "$@"`,
    ])
    const spawned = watchSpawns()
    const runtime = runtimeFor({ gitExecutable: wrapper })
    expect(await runtime.backend.head(fixture.repo, "refs/heads/main")).toBe(fixture.initial)

    const failure = await runtime.backend.head(fixture.repo, "refs/heads/die").then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(GitProcessEnded)
    expect(failure).toMatchObject({ code: 3 })
    expect((failure as GitProcessEnded).command).toContain("cat-file")
    expect((failure as GitProcessEnded).stderr).toContain("simulated reader death")

    expect(await runtime.backend.head(fixture.repo, "refs/heads/main")).toBe(fixture.initial)
    expect(spawned("cat-file", "--batch")).toHaveLength(2)
  })

  test("a reader stopped by SIGTERM inside a request fails it with GitSignaled, as a one-shot Git stopped by a signal does", async () => {
    const fixture = await store()
    const dir = scratch()
    // A reader that answers each name with a one-shot `cat-file --batch`, and is stopped by SIGTERM when asked for
    // refs/heads/stop: what a host's graceful stop does to its Git children. Hosts match GitSignaled to tell that
    // stop from a failure (km's daemon matches its SIGTERM), so a kept process must fail the same way.
    const wrapper = writeWrapper(dir, [
      'case " $* " in',
      '*" cat-file --batch "*)',
      "  while IFS= read -r name; do",
      '    if [ "$name" = refs/heads/stop ]; then kill -TERM $$; fi',
      `    printf '%s\\n' "$name" | '${realGit}' "$@" || exit $?`,
      "  done",
      "  exit 0 ;;",
      "esac",
      `exec '${realGit}' "$@"`,
    ])
    const spawned = watchSpawns()
    const runtime = runtimeFor({ gitExecutable: wrapper })
    expect(await runtime.backend.head(fixture.repo, "refs/heads/main")).toBe(fixture.initial)

    const failure = await runtime.backend.head(fixture.repo, "refs/heads/stop").then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(GitSignaled)
    expect(failure).toMatchObject({ signal: "SIGTERM" })
    expect((failure as GitSignaled).command).toContain("cat-file")

    expect(await runtime.backend.head(fixture.repo, "refs/heads/main")).toBe(fixture.initial)
    expect(spawned("cat-file", "--batch")).toHaveLength(2)
  })

  test("a ref writer killed inside a transaction fails it with GitSignaled; the ref is untouched and the retry lands", async () => {
    const fixture = await store()
    const dir = scratch()
    const died = join(dir, "died")
    // The first `update-ref --stdin` reads the transaction's first line and is killed; later ones are real Git.
    const wrapper = writeWrapper(dir, [
      `if [ ! -e '${died}' ] && case " $* " in *" update-ref --stdin "*) true ;; *) false ;; esac; then`,
      `  touch '${died}'`,
      "  IFS= read -r line",
      "  kill -KILL $$",
      "fi",
      `exec '${realGit}' "$@"`,
    ])
    const runtime = runtimeFor({ gitExecutable: wrapper })
    const next = await childOf(fixture.repo, fixture.initial, "next")

    const failure = await runtime.backend.compareAndSwap(fixture.repo, "refs/heads/main", next, fixture.initial).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(GitSignaled)
    expect(failure).toMatchObject({ signal: "SIGKILL" })
    expect((failure as GitSignaled).command).toContain("update-ref")
    expect(await git(fixture.repo, "rev-parse", "refs/heads/main")).toBe(fixture.initial)
    expect(locks(fixture.repo)).toEqual([])

    expect(await runtime.backend.compareAndSwap(fixture.repo, "refs/heads/main", next, fixture.initial)).toBe("swapped")
    expect(await git(fixture.repo, "rev-parse", "refs/heads/main")).toBe(next)
  })

  test("an idle kept process is closed after keptIdleMs on its EOF, and the next request starts a fresh one", async () => {
    const fixture = await store()
    const spawned = watchSpawns()
    const runtime = runtimeFor({ keptIdleMs: 200 })
    await runtime.backend.head(fixture.repo, "refs/heads/main")
    const [first] = spawned("cat-file", "--batch")
    expect(await within(first!.closed, "the idle reader's close")).toEqual({ code: 0, signal: null })

    await runtime.backend.head(fixture.repo, "refs/heads/main")
    expect(spawned("cat-file", "--batch")).toHaveLength(2)
  })

  test("close() ends each of the five kept processes on its EOF, exit 0", async () => {
    const fixture = await store()
    const spawned = watchSpawns()
    const runtime = createShellRuntime()
    const commit = await runtime.backend.writeCommit(fixture.repo, {
      parent: fixture.initial,
      changes: new Map([["a/b.md", "kept\n"]]),
      time: 1_795_980_000,
      writer: "dev-14",
      instance: "kept-close",
      seq: 1,
      message: "kept close",
    })
    expect(await runtime.backend.compareAndSwap(fixture.repo, "refs/heads/main", commit, fixture.initial)).toBe(
      "swapped",
    )
    const kept = {
      reader: spawned("cat-file", "--batch"),
      blobs: spawned("hash-object", "--stdin-paths").filter(({ child }) => !child.spawnargs.includes("commit")),
      commits: spawned("hash-object", "--stdin-paths", "commit"),
      trees: spawned("mktree", "--batch"),
      refs: spawned("update-ref", "--stdin"),
    }
    for (const [name, started] of Object.entries(kept)) {
      expect(started, `one kept ${name} process`).toHaveLength(1)
      expect(started[0]!.child.exitCode, `the kept ${name} process still runs`).toBeNull()
    }

    await runtime.close()
    for (const [name, [only]] of Object.entries(kept)) {
      expect(await within(only!.closed, `the kept ${name} process's end`), name).toEqual({ code: 0, signal: null })
    }
  })

  test("a kept process is replaced after 4,096 requests, the retired one ending on its EOF", async () => {
    const fixture = await store()
    const spawned = watchSpawns()
    const runtime = runtimeFor()
    // KEPT_REQUESTS_PER_PROCESS in src/shell.ts: the 4,097th request is the first on a fresh process.
    for (let request = 0; request < 4_097; request += 1) await runtime.backend.head(fixture.repo, "refs/heads/main")
    const readers = spawned("cat-file", "--batch")
    expect(readers).toHaveLength(2)
    expect(await within(readers[0]!.closed, "the retired reader's end")).toEqual({ code: 0, signal: null })
    expect(readers[1]!.child.exitCode).toBeNull()
  }, 120_000)

  /**
   * A kept reader left to end on EOF after its host was gone became an orphan, reaped only when its new parent got
   * round to it and a zombie in the group it ran in until then: under the "inherit" lifetime the host's own group, so
   * cas-p99, which proves its evidence child's group gone once the child exits, read it alive (42107 consumer census).
   * The wrapper lingers a second after Git ends, so a reader the host leaves behind is still there when it returns.
   */
  test.each(["standalone", "inherit"] as const)(
    "a host that never calls close() exits on its own, once it has ended and reaped its kept reader (%s)",
    async (lifetime) => {
      const fixture = await store()
      const dir = scratch()
      const starts = join(dir, "starts.log")
      const wrapper = writeWrapper(dir, [`echo "$$ $*" >> '${starts}'`, `'${realGit}' "$@"`, "sleep 1"])
      // The fixture keeps its idle close two minutes off, so a host held up by its kept reader is caught by this limit.
      const host = spawnSync("bun", [hostExit, fixture.repo, wrapper, lifetime], { encoding: "utf8", timeout: 60_000 })
      expect(host.signal, `the host was still running after 60 s: ${host.stderr}`).toBeNull()
      expect(host.status, host.stderr).toBe(0)
      expect(JSON.parse(host.stdout.trim())).toEqual({ head: fixture.initial })

      const reader = readFileSync(starts, "utf8")
        .split("\n")
        .find((line) => line.endsWith(" cat-file --batch"))
      expect(reader, "the host started a kept reader").toBeDefined()
      const pid = Number(reader!.split(" ")[0])
      expect(gone(pid), `kept reader ${pid} outlived its host`).toBe(true)
    },
    90_000,
  )

  test("backends made with the same options share one kept set per repository; other options get their own", async () => {
    const fixture = await store()
    const spawned = watchSpawns()
    const shared = runtimeFor()
    for (let made = 0; made < 20; made += 1) {
      expect(await createShellBackend().head(fixture.repo, "refs/heads/main")).toBe(fixture.initial)
    }
    expect(await shared.backend.head(fixture.repo, "refs/heads/main")).toBe(fixture.initial)
    expect(spawned("cat-file", "--batch"), "twenty-one backends, one kept reader").toHaveLength(1)

    const other = runtimeFor({ keptIdleMs: 60_000 })
    expect(await other.backend.head(fixture.repo, "refs/heads/main")).toBe(fixture.initial)
    expect(spawned("cat-file", "--batch"), "another idle close is another set").toHaveLength(2)
  })

  test("lookups asked together share kept requests; one write's lookups go one at a time, a request or two each", async () => {
    const fixture = await store()
    const spawned = watchSpawns()
    const runtime = runtimeFor()
    const files = await open({ repo: fixture.repo, ref: "main", writer: "kept-asks", backend: runtime.backend })
    const seeded = await files.transact(async (map) => {
      for (let n = 0; n < 300; n += 1) map.set(`seed/n${n}.md`, `${n}\n`)
    }, "seed 300 files")
    const readers = spawned("cat-file", "--batch")
    expect(readers, "one kept reader").toHaveLength(1)
    const requests = countWrites(readers[0]!.child)
    // Callers that do not wait for one another share the reader's requests.
    const entries = await Promise.all(
      Array.from({ length: 600 }, (_, n) =>
        runtime.backend.readTreeExact(fixture.repo, seeded.oid, n < 300 ? `seed/n${n}.md` : `seed/absent${n}.md`),
      ),
    )
    expect(entries.filter((entry) => entry !== undefined)).toHaveLength(300)
    expect(requests(), "kept reader requests for 600 lookups asked together").toBeLessThanOrEqual(16)
    // One write makes its backend calls one at a time (lazy-base.test.ts says why), so its 600 paths' lookups share
    // nothing among themselves: a request or two per path, and never a listing of the tree.
    const before = requests()
    const written = await files.transact(async (map) => {
      for (let n = 0; n < 300; n += 1) {
        map.set(`seed/n${n}.md`, `changed ${n}\n`)
        map.set(`added/a${n}.md`, `${n}\n`)
      }
    }, "change 300 files and add 300")
    expect(requests() - before, "kept reader requests for one 600-path write").toBeLessThanOrEqual(1_200)
    expect(spawned("cat-file", "--batch"), "still one kept reader").toHaveLength(1)
    expect(await git(fixture.repo, "show", `${written.oid}:seed/n299.md`)).toBe("changed 299")
    expect(await git(fixture.repo, "show", `${written.oid}:added/a0.md`)).toBe("0")
  })

  test("a ref name Git refuses fails only its own caller, never a lookup asked beside it", async () => {
    const fixture = await store()
    // A reader that answers like Git one name at a time, so a request of many names keeps it busy, and that ends as
    // Git ends when a name makes Git exit (`main@{upstream}` in a store with no upstream exits 128).
    const wrapper = writeWrapper(scratch(), [
      'case " $* " in',
      '*" cat-file --batch "*)',
      "  while IFS= read -r name; do",
      `    printf '%s\\n' "$name" | '${realGit}' "$@" || exit $?`,
      "  done ;;",
      "esac",
      `exec '${realGit}' "$@"`,
    ])
    const runtime = runtimeFor({ gitExecutable: wrapper })
    const files = await open({ repo: fixture.repo, ref: "main", writer: "kept-refused", backend: runtime.backend })
    const seeded = await files.transact(async (map) => {
      for (let n = 0; n < 40; n += 1) map.set(`seed/n${n}.md`, `${n}\n`)
    }, "seed 40 files")
    const oids = [...(await runtime.backend.readTree(fixture.repo, seeded.oid)).values()].map(({ oid }) => oid)
    // The first request keeps the reader busy; the two asked while it is would share the next one if they could.
    const [busy, refused, exact] = await Promise.allSettled([
      runtime.backend.readBlobs(fixture.repo, oids),
      runtime.backend.head(fixture.repo, "main@{upstream}"),
      runtime.backend.readTreeExact(fixture.repo, seeded.oid, "seed/n7.md"),
    ])
    expect(busy.status).toBe("fulfilled")
    expect(refused.status, "the refused name fails its caller").toBe("rejected")
    expect(exact, "the lookup asked beside it is answered").toMatchObject({
      status: "fulfilled",
      value: { mode: "100644", oid: await git(fixture.repo, "rev-parse", `${seeded.oid}:seed/n7.md`) },
    })
  }, 30_000)

  test("a kept process that cannot be closed is a warning beside the session's own answer", async () => {
    const fixture = await store()
    const dir = scratch()
    // A reader that answers like Git, then outlives its stdin's EOF and ignores SIGTERM.
    const wrapper = writeWrapper(dir, [
      'case " $* " in',
      '*" cat-file --batch "*)',
      "  trap '' TERM",
      "  while IFS= read -r name; do",
      `    printf '%s\\n' "$name" | '${realGit}' "$@" || exit $?`,
      "  done",
      "  while :; do sleep 1; done ;;",
      "esac",
      `exec '${realGit}' "$@"`,
    ])
    const spawned = watchSpawns()
    const warnings: string[] = []
    vi.spyOn(process, "emitWarning").mockImplementation(((warning: string | Error) => {
      warnings.push(String(warning))
    }) as typeof process.emitWarning)
    // A stop signal the OS refuses, as Node reports EPERM: the close then fails by name.
    const kill = process.kill.bind(process)
    const refused = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
      if (signal === "SIGTERM" || signal === "SIGKILL") {
        throw Object.assign(new Error("kill EPERM (simulated)"), { code: "EPERM" })
      }
      return kill(pid, signal)
    }) as typeof process.kill)
    try {
      const head = await inKeptSession(() =>
        createShellBackend({ gitExecutable: wrapper }).head(fixture.repo, "refs/heads/main"),
      )
      expect(head, "the session answers with the call's own value").toBe(fixture.initial)
      expect(warnings.join("\n")).toMatch(/could not stop a kept Git process: kill EPERM \(simulated\)/)
      expect(spawned("cat-file", "--batch")[0]?.child.exitCode, "the reader outlived its close").toBeNull()
    } finally {
      refused.mockRestore()
      const pid = spawned("cat-file", "--batch")[0]?.child.pid
      if (pid !== undefined) process.kill(-pid, "SIGKILL")
    }
  }, 30_000)

  test("one gitomic command closes the kept processes it started before it answers", async () => {
    const fixture = await store()
    const spawned = watchSpawns()
    const stderr: string[] = []
    async function* stdin(): AsyncGenerator<string> {
      yield "written by one command\n"
    }
    const code = await main(["write", `${fixture.repo}#main`, "-m", "one command", "--create", "a/b.md", "a/b.md=-"], {
      stdin: stdin(),
      stdout: { write: () => true },
      stderr: { write: (chunk: string) => stderr.push(chunk) },
    })
    expect(code, stderr.join("")).toBe(0)
    expect(await git(fixture.repo, "show", "main:a/b.md")).toBe("written by one command")
    const kept = [
      ...spawned("cat-file", "--batch"),
      ...spawned("hash-object", "--stdin-paths"),
      ...spawned("mktree", "--batch"),
      ...spawned("update-ref", "--stdin"),
    ]
    expect(kept.length, "the write ran on kept processes").toBeGreaterThanOrEqual(5)
    for (const { child } of kept) {
      expect(
        [child.exitCode, child.signalCode],
        `${child.spawnargs.join(" ")} ended on EOF before main answered`,
      ).toEqual([0, null])
    }
  })
})

const REFUSALS = ["stale", "exists", "missing", "held"] as const

describe.each(refFormats)(
  "the kept ref writer refuses a compare-and-swap as the one-shot update-ref did, %s refs",
  (refFormat) => {
    test.each(REFUSALS)("%s", async (refusal) => {
      const fixture = await store(refFormat)
      const second = await childOf(fixture.repo, fixture.initial, "second")
      const [ref, next, expected] =
        refusal === "stale"
          ? ["refs/heads/main", second, second]
          : refusal === "exists"
            ? ["refs/heads/main", second, ZERO]
            : refusal === "missing"
              ? ["refs/heads/absent", second, fixture.initial]
              : ["refs/heads/main", second, fixture.initial]
      if (refusal === "held") {
        writeFileSync(
          join(fixture.repo, refFormat === "files" ? "refs/heads/main.lock" : "reftable/tables.list.lock"),
          "",
        )
      }

      // What gitomic ran before 42107, and the transaction it runs now, on the same store in the same state.
      const oneShot = spawnSync(realGit, ["--git-dir", fixture.repo, "update-ref", ref, next, expected], {
        encoding: "utf8",
      })
      const transaction = spawnSync(realGit, ["--git-dir", fixture.repo, "update-ref", "--stdin"], {
        input: `start\nupdate ${ref} ${next} ${expected}\nprepare\ncommit\n`,
        encoding: "utf8",
      })
      expect(oneShot.status, oneShot.stderr).toBe(128)
      expect(transaction.status, transaction.stderr).toBe(128)
      // The same refusal, read the one way gitomic reads refusals; only the reporter before it differs.
      const reading = (stderr: string) => parseRefLockFailures(stderr).map(({ reporter: _reporter, ...rest }) => rest)
      expect(reading(transaction.stderr)).toEqual(reading(oneShot.stderr))

      const runtime = runtimeFor()
      const outcome = await runtime.backend.compareAndSwap(fixture.repo, ref, next, expected).then(
        (swap) => swap,
        (error: Error) => `error: ${error.message}`,
      )
      const kind = (answer: string) => (answer.startsWith("error: ") ? "error" : answer)
      // The outcome the one-shot path gave for the same text (compareAndSwap at eaa59c9).
      const failures = parseRefLockFailures(oneShot.stderr)
      const before = failures.some(({ form }) => form !== "held")
        ? "moved"
        : failures.some(({ form }) => form === "held")
          ? "locked"
          : "error"
      expect(kind(outcome), outcome).toBe(before)
      // Git 2.56 words a missing ref `unable to resolve reference` and a held reftable lock `cannot lock references`,
      // which REF_LOCK_FAILURE does not read, so both paths report them as errors (before 42107 too). Issue 42202
      // (@km/code/42202-gitomic-misread-ref-refusals) makes them read as moved and locked.
      const now = {
        stale: "moved",
        exists: "moved",
        missing: "error",
        held: refFormat === "files" ? "locked" : "error",
      }
      expect(kind(outcome), outcome).toBe(now[refusal])
      expect(await git(fixture.repo, "rev-parse", "refs/heads/main")).toBe(fixture.initial)
    })
  },
)

describe.each(refFormats)("a writer killed at each step of its commit, %s refs", (refFormat) => {
  test.each(["objects", "prepare", "commit"] as const)(
    "killed at %s: no lock, fsck clean, the ref old or new, the retry lands once",
    async (step) => {
      const fixture = await store(refFormat)
      const dir = scratch()
      const log = join(dir, "update-ref.log")
      const wrapper = writeWrapper(dir, [
        `case " $* " in *" update-ref --stdin "*) exec node '${crashUpdateRef}' "$@" ;; esac`,
        `exec '${realGit}' "$@"`,
      ])
      const writer = (crashStep: string) =>
        spawnSync("bun", [crashWitness, fixture.repo, fixture.initial, wrapper], {
          encoding: "utf8",
          timeout: 60_000,
          env: { ...process.env, CRASH_STEP: crashStep, CRASH_LOG: log, CRASH_REAL_GIT: realGit },
        })

      const killed = writer(step)
      expect(killed.signal, `${killed.stderr}\n${existsSync(log) ? readFileSync(log, "utf8") : "no log"}`).toBe(
        "SIGKILL",
      )
      // The stand-in outlives the writer it killed: Git under it ends once its stdin does.
      await until(() => existsSync(log) && readFileSync(log, "utf8").includes("git exited"), "the ref writer's end")
      const record = readFileSync(log, "utf8")
      expect(record).toContain(`killed ${step}\n`)
      const update = /update refs\/heads\/main ([0-9a-f]{40}) ([0-9a-f]{40})/u.exec(record)
      expect(update?.[2], record).toBe(fixture.initial)
      const commit = update![1]!

      // Git aborts a transaction its writer never committed and keeps one it did; nothing is left locked.
      expect(await git(fixture.repo, "rev-parse", "refs/heads/main")).toBe(step === "commit" ? commit : fixture.initial)
      expect(locks(fixture.repo)).toEqual([])
      expectFsckClean(fixture.repo)
      // Every object the commit names was written before any ref work began, whether the ref reached it or not.
      await git(fixture.repo, "rev-list", "--objects", commit)

      // The retry: the same writer again. Its commit id is the same, and the compare-and-swap lands it exactly once.
      const retry = writer("none")
      expect(retry.status, retry.stderr).toBe(0)
      expect(JSON.parse(retry.stdout.trim())).toEqual({ commit, cas: step === "commit" ? "moved" : "swapped" })
      expect(await git(fixture.repo, "rev-parse", "refs/heads/main")).toBe(commit)
      expect(await git(fixture.repo, "rev-list", "--count", `${fixture.initial}..refs/heads/main`)).toBe("1")
      expect(locks(fixture.repo)).toEqual([])
      expectFsckClean(fixture.repo)
    },
    120_000,
  )
})
