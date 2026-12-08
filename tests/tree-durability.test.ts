// @failure Gitomic reports a synced ref whose new loose tree files were never fsynced: `mktree -z --batch` writes a
// tree object without syncing the file, and the directory sync that follows makes only its NAME durable, so a power
// cut leaves the ref naming trees whose contents are gone (hh 39555).
// @level l2
// @consumer every store that commits through the shell backend: the boundary between a written object and the ref that publishes it
// @testonly none
/**
 * @reach fs-walk <fixture-only: disposable bare stores under the OS temp directory, driven through one traced child>
 */
import { spawnSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, test } from "vitest"

import { createBareRepo, git } from "./helpers/git.js"

const roots: string[] = []
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** `strace` is the witness's instrument; a host without it cannot observe this, and says so instead of passing. */
const straceAvailable = spawnSync("strace", ["-V"], { stdio: "ignore" }).status === 0

/** One traced line: `pid HH:MM:SS.micro name(args...) = result` under `strace -tt`. */
const LINE = /^(\d+)\s+([\d:.]+)\s+(fsync|link|rename)\((.*)$/u
/** Git names a loose object by linking its temporary file: `link("<tmp>", "<final>")`. */
const LINKAGE = /^"([^"]*)", "([^"]*)"\)/u
const DECORATED_FD = /^\d+<([^>]*)>/u

/** Seconds into the traced wall-clock day: `-tt` prints a clock time, and only its order matters here. */
const timestampOf = (stamp: string): number => {
  const [hours, minutes, seconds] = stamp.split(":")
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)
}

type Trace = Readonly<{
  /** Each fsync with the path `strace -y` decorated its descriptor with: the file, not just the directory. */
  fsyncs: ReadonlyArray<{ at: number; path: string }>
  /** Each link, which is how a loose object's temporary file becomes its object id. */
  links: ReadonlyArray<{ at: number; from: string; to: string }>
  /** When Git renamed its lock file onto the ref, the moment the ref names the commit: every object write precedes it. */
  refSwapAt: number | undefined
}>

const parseTrace = (text: string, ref: string): Trace => {
  const fsyncs: Array<{ at: number; path: string }> = []
  const links: Array<{ at: number; from: string; to: string }> = []
  for (const line of text.split("\n")) {
    const match = LINE.exec(line)
    if (match === null) continue
    const at = timestampOf(match[2] as string)
    const name = match[3]
    const rest = match[4] as string
    if (name === "fsync") {
      const decorated = DECORATED_FD.exec(rest)
      if (decorated !== null) fsyncs.push({ at, path: decorated[1] as string })
      continue
    }
    if (name === "link" || name === "rename") {
      const linked = LINKAGE.exec(rest)
      if (linked !== null) links.push({ at, from: linked[1] as string, to: linked[2] as string })
      continue
    }
  }
  // The commit's own ref CAS lands when Git renames `<ref>.lock` onto the ref. The kept `update-ref --stdin` (42107)
  // takes the ref and the commit on stdin, so its argv names neither: the rename is the moment that counts anyway.
  const swaps = links.filter(({ from, to }) => to.endsWith(`/${ref}`) && from === `${to}.lock`).map(({ at }) => at)
  return { fsyncs, links, refSwapAt: swaps.length === 0 ? undefined : Math.min(...swaps) }
}

describe.skipIf(!straceAvailable)("commit durability (hh 39555)", () => {
  test("syncs every new loose object file before the ref compare-and-swap", async () => {
    // A files ref store, whose ref lands as one rename the trace shows.
    const fixture = await createBareRepo({ refFormat: "files" })
    cleanups.push(fixture.cleanup)
    const root = await mkdtemp(join(tmpdir(), "gitomic-tree-durability-"))
    roots.push(root)
    const parent = fixture.initial
    const ref = "refs/heads/tree-sync-probe"
    const tracePath = join(root, "syscalls.txt")
    const witness = join(import.meta.dirname, "fixtures", "tree-durability-witness.ts")
    const traced = spawnSync(
      "strace",
      // `-s`/`-v`: without them strace elides long paths, and a link or rename would read as `...`.
      [
        "-f",
        "-y",
        "-tt",
        "-s",
        "4096",
        "-v",
        "-e",
        "trace=fsync,rename,link,linkat",
        "-o",
        tracePath,
        // The witness imports Gitomic's TypeScript sources, so it runs under Bun like the other fixtures do.
        "bun",
        witness,
        fixture.repo,
        parent,
        ref,
      ],
      { encoding: "utf8" },
    )
    expect(traced.status, traced.stderr).toBe(0)
    const outcome = JSON.parse(traced.stdout.trim().split("\n").at(-1) ?? "{}") as {
      commit?: string
      cas?: string
      readback?: string
    }
    expect(outcome.cas, "the swap the witness judges must be the successful one").toBe("swapped")
    expect(outcome.readback, "and its readback names the commit").toBe(outcome.commit)
    const commit = outcome.commit as string

    // The objects this landing added: one blob per change, one tree per new directory, and the commit itself.
    const added = (await git(fixture.repo, "rev-list", "--objects", "--no-object-names", commit, `^${parent}`))
      .split("\n")
      .filter((line) => line !== "")
    const trees: string[] = []
    for (const id of added) if ((await git(fixture.repo, "cat-file", "-t", id)) === "tree") trees.push(id)
    expect(trees.length, "the witness change must write several trees").toBeGreaterThan(6)

    const trace = parseTrace(readFileSync(tracePath, "utf8"), ref)
    const refSwapAt = trace.refSwapAt
    expect(refSwapAt, "the trace must show the ref compare-and-swap").toBeDefined()
    // A file's content is durable only once it was fsynced; the link gives the temporary file its object id, and the
    // directory sync gitomic runs afterwards makes that name durable but says nothing about the bytes. A writer may
    // sync either the temporary file before the link (Git's own order) or the named object after it.
    const unsynced = added.filter((id) => {
      const linked = trace.links.find(({ to }) => to.endsWith(`/objects/${id.slice(0, 2)}/${id.slice(2)}`))
      if (linked === undefined) return true
      return !trace.fsyncs.some(
        ({ at, path }) =>
          at < (refSwapAt as number) &&
          linked.at < (refSwapAt as number) &&
          (path === linked.to || (path === linked.from && at < linked.at)),
      )
    })
    const unsyncedTrees = unsynced.filter((id) => trees.includes(id))
    expect(
      unsyncedTrees,
      `trees whose file content was never fsynced before the ref swap: ${unsyncedTrees.join(", ")}`,
    ).toEqual([])
  }, 120_000)
})
