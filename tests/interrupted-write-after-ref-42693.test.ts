/**
 * @failure hh #42693 A moves the ref before writing the index. A native git killed inside that window leaves HEAD at
 *          the landing, its index.lock held and a landing path unwritten; the rerun then read "already-current" (the
 *          ref matched and the captured dirt matched) and km reported a half-written checkout as current (27401 kill).
 * @level l1 - temporary repositories; the crashed writer is its leftover index.lock and its missing worktree path
 * @consumer src/project.ts synchronizeCheckoutToCommit, read by km landing-projection.ts recovery reruns
 * @testonly none
 */
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, describe, expect, test } from "vitest"

import { synchronizeCheckoutToCommit } from "../src/index.js"

const roots: string[] = []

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

/** HEAD and the index at the landing, one landing path never written, and the dead writer's index.lock left behind. */
function interruptedAfterRefMove(): { checkout: string; landed: string } {
  const checkout = mkdtempSync(join(tmpdir(), "gitomic-interrupted-42693-"))
  roots.push(checkout)
  git(checkout, "init", "-q", "-b", "main")
  writeFileSync(join(checkout, "tracked.md"), "landed\n")
  writeFileSync(join(checkout, "zz-second.md"), "landed second\n")
  git(checkout, "add", ".")
  git(checkout, "commit", "-qm", "landing")
  const landed = git(checkout, "rev-parse", "HEAD")
  unlinkSync(join(checkout, "zz-second.md"))
  writeFileSync(join(checkout, ".git", "index.lock"), "")
  return { checkout, landed }
}

describe("hh #42693 A: a held index lock is never read as a current checkout", () => {
  test.for([false, true])("recovery=%s: the ref at the landing over a held index.lock refuses", (recovery) => {
    const { checkout, landed } = interruptedAfterRefMove()
    const outcome = synchronizeCheckoutToCommit({
      repoRoot: checkout,
      from: landed,
      to: landed,
      ref: "refs/heads/main",
      // The caller captured the crash's own dirt, so a dirt comparison alone matches.
      expectedDirtyPaths: ["zz-second.md"],
      ...(recovery ? { recovery: true as const } : {}),
    })
    expect(outcome.ok).toBe(false)
    // An ordinary projection waits the lock out; recovery refuses with the facts it read (a dead writer's lock).
    expect(outcome.kind).toBe(recovery ? "dirt-unverifiable" : "index-locked")
    expect(outcome.ok === false ? outcome.error : "").toContain("index.lock")
    if (recovery) {
      expect(outcome.ok === false ? outcome.error : "").toContain("Dirty paths observed: [zz-second.md]")
      expect(outcome.ok === false ? outcome.error : "").toContain("Recovery refusal facts")
    }
  })
})
