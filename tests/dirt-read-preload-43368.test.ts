// @failure A deferred dirt proof nobody waits on still stats the index with git's preload threads (239 ms CPU per read
// on a 44k-entry checkout, 32 cores, hh #43368), or the per-call option changes what the read answers.
// @level l1
// @consumer km2 vault runDeferredCheck (verifyCheckoutDirt with { preloadIndex: false }), every worktreeDirtyPaths caller
/**
 * @reach fs-walk <fixture-only: checkout directory reads use temporary repositories>
 * @testonly none
 */
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "vitest"
import { verifyCheckoutDirt, worktreeDirtyPaths } from "../src/project.ts"

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "Dirt Test",
  GIT_AUTHOR_EMAIL: "dirt@example.org",
  GIT_COMMITTER_NAME: "Dirt Test",
  GIT_COMMITTER_EMAIL: "dirt@example.org",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
}
const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8" })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout.trim()
}

function dirtyCheckout(): { root: string; head: string; trace: string } {
  const root = mkdtempSync(join(tmpdir(), "gitomic-dirt-preload-"))
  roots.push(root)
  git(root, "init", "-q", "-b", "main")
  writeFileSync(join(root, "kept.md"), "# kept\n")
  writeFileSync(join(root, "edited.md"), "# edited\n")
  git(root, "add", "-A")
  git(root, "commit", "-qm", "base")
  writeFileSync(join(root, "edited.md"), "# edited by a person\n")
  mkdirSync(join(root, "new"))
  writeFileSync(join(root, "new/untracked.md"), "# untracked\n")
  return { root, head: git(root, "rev-parse", "HEAD"), trace: join(root, "..", `${root.split("/").pop()}.trace2`) }
}

/** The `diff` git runs a dirt read made, from a trace2 event log: does its argv turn preload off? */
function diffArgv(trace: string): string[][] {
  return readFileSync(trace, "utf8")
    .split("\n")
    .filter((line) => line.includes('"event":"start"'))
    .map((line) => (JSON.parse(line) as { argv: string[] }).argv)
    .filter((argv) => argv.includes("diff"))
}

describe("a dirt read can run without git's preload-index threads (hh #43368, @cto f0025bb9)", () => {
  test("{ preloadIndex: false } reaches the diff HEAD git runs and answers the same pathset; the default leaves git's default", () => {
    const { root, trace } = dirtyCheckout()
    roots.push(trace)
    const traced = { ...env, GIT_TRACE2_EVENT: trace }

    const threaded = worktreeDirtyPaths(root, traced)
    const single = worktreeDirtyPaths(root, traced, { preloadIndex: false })

    expect(single).toEqual(["edited.md", "new/untracked.md"])
    expect(threaded).toEqual(single)
    const [first, second] = diffArgv(trace)
    expect(first!.join(" ")).not.toContain("core.preloadIndex")
    expect(second!.join(" ")).toContain("-c core.preloadIndex=false")
  })

  test("verifyCheckoutDirt(check, { preloadIndex: false }) proves the same dirt, and refuses changed dirt the same way", () => {
    const { root, head, trace } = dirtyCheckout()
    roots.push(trace)
    const check = {
      repoRoot: root,
      ref: "refs/heads/main",
      from: head,
      to: head,
      expectedDirtyPaths: ["edited.md", "new/untracked.md"],
      baseEnv: { ...env, GIT_TRACE2_EVENT: trace },
    }
    expect(verifyCheckoutDirt(check, { preloadIndex: false })).toEqual(verifyCheckoutDirt(check))
    expect(verifyCheckoutDirt(check, { preloadIndex: false })).toMatchObject({ ok: true, kind: "synchronized" })
    expect(diffArgv(trace).filter((argv) => argv.join(" ").includes("-c core.preloadIndex=false"))).toHaveLength(2)

    writeFileSync(join(root, "kept.md"), "# changed under the proof\n")
    expect(verifyCheckoutDirt(check, { preloadIndex: false })).toMatchObject({
      ok: false,
      kind: "dirt-changed",
      observedDirtyPaths: ["edited.md", "kept.md", "new/untracked.md"],
    })
  })
})
