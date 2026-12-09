/**
 * @failure hh #42693: live 2026-12-09 13:25Z a checkout merge met another git's index.lock after the landing's paths
 *          were staged; the rollback `git reset` ran 2 ms later into the same lock and the index stayed staged over the
 *          old ref, while the outcome read as a plain index-locked wait that km retried silently.
 * @ruling @cto 0fbd92d2 (B): the rollback is retried while index.lock is held, bounded; a rollback that still cannot run
 *         is its own outcome, undo-failed, never index-locked.
 * @level l1 - temporary repositories; the foreign lock holder is injected at the git spawn
 * @consumer src/project.ts synchronizeCheckoutToCommit and the carry, read by km landing-projection.ts
 * @testonly none
 */
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, afterEach, describe, expect, test, vi } from "vitest"

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) }
})

import { projectRemoteFirstFastForward, synchronizeCheckoutToCommit } from "../src/index.js"
import { UNDO_INDEX_LOCK_RETRY_MS } from "../src/project.js"

const roots: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function git(root: string, ...args: string[]): string {
  const native = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  })
  if ((native.status ?? 1) !== 0) throw new Error(`git ${args.join(" ")} failed: ${native.stderr || native.stdout}`)
  return (native.stdout ?? "").trim()
}

/** A checkout one landing behind its origin, with the landing's bytes already on disk at tracked.md (staged on merge). */
function stagedLanding(): {
  checkout: string
  before: string
  landed: string
  lockFile: string
} {
  const root = mkdtempSync(join(tmpdir(), "gitomic-undo-retry-"))
  roots.push(root)
  const seed = join(root, "seed")
  git(root, "init", "-q", "--initial-branch=main", "seed")
  writeFileSync(join(seed, "tracked.md"), "# original\n")
  writeFileSync(join(seed, "bystander.md"), "# bystander\n")
  git(seed, "add", ".")
  git(seed, "commit", "-qm", "baseline")
  const bare = join(root, "origin.git")
  git(root, "init", "-q", "--bare", "--initial-branch=main", "origin.git")
  git(seed, "remote", "add", "origin", bare)
  git(seed, "push", "-qu", "origin", "main")
  const checkout = join(root, "checkout")
  git(root, "clone", "-q", bare, "checkout")
  const before = git(checkout, "rev-parse", "HEAD")
  writeFileSync(join(seed, "tracked.md"), "# landed\n")
  git(seed, "commit", "-qam", "land tracked.md")
  git(seed, "push", "-q", "origin", "main")
  const landed = git(seed, "rev-parse", "HEAD")
  // The writer already put the landing's bytes in the checkout: dirt that equals the landing, so it is staged first.
  writeFileSync(join(checkout, "tracked.md"), "# landed\n")
  git(checkout, "fetch", "-q", "origin", "main")
  const lockFile = join(git(checkout, "rev-parse", "--absolute-git-dir"), "index.lock")
  return { checkout, before, landed, lockFile }
}

/**
 * Another git takes index.lock just as the checkout merge starts. `releaseOnReset` names the rollback attempt that
 * finds it released (1 = the first); undefined holds it through every attempt.
 */
async function lockAtMerge(lockFile: string, releaseOnReset: number | undefined): Promise<{ resets: () => number }> {
  const native = await vi.importActual<typeof import("node:child_process")>("node:child_process")
  let resets = 0
  let locked = false
  vi.mocked(spawnSync).mockImplementation(((command: string, args: readonly string[], options: object) => {
    if (command === "git" && args.includes("read-tree") && args.includes("-u") && !args.includes("-n") && !locked) {
      locked = true
      writeFileSync(lockFile, "another git's half-written index\n")
    }
    if (command === "git" && args.includes("reset")) {
      resets += 1
      if (releaseOnReset !== undefined && resets >= releaseOnReset) rmSync(lockFile, { force: true })
    }
    return native.spawnSync(command, args, options)
  }) as typeof spawnSync)
  return { resets: () => resets }
}

describe("#42693 B: a rollback that meets index.lock is retried, and one that cannot run is undo-failed", () => {
  test("the merge fails on a foreign index.lock; the rollback is retried until the lock goes and the index is restored", async () => {
    const { checkout, before, landed, lockFile } = stagedLanding()
    git(checkout, "update-ref", "refs/heads/main", landed, before)
    const seam = await lockAtMerge(lockFile, 3)
    try {
      const outcome = synchronizeCheckoutToCommit({
        repoRoot: checkout,
        from: before,
        to: landed,
        ref: "refs/heads/main",
        expectedDirtyPaths: ["tracked.md"],
      })
      expect(outcome, JSON.stringify(outcome)).toMatchObject({
        ok: false,
        kind: "index-locked",
        lockPath: lockFile,
      })
      expect(seam.resets()).toBeGreaterThanOrEqual(3)
    } finally {
      rmSync(lockFile, { force: true })
    }
    expect(git(checkout, "rev-parse", "HEAD")).toBe(landed)
    // The index is the old tree again: nothing is left staged over it.
    expect(git(checkout, "diff", "--cached", "--name-only", before)).toBe("")
  })

  test("a rollback the lock blocks past the bound is undo-failed, naming the ref and the staged paths", async () => {
    const { checkout, before, landed, lockFile } = stagedLanding()
    const seam = await lockAtMerge(lockFile, undefined)
    const started = Date.now()
    git(checkout, "update-ref", "refs/heads/main", landed, before)
    let outcome: ReturnType<typeof synchronizeCheckoutToCommit>
    try {
      outcome = await synchronizeCheckoutToCommit({
        repoRoot: checkout,
        from: before,
        to: landed,
        ref: "refs/heads/main",
        expectedDirtyPaths: ["tracked.md"],
      })
    } finally {
      rmSync(lockFile, { force: true })
    }
    expect(outcome, JSON.stringify(outcome)).toMatchObject({
      ok: false,
      kind: "undo-failed",
      stagedOver: before,
      paths: ["tracked.md"],
      cause: "index-locked",
    })
    if (outcome.kind !== "undo-failed") throw new Error("unreachable")
    expect(outcome.error).toMatch(new RegExp(`^undo-failed: index staged over refs/heads/main \\(${before}\\)`, "u"))
    expect(outcome.error).toContain("tracked.md")
    expect(outcome.error).toContain("index.lock")
    expect(seam.resets()).toBeGreaterThan(1)
    expect(Date.now() - started).toBeGreaterThanOrEqual(UNDO_INDEX_LOCK_RETRY_MS)
    // The outcome tells the truth: the index really is the old tree with the landing's path staged over it.
    expect(git(checkout, "rev-parse", "HEAD")).toBe(landed)
    expect(git(checkout, "diff", "--cached", "--name-only", before)).toBe("tracked.md")
  })
  test("#42693 A: a projection whose real merge meets the lock after its ref moved undoes nothing, and is carried forward", async () => {
    const { checkout, landed, lockFile } = stagedLanding()
    const seam = await lockAtMerge(lockFile, undefined)
    let outcome: Awaited<ReturnType<typeof projectRemoteFirstFastForward>>
    try {
      outcome = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to: landed,
        ref: "refs/heads/main",
        remote: "origin",
        expectedDirtyPaths: ["tracked.md"],
      })
    } finally {
      rmSync(lockFile, { force: true })
    }
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: false, kind: "index-locked", lockPath: lockFile })
    if (outcome.ok) throw new Error("unreachable")
    expect(outcome.error).toContain(`The ref already holds ${landed}`)
    expect(seam.resets(), "nothing to undo after the move").toBe(0)
    expect(git(checkout, "rev-parse", "HEAD")).toBe(landed)
    vi.restoreAllMocks()

    const carried = await projectRemoteFirstFastForward({
      repoRoot: checkout,
      to: landed,
      ref: "refs/heads/main",
      remote: "origin",
      expectedDirtyPaths: [], // the failed merge left tracked.md equal to the index: no dirt now
    })
    expect(carried.ok, "error" in carried ? carried.error : "").toBe(true)
    expect(git(checkout, "diff", "--cached", "--name-only", "HEAD")).toBe("")
  })
})
