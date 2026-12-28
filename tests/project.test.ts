// @failure The projector could falsely report current over stale files, lose uncommitted dirt, fail to report a stranded local commit with exit 4, or tear on a concurrent ref advance.
// @level l1
// @consumer gitomic project and apply --checkout callers, including state-checkout-sync and km create
/**
 * @reach fs-walk <fixture-only: checkout directory reads use temporary repositories>
 */

import { spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest"

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) }
})

import {
  projectCheckoutWithSetAside,
  projectCheckout,
  projectRemoteFirstFastForward,
  synchronizeCheckoutToCommit,
  verifyCheckoutDirt,
  worktreeDirtyPaths,
  worktreeByteDifferences,
} from "../src/index.js"
import { gitOutcomeForTest } from "../src/project.js"
import { checkoutLockPath, holdCheckoutLock } from "../src/checkout-lock.ts"
import { fileURLToPath } from "node:url"

const roots: string[] = []

beforeEach(() => {
  vi.stubEnv("GIT_AUTHOR_NAME", "CLI Test")
  vi.stubEnv("GIT_AUTHOR_EMAIL", "cli@example.org")
  vi.stubEnv("GIT_COMMITTER_NAME", "CLI Test")
  vi.stubEnv("GIT_COMMITTER_EMAIL", "cli@example.org")
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function git(root: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  })
  if ((result.status ?? 1) !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`)
  }
  return (result.stdout ?? "").trim()
}

function advancePastQuietPeriod(): void {
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 180_000)
}

/**
 * `project` and `apply --checkout` hold the checkout lock, which needs Bun, and
 * this suite's runner is Node: every CLI call here runs the real `bun` binary.
 */
async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return runCliSubprocess(args)
}

function runCliSubprocess(args: string[]): { code: number; stdout: string; stderr: string } {
  const binPath = fileURLToPath(new URL("../src/bin.ts", import.meta.url))
  const result = spawnSync("bun", [binPath, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "CLI Test",
      GIT_AUTHOR_EMAIL: "cli@example.org",
      GIT_COMMITTER_NAME: "CLI Test",
      GIT_COMMITTER_EMAIL: "cli@example.org",
    },
  })
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  }
}

function remoteFixture(withStateCheckoutPolicy = false): {
  root: string
  bare: string
  checkout: string
  landAtOrigin: (path: string, content: string, mode?: number) => string
} {
  const root = mkdtempSync(join(tmpdir(), "gitomic-project-"))
  roots.push(root)
  const seed = join(root, "seed")
  git(root, "init", "-q", "--initial-branch=main", "seed")
  git(seed, "config", "user.email", "test@example.com")
  git(seed, "config", "user.name", "Test")
  writeFileSync(join(seed, "tracked.md"), "# original\n")
  writeFileSync(join(seed, "bystander.md"), "# bystander\n")
  if (withStateCheckoutPolicy) {
    writeFileSync(
      join(seed, ".gitomic.conf"),
      "[state-checkout]\n\tquiet-seconds = 120\n\tmax-file-bytes = 4194304\n\tmax-paths = 25\n\tmax-removals = 6\n\tnew-root = docs/\n",
    )
  }
  git(seed, "add", ".")
  git(seed, "commit", "-qm", "baseline")
  const bare = join(root, "origin.git")
  git(root, "init", "-q", "--bare", "--initial-branch=main", "origin.git")
  git(seed, "remote", "add", "origin", bare)
  git(seed, "push", "-qu", "origin", "main")
  const checkout = join(root, "checkout")
  git(root, "clone", "-q", bare, "checkout")
  git(checkout, "config", "user.email", "test@example.com")
  git(checkout, "config", "user.name", "Test")
  let landerCount = 0
  const landAtOrigin = (path: string, content: string, mode?: number): string => {
    const name = `lander-${landerCount}`
    landerCount += 1
    const lander = join(root, name)
    git(root, "clone", "-q", bare, name)
    git(lander, "config", "user.email", "lander@example.invalid")
    git(lander, "config", "user.name", "Lander")
    writeFileSync(join(lander, path), content, mode === undefined ? undefined : { mode })
    git(lander, "add", path)
    git(lander, "commit", "-qm", `land ${path}`)
    git(lander, "push", "-q", "origin", "main")
    return git(lander, "rev-parse", "HEAD")
  }
  return { root, bare, checkout, landAtOrigin }
}

describe("gitomic project and checkout synchronization", () => {
  test("a tag cannot supply the local tip of an unborn checkout branch", async () => {
    const { checkout } = remoteFixture()
    const ref = "refs/heads/release"
    const to = git(checkout, "rev-parse", "HEAD")
    git(checkout, "update-ref", `refs/tags/${ref}`, to)
    git(checkout, "symbolic-ref", "HEAD", ref)
    const result = await projectRemoteFirstFastForward({
      repoRoot: checkout,
      ref,
      sourceRef: "refs/heads/main",
      remote: "origin",
      to,
      expectedDirtyPaths: [],
    })
    expect(result).toMatchObject({ ok: false, kind: "ancestry-unverifiable" })
    expect(git(checkout, "for-each-ref", ref)).toBe("")
  })

  // @failure Retained commits cannot be projected without advancing origin, or a present object outside the fetched history is admitted.
  // @level l1 @consumer retained STATE rail checkout projection @testonly none
  describe("retained sourceRef", () => {
    // @failure A repair preserves local work but changes its source back to main during the continuation.
    test.each(["declaration", "dirty", "local-commit"] as const)(
      "%s repair keeps the retained sourceRef through its continuation",
      async (mode) => {
        const { root, bare, checkout } = remoteFixture(true)
        const retained = join(root, "retained")
        git(root, "clone", "-q", bare, "retained")
        writeFileSync(join(retained, "tracked.md"), "# retained source\n")
        git(retained, "add", "tracked.md")
        git(retained, "commit", "-qm", "retained source")
        const to = git(retained, "rev-parse", "HEAD")
        const sourceRef = "refs/km/retained/state"
        git(retained, "update-ref", sourceRef, to)
        const originTip = git(retained, "rev-parse", "refs/remotes/origin/main")
        git(retained, "update-ref", "refs/heads/main", originTip, to)
        const refsBefore = git(retained, "for-each-ref", "--format=%(refname) %(objectname)")
        const capturedPath = mode === "declaration" ? ".gitomic.conf" : mode === "dirty" ? "tracked.md" : "local.md"
        const original = mode === "declaration" ? readFileSync(join(checkout, capturedPath), "utf8") : ""
        const captured = `${original}# local work\n`
        writeFileSync(join(checkout, capturedPath), captured)
        if (mode === "local-commit") {
          git(checkout, "add", capturedPath)
          git(checkout, "commit", "-qm", "local work")
        }
        advancePastQuietPeriod()

        const result = await projectCheckoutWithSetAside({ repoRoot: checkout, remote: retained, sourceRef })

        expect(result).toMatchObject({ ok: true, kind: "set-aside", to })
        if (!result.ok || result.kind !== "set-aside") throw new Error("expected preserved local work")
        expect(git(checkout, "show", `${result.preserveRef}:${capturedPath}`)).toBe(captured.trimEnd())
        expect(git(checkout, "rev-parse", "HEAD")).toBe(to)
        expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# retained source\n")
        expect(worktreeDirtyPaths(checkout)).toEqual([])
        expect(git(checkout, "rev-parse", "refs/remotes/origin/main")).toBe(originTip)
        expect(git(retained, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(refsBefore)
      },
    )

    test.each(["receipt", "tip", "superseded"] as const)(
      "%s projection uses the retained ref and preserves source refs",
      async (mode) => {
        const { root, bare, checkout } = remoteFixture()
        const retained = join(root, "retained")
        git(root, "clone", "-q", bare, "retained")
        writeFileSync(join(retained, "tracked.md"), "# first retained\n")
        git(retained, "add", "tracked.md")
        git(retained, "commit", "-qm", "first retained")
        const first = git(retained, "rev-parse", "HEAD")
        writeFileSync(join(retained, "tracked.md"), "# second retained\n")
        git(retained, "add", "tracked.md")
        git(retained, "commit", "-qm", "second retained")
        const second = git(retained, "rev-parse", "HEAD")
        const sourceRef = "refs/km/retained/state"
        git(retained, "update-ref", sourceRef, second)
        git(retained, "update-ref", "refs/heads/main", git(retained, "rev-parse", "refs/remotes/origin/main"), second)
        const sourceRefs = git(retained, "for-each-ref", "--format=%(refname) %(objectname)")
        const originTip = git(checkout, "rev-parse", "refs/remotes/origin/main")
        writeFileSync(join(checkout, "bystander.md"), "# local dirt\n")
        const request = {
          repoRoot: checkout,
          remote: retained,
          ref: "refs/heads/main",
          sourceRef,
          expectedDirtyPaths: worktreeDirtyPaths(checkout),
        }
        if (mode === "superseded") {
          expect(await projectRemoteFirstFastForward({ ...request, to: second })).toMatchObject({ ok: true })
        }
        const result =
          mode === "tip"
            ? await projectCheckout(request)
            : await projectRemoteFirstFastForward({ ...request, to: first })
        expect(result).toMatchObject({ ok: true })
        expect(git(checkout, "rev-parse", "HEAD")).toBe(mode === "receipt" ? first : second)
        expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe(
          mode === "receipt" ? "# first retained\n" : "# second retained\n",
        )
        expect(readFileSync(join(checkout, "bystander.md"), "utf8")).toBe("# local dirt\n")
        expect(git(checkout, "rev-parse", "refs/remotes/origin/main")).toBe(originTip)
        expect(git(retained, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(sourceRefs)
      },
    )

    test("refuses an object-present commit outside the fetched history before changing the checkout", async () => {
      const { root, bare, checkout } = remoteFixture()
      git(root, "clone", "-q", bare, "unpublished")
      const unpublished = join(root, "unpublished")
      writeFileSync(join(unpublished, "tracked.md"), "# not on origin\n")
      git(unpublished, "add", "tracked.md")
      git(unpublished, "commit", "-qm", "unpublished object")
      const to = git(unpublished, "rev-parse", "HEAD")
      git(checkout, "fetch", "-q", unpublished, "refs/heads/main")
      expect(git(checkout, "cat-file", "-t", to)).toBe("commit")
      const before = git(checkout, "rev-parse", "HEAD")
      const outcome = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to,
        ref: "refs/heads/main",
        remote: "origin",
        expectedDirtyPaths: [],
      })
      expect(outcome).toMatchObject({ ok: false, kind: "fetch-failed" })
      expect(outcome.ok ? "" : outcome.error).toContain("refs/heads/main")
      expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# original\n")
    })

    test.each(["receipt", "tip"] as const)("%s refuses an unqualified sourceRef before querying Git", async (mode) => {
      const root = mkdtempSync(join(tmpdir(), "gitomic-unqualified-source-"))
      roots.push(root)
      const request = {
        repoRoot: root,
        remote: "origin",
        ref: "refs/heads/main",
        sourceRef: "main",
        to: "0".repeat(40),
        expectedDirtyPaths: [],
      }
      vi.stubEnv("PATH", root)
      vi.mocked(spawnSync).mockClear()
      const result = mode === "tip" ? await projectCheckout(request) : await projectRemoteFirstFastForward(request)
      expect(result).toMatchObject({ ok: false, kind: "fetch-failed" })
      expect(result.ok ? "" : result.error).toContain("sourceRef main")
      expect(spawnSync).not.toHaveBeenCalled()
      expect(readdirSync(root)).toEqual([])
    })
  })

  describe("STATE set-aside repair", () => {
    test("preserves a local-only commit before bringing the checkout to origin", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      writeFileSync(join(checkout, "local.md"), "# local only\n")
      git(checkout, "add", "local.md")
      git(checkout, "commit", "-qm", "local commit")
      const localTip = git(checkout, "rev-parse", "HEAD")
      const remoteTip = landAtOrigin("tracked.md", "# remote advance\n")

      const result = await projectCheckoutWithSetAside({ repoRoot: checkout })

      expect(result).toMatchObject({ ok: true, kind: "set-aside", to: remoteTip, localTip })
      if (!result.ok || result.kind !== "set-aside") throw new Error("expected set-aside outcome")
      expect(git(checkout, "rev-parse", result.preserveRef)).toBe(localTip)
      expect(git(checkout, "rev-parse", "HEAD")).toBe(remoteTip)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# remote advance\n")
      expect(worktreeDirtyPaths(checkout)).toEqual([])
    })

    test("the existing project command reports a verified set-aside ref", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      writeFileSync(join(checkout, "local.md"), "# local only\n")
      git(checkout, "add", "local.md")
      git(checkout, "commit", "-qm", "local commit")
      const localTip = git(checkout, "rev-parse", "HEAD")
      const remoteTip = landAtOrigin("tracked.md", "# remote advance\n")

      const result = await runCli(["project", checkout])

      expect(result.code, result.stderr).toBe(0)
      expect(result.stdout).toContain(`kind=set-aside local=${localTip} to=${remoteTip}`)
      expect(result.stdout).toContain(`preserveRef=refs/preserve/state-checkout/${localTip}`)
      expect(git(checkout, "rev-parse", "HEAD")).toBe(remoteTip)
    })

    test("retries after a crash immediately after the preserve ref is read back", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      writeFileSync(join(checkout, "local.md"), "# local only\n")
      git(checkout, "add", "local.md")
      git(checkout, "commit", "-qm", "local commit")
      const localTip = git(checkout, "rev-parse", "HEAD")
      const remoteTip = landAtOrigin("tracked.md", "# remote advance\n")

      await expect(
        projectCheckoutWithSetAside({
          repoRoot: checkout,
          afterPreserveRef: () => {
            throw new Error("crash")
          },
        }),
      ).rejects.toThrow("crash")
      expect(git(checkout, "rev-parse", "HEAD")).toBe(localTip)
      expect(git(checkout, "rev-parse", `refs/preserve/state-checkout/${localTip}`)).toBe(localTip)
      const retried = await projectCheckoutWithSetAside({ repoRoot: checkout })
      expect(retried).toMatchObject({ ok: true, kind: "set-aside", to: remoteTip })
      expect(worktreeDirtyPaths(checkout)).toEqual([])
    })

    test("a crash after the local ref moves leaves an ordinary projectable checkout", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      writeFileSync(join(checkout, "local.md"), "# local only\n")
      git(checkout, "add", "local.md")
      git(checkout, "commit", "-qm", "local commit")
      const localTip = git(checkout, "rev-parse", "HEAD")
      const remoteTip = landAtOrigin("tracked.md", "# remote advance\n")

      await expect(
        projectCheckoutWithSetAside({
          repoRoot: checkout,
          afterLocalRefMove: () => {
            throw new Error("crash")
          },
        }),
      ).rejects.toThrow("crash")
      expect(git(checkout, "rev-parse", `refs/preserve/state-checkout/${localTip}`)).toBe(localTip)
      expect(git(checkout, "rev-parse", "HEAD")).not.toBe(remoteTip)
      const retried = await projectCheckoutWithSetAside({ repoRoot: checkout })
      expect(retried).toMatchObject({ ok: true, kind: "synchronized", to: remoteTip })
      expect(git(checkout, "rev-parse", "HEAD")).toBe(remoteTip)
      expect(worktreeDirtyPaths(checkout)).toEqual([])
    })

    // #27743 AC2/AC4: blockers are Git-root-relative even when a nested vault requests repair.
    test.each([".", "pm"])(
      "old conflicting direct dirt is saved by exact blob and origin then projects from %s",
      async (directory) => {
        const { checkout, landAtOrigin } = remoteFixture(true)
        const requestedRoot = join(checkout, directory)
        if (directory !== ".") mkdirSync(requestedRoot)
        writeFileSync(join(checkout, "tracked.md"), "# direct local edit\n")
        const localTip = git(checkout, "rev-parse", "HEAD")
        const remoteTip = landAtOrigin("tracked.md", "# remote edit\n")
        advancePastQuietPeriod()

        const result = await projectCheckoutWithSetAside({ repoRoot: requestedRoot })

        expect(result, JSON.stringify(result)).toMatchObject({ ok: true, kind: "set-aside", to: remoteTip, localTip })
        if (!result.ok || result.kind !== "set-aside") throw new Error("expected set-aside outcome")
        expect(git(checkout, "show", `${result.preserveRef}:tracked.md`)).toBe("# direct local edit")
        expect(git(checkout, "rev-parse", "HEAD")).toBe(remoteTip)
        expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# remote edit\n")
        expect(worktreeDirtyPaths(checkout)).toEqual([])
        const preserved = git(
          checkout,
          "for-each-ref",
          "--format=%(refname) %(objectname)",
          "refs/preserve/state-checkout/",
        )
        const second = await projectCheckoutWithSetAside({ repoRoot: requestedRoot })
        expect(second).toMatchObject({ ok: true, kind: "already-current" })
        expect(git(checkout, "write-tree")).toBe(git(checkout, "rev-parse", `${remoteTip}^{tree}`))
        expect(
          git(checkout, "for-each-ref", "--format=%(refname) %(objectname)", "refs/preserve/state-checkout/"),
        ).toBe(preserved)
      },
    )

    // #27743: an unreadable Git root must never fall back to a nested repair path.
    test.each([{ repair: false }, { repair: true }])(
      "an unreadable repair root (set-aside=$repair) refuses by name before projection or clearing",
      async ({ repair }) => {
        const { checkout } = remoteFixture(true)
        const requestedRoot = join(checkout, "pm")
        mkdirSync(requestedRoot)
        const head = git(checkout, "rev-parse", "HEAD")
        const index = git(checkout, "write-tree")
        const bytes = readFileSync(join(checkout, "tracked.md"))
        const native = await vi.importActual<typeof import("node:child_process")>("node:child_process")
        const mocked = vi.mocked(spawnSync)
        let failedRootRead = false
        mocked.mockImplementation((command, args, options) => {
          const result = native.spawnSync(command, args, options)
          if (command === "git" && args?.includes("--show-toplevel")) {
            failedRootRead = true
            return { ...result, status: 128, stdout: "", stderr: "injected root read failure" }
          }
          return result
        })
        try {
          const project = repair ? projectCheckoutWithSetAside : projectCheckout
          const result = await project({ repoRoot: requestedRoot })
          expect(result, JSON.stringify(result)).toMatchObject({
            ok: false,
            kind: repair ? "set-aside-refused" : "dirt-unverifiable",
            localTip: head,
            to: head,
          })
          if (result.ok) throw new Error("expected root-read refusal")
          expect(failedRootRead).toBe(true)
          expect(result.error).toContain(requestedRoot)
          expect(result.error).toContain("injected root read failure")
          expect(result.error).toContain(head)
          expect(result.error).toContain("no index/worktree projection was attempted")
          if (repair) {
            expect(result.error).toContain("initial projection dirt-unverifiable")
            expect(result.error).toContain("no set-aside capture or clearing was attempted")
          }
          expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
          expect(git(checkout, "write-tree")).toBe(index)
          expect(readFileSync(join(checkout, "tracked.md")).equals(bytes)).toBe(true)
          expect(git(checkout, "for-each-ref", "refs/preserve/state-checkout/")).toBe("")
        } finally {
          mocked.mockImplementation(native.spawnSync)
        }
      },
    )

    test("dirty capture restarts from the verified ref after a crash before movement", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      writeFileSync(join(checkout, "tracked.md"), "# direct local edit\n")
      const localTip = git(checkout, "rev-parse", "HEAD")
      const remoteTip = landAtOrigin("tracked.md", "# remote edit\n")
      advancePastQuietPeriod()

      await expect(
        projectCheckoutWithSetAside({
          repoRoot: checkout,
          afterPreserveRef: () => {
            throw new Error("crash")
          },
        }),
      ).rejects.toThrow("crash")
      expect(git(checkout, "rev-parse", "HEAD")).toBe(localTip)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# direct local edit\n")
      const saved = git(checkout, "for-each-ref", "--format=%(refname)", "refs/preserve/state-checkout/")
      expect(saved).toContain("refs/preserve/state-checkout/")

      const retried = await projectCheckoutWithSetAside({ repoRoot: checkout })
      expect(retried).toMatchObject({ ok: true, kind: "set-aside", preserveRef: saved, to: remoteTip })
      expect(git(checkout, "show", `${saved}:tracked.md`)).toBe("# direct local edit")
    })

    test("a crash after clearing the captured path leaves an ordinary projection retry", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      // Exact invalid UTF-8/NUL bytes in the baseline must survive native blob reads.
      const binary = Buffer.from([0, 255, 128, 13, 10, 32, 0])
      writeFileSync(join(checkout, "tracked.md"), binary)
      git(checkout, "add", "tracked.md")
      git(checkout, "commit", "-qm", "Synthetic binary baseline")
      git(checkout, "push", "-q", "origin", "main")
      writeFileSync(join(checkout, "tracked.md"), "# direct local edit\n")
      const localTip = git(checkout, "rev-parse", "HEAD")
      const remoteTip = landAtOrigin("tracked.md", "# remote edit\n")
      advancePastQuietPeriod()

      await expect(
        projectCheckoutWithSetAside({
          repoRoot: checkout,
          afterWorktreeClear: () => {
            throw new Error("crash")
          },
        }),
      ).rejects.toThrow("crash")
      const saved = git(checkout, "for-each-ref", "--format=%(refname)", "refs/preserve/state-checkout/")
      expect(git(checkout, "rev-parse", "HEAD")).toBe(localTip)
      expect(readFileSync(join(checkout, "tracked.md"))).toEqual(binary)
      expect(git(checkout, "show", `${saved}:tracked.md`)).toBe("# direct local edit")

      const retried = await projectCheckoutWithSetAside({ repoRoot: checkout })
      expect(retried).toMatchObject({ ok: true, kind: "synchronized", to: remoteTip })
      expect(git(checkout, "rev-parse", "HEAD")).toBe(remoteTip)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# remote edit\n")
    })

    // A target-equal path must not delay preservation of a distinct genuine conflict (31410, CTO3a64e2a4).
    // Existing equal-only and conflict-only rows cannot exercise repair's mixed selection; both callers matter.
    test.each([false, true])(
      "repair preserves only real conflicting dirt beside a young target-equal file (local commit=%s)",
      async (localCommit) => {
        const { checkout, landAtOrigin } = remoteFixture(true)
        if (localCommit) {
          writeFileSync(join(checkout, "local.md"), "# local commit kept\n")
          git(checkout, "add", "local.md")
          git(checkout, "commit", "-qm", "local-only work")
        }
        const localTip = git(checkout, "rev-parse", "HEAD")
        writeFileSync(join(checkout, "tracked.md"), "# genuine local conflict\n")
        const equal = "# authority bytes already present\n"
        writeFileSync(join(checkout, "bystander.md"), equal)
        landAtOrigin("tracked.md", "# remote tracked edit\n")
        const remoteTip = landAtOrigin("bystander.md", equal)
        advancePastQuietPeriod()
        // Age the genuine conflict, while only the matching file has a young effective timestamp.
        const now = new Date(Date.now())
        utimesSync(join(checkout, "bystander.md"), now, now)

        const result = await projectCheckoutWithSetAside({ repoRoot: checkout })

        expect(result, JSON.stringify(result)).toMatchObject({ ok: true, kind: "set-aside", to: remoteTip })
        if (!result.ok || result.kind !== "set-aside") throw new Error("expected conflict preservation")
        expect(git(checkout, "diff", "--name-only", localTip, result.preserveRef)).toBe("tracked.md")
        expect(git(checkout, "show", `${result.preserveRef}:tracked.md`)).toBe("# genuine local conflict")
        if (localCommit) expect(git(checkout, "show", `${result.preserveRef}:local.md`)).toBe("# local commit kept")
        expect(readFileSync(join(checkout, "bystander.md"), "utf8")).toBe(equal)
        expect(git(checkout, "rev-parse", "HEAD")).toBe(remoteTip)
        expect(worktreeDirtyPaths(checkout)).toEqual([])
      },
    )

    // A local-only commit must be rewound before landing; even target-equal dirt needs capture on its paths.
    test.each([false, true])(
      "repair captures target-equal dirt on a locally committed path (remote edit=%s)",
      async (remoteEdit) => {
        const { checkout, landAtOrigin } = remoteFixture(true)
        const baseBytes = readFileSync(join(checkout, "tracked.md"), "utf8")
        writeFileSync(join(checkout, "tracked.md"), "# local committed edit\n")
        git(checkout, "add", "tracked.md")
        git(checkout, "commit", "-qm", "local-only tracked edit")
        const targetBytes = remoteEdit ? "# remote tracked edit\n" : baseBytes
        const target = landAtOrigin(remoteEdit ? "tracked.md" : "bystander.md", remoteEdit ? targetBytes : "# remote\n")
        writeFileSync(join(checkout, "tracked.md"), targetBytes)
        advancePastQuietPeriod()

        const result = await projectCheckoutWithSetAside({ repoRoot: checkout })

        expect(result, JSON.stringify(result)).toMatchObject({ ok: true, kind: "set-aside", to: target })
        if (!result.ok || result.kind !== "set-aside") throw new Error("expected local dirt preservation")
        expect(git(checkout, "show", `${result.preserveRef}:tracked.md`)).toBe(targetBytes.trim())
        expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe(targetBytes)
        expect(worktreeDirtyPaths(checkout)).toEqual([])
      },
    )

    test("repair refuses an unverifiable landing match before preserving or clearing", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      writeFileSync(join(checkout, "local.md"), "# local work\n")
      git(checkout, "add", "local.md")
      git(checkout, "commit", "-qm", "local-only work")
      const localTip = git(checkout, "rev-parse", "HEAD")
      writeFileSync(join(checkout, "tracked.md"), "# conflicting dirt\n")
      landAtOrigin("tracked.md", "# remote edit\n")
      advancePastQuietPeriod()
      const native = await vi.importActual<typeof import("node:child_process")>("node:child_process")
      const mocked = vi.mocked(spawnSync)
      mocked.mockImplementation((command, args, options) => {
        const result = native.spawnSync(command, args, options)
        if (command === "git" && args?.includes("hash-object") && args.includes("--path=tracked.md")) {
          return { ...result, status: 128, stdout: "", stderr: "injected clean-filter failure" }
        }
        return result
      })
      try {
        const result = await projectCheckoutWithSetAside({ repoRoot: checkout })

        expect(result).toMatchObject({ ok: false, kind: "set-aside-refused" })
        if (result.ok) throw new Error("expected unverifiable-match refusal")
        expect(result.error).toContain("clean-filtering tracked.md")
        expect(result.error).toContain("injected clean-filter failure")
        expect(git(checkout, "for-each-ref", "refs/preserve/state-checkout/")).toBe("")
        expect(git(checkout, "rev-parse", "HEAD")).toBe(localTip)
        expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# conflicting dirt\n")
      } finally {
        mocked.mockImplementation(native.spawnSync)
      }
    })

    test("a writer's reserved path is untouched even after the quiet period", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      writeFileSync(join(checkout, "tracked.md"), "# writer's preauthored bytes\n")
      const localTip = git(checkout, "rev-parse", "HEAD")
      landAtOrigin("tracked.md", "# remote edit\n")
      advancePastQuietPeriod()

      const result = await projectCheckoutWithSetAside({ repoRoot: checkout, reservedPaths: ["tracked.md"] })

      expect(result).toMatchObject({ ok: false, kind: "set-aside-refused", localTip })
      if (result.ok) throw new Error("expected refusal")
      expect(result.error).toContain("reserved writer paths")
      expect(git(checkout, "rev-parse", "HEAD")).toBe(localTip)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# writer's preauthored bytes\n")
      expect(git(checkout, "for-each-ref", "refs/preserve/state-checkout")).toBe("")
    })

    test("a recent conflicting edit waits without a preserve ref or changed bytes", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      writeFileSync(join(checkout, "tracked.md"), "# direct edit in progress\n")
      const localTip = git(checkout, "rev-parse", "HEAD")
      landAtOrigin("tracked.md", "# remote edit\n")

      const result = await projectCheckoutWithSetAside({ repoRoot: checkout })

      expect(result).toMatchObject({ ok: false, kind: "set-aside-refused", localTip })
      if (result.ok) throw new Error("expected quiet-period refusal")
      expect(result.error).toContain("quiet period has not elapsed")
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# direct edit in progress\n")
      expect(git(checkout, "for-each-ref", "refs/preserve/state-checkout")).toBe("")
    })

    // Backdating mtime alone must not make a fresh edit eligible for capture; ctime records the metadata change.
    test("a fresh ctime keeps a backdated conflicting edit inside the quiet period", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      const edited = join(checkout, "tracked.md")
      writeFileSync(edited, "# direct edit in progress\n")
      const old = new Date(Date.now() - 180_000)
      utimesSync(edited, old, old)
      const localTip = git(checkout, "rev-parse", "HEAD")
      landAtOrigin("tracked.md", "# remote edit\n")

      const result = await projectCheckoutWithSetAside({ repoRoot: checkout })

      expect(result).toMatchObject({ ok: false, kind: "set-aside-refused", localTip })
      if (result.ok) throw new Error("expected quiet-period refusal")
      expect(result.error).toContain("quiet period has not elapsed")
      expect(readFileSync(edited, "utf8")).toBe("# direct edit in progress\n")
      expect(git(checkout, "for-each-ref", "refs/preserve/state-checkout")).toBe("")
    })

    test("a blocking removal is saved as an absent tree entry before origin bytes arrive", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      rmSync(join(checkout, "tracked.md"))
      const remoteTip = landAtOrigin("tracked.md", "# remote edit\n")
      advancePastQuietPeriod()

      const result = await projectCheckoutWithSetAside({ repoRoot: checkout })

      expect(result).toMatchObject({ ok: true, kind: "set-aside", to: remoteTip })
      if (!result.ok || result.kind !== "set-aside") throw new Error("expected set-aside outcome")
      expect(git(checkout, "ls-tree", result.preserveRef, "--", "tracked.md")).toBe("")
      expect(git(checkout, "rev-parse", "HEAD")).toBe(remoteTip)
      expect(worktreeDirtyPaths(checkout)).toEqual([])
    })

    // @failure A caller environment's GIT_AUTHOR_DATE / GIT_COMMITTER_DATE (a seat's, passed through by its starter)
    // stamps the unattributed-direct-edit commit with a time that is not when the edit was found (hh #41894).
    test("the unattributed direct edit commit carries its own names and dates, never the caller's", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      rmSync(join(checkout, "tracked.md"))
      landAtOrigin("tracked.md", "# remote edit\n")
      advancePastQuietPeriod()
      vi.stubEnv("GIT_AUTHOR_NAME", "@dev/parent")
      vi.stubEnv("GIT_AUTHOR_EMAIL", "parent@example.invalid")
      vi.stubEnv("GIT_AUTHOR_DATE", "2001-01-01T00:00:00Z")
      vi.stubEnv("GIT_COMMITTER_NAME", "@dev/parent")
      vi.stubEnv("GIT_COMMITTER_EMAIL", "parent@example.invalid")
      vi.stubEnv("GIT_COMMITTER_DATE", "2001-01-01T00:00:00Z")

      const result = await projectCheckoutWithSetAside({ repoRoot: checkout })

      expect(result).toMatchObject({ ok: true, kind: "set-aside" })
      if (!result.ok || result.kind !== "set-aside") throw new Error("expected set-aside outcome")
      const year = String(new Date(Date.now()).getUTCFullYear())
      expect(
        git(
          checkout,
          "log",
          "-1",
          "--format=%an <%ae> %ad|%cn <%ce> %cd",
          "--date=format-local:%Y",
          result.preserveRef,
        ),
      ).toBe(`unattributed direct edit <unattributed@invalid> ${year}|gitomic <gitomic@invalid> ${year}`)
    })

    test("a blocking executable-mode change keeps its mode in the preserved tree", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      chmodSync(join(checkout, "tracked.md"), 0o755)
      landAtOrigin("tracked.md", "# remote edit\n")
      advancePastQuietPeriod()

      const result = await projectCheckoutWithSetAside({ repoRoot: checkout })

      expect(result).toMatchObject({ ok: true, kind: "set-aside" })
      if (!result.ok || result.kind !== "set-aside") throw new Error("expected set-aside outcome")
      expect(git(checkout, "ls-tree", result.preserveRef, "--", "tracked.md")).toContain("100755 blob")
      expect(git(checkout, "ls-tree", "HEAD", "--", "tracked.md")).toContain("100644 blob")
    })

    test("an unknown origin policy key refuses without treating the working copy as authority", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      landAtOrigin(
        ".gitomic.conf",
        "[state-checkout]\n\tquiet-seconds = 120\n\tmax-file-bytes = 4194304\n\tmax-paths = 25\n\tmax-removals = 6\n\tunknown = value\n",
      )
      const result = await projectCheckoutWithSetAside({ repoRoot: checkout })
      expect(result).toMatchObject({ ok: false, kind: "set-aside-refused" })
      if (result.ok) throw new Error("expected policy refusal")
      expect(result.error).toContain("unknown [state-checkout] key")
    })

    test("a local declaration edit is set aside immediately even when origin is current", async () => {
      const { checkout } = remoteFixture(true)
      const tip = git(checkout, "rev-parse", "HEAD")
      writeFileSync(join(checkout, ".gitomic.conf"), "[state-checkout]\n\tquiet-seconds = 1\n")

      const result = await projectCheckoutWithSetAside({ repoRoot: checkout })

      expect(result).toMatchObject({ ok: true, kind: "set-aside", to: tip })
      if (!result.ok || result.kind !== "set-aside") throw new Error("expected set-aside outcome")
      expect(git(checkout, "show", `${result.preserveRef}:.gitomic.conf`)).toContain("quiet-seconds = 1")
      expect(worktreeDirtyPaths(checkout)).toEqual([])
      expect(git(checkout, "rev-parse", "HEAD")).toBe(tip)
    })

    test("a local declaration edit is preserved after an unrelated origin advance", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      writeFileSync(join(checkout, ".gitomic.conf"), "[state-checkout]\n\tquiet-seconds = 1\n")
      const remoteTip = landAtOrigin("tracked.md", "# remote advance\n")

      const result = await projectCheckoutWithSetAside({ repoRoot: checkout })

      expect(result).toMatchObject({ ok: true, kind: "set-aside", to: remoteTip })
      if (!result.ok || result.kind !== "set-aside") throw new Error("expected set-aside outcome")
      expect(git(checkout, "rev-parse", `${result.preserveRef}^`)).toBe(remoteTip)
      expect(worktreeDirtyPaths(checkout)).toEqual([])
    })

    test("a local commit and old conflicting dirt share one durable preservation ref", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      writeFileSync(join(checkout, "local.md"), "# local commit\n")
      git(checkout, "add", "local.md")
      git(checkout, "commit", "-qm", "suspected bypass")
      const localTip = git(checkout, "rev-parse", "HEAD")
      writeFileSync(join(checkout, "tracked.md"), "# direct local edit\n")
      const remoteTip = landAtOrigin("tracked.md", "# remote edit\n")
      advancePastQuietPeriod()

      const result = await projectCheckoutWithSetAside({ repoRoot: checkout })

      expect(result).toMatchObject({ ok: true, kind: "set-aside", to: remoteTip, localTip })
      if (!result.ok || result.kind !== "set-aside") throw new Error("expected set-aside outcome")
      expect(git(checkout, "show", `${result.preserveRef}:local.md`)).toBe("# local commit")
      expect(git(checkout, "show", `${result.preserveRef}:tracked.md`)).toBe("# direct local edit")
      expect(git(checkout, "rev-parse", "HEAD")).toBe(remoteTip)
      expect(worktreeDirtyPaths(checkout)).toEqual([])
    })

    // @failure A dirty path the local-only commits also changed is captured and restored, but the clear's new inode
    // leaves a stale index stat, so the two-way move back to the common base refuses a set-aside it should finish.
    // @level l1 @consumer gitomic project --checkout set-aside repair @testonly none
    test("#27393: a captured path the local commits also changed still set-asides and projects", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      writeFileSync(join(checkout, "tracked.md"), "# local commit edit\n")
      git(checkout, "add", "tracked.md")
      git(checkout, "commit", "-qm", "local commit edits tracked.md")
      const localTip = git(checkout, "rev-parse", "HEAD")
      writeFileSync(join(checkout, "tracked.md"), "# direct local edit\n")
      const remoteTip = landAtOrigin("tracked.md", "# remote edit\n")
      advancePastQuietPeriod()

      const result = await projectCheckoutWithSetAside({ repoRoot: checkout })

      expect(result).toMatchObject({ ok: true, kind: "set-aside", to: remoteTip, localTip })
      if (!result.ok || result.kind !== "set-aside") {
        throw new Error(`expected set-aside outcome: ${JSON.stringify(result)}`)
      }
      expect(git(checkout, "show", `${result.preserveRef}:tracked.md`)).toBe("# direct local edit")
      expect(git(checkout, "rev-parse", "HEAD")).toBe(remoteTip)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# remote edit\n")
      expect(worktreeDirtyPaths(checkout)).toEqual([])
    })

    // @failure A refusal after the captured paths were already cleared still claims nothing happened, hiding that
    // the working tree holds the committed baseline and the local edits live only in the preservation ref.
    // @level l1 @consumer gitomic project --checkout set-aside refusal wording @testonly none
    test("#27393: a refusal after the clear names the worktree change instead of claiming nothing happened", async () => {
      const { checkout, landAtOrigin } = remoteFixture(true)
      writeFileSync(join(checkout, "tracked.md"), "# local commit edit\n")
      git(checkout, "add", "tracked.md")
      git(checkout, "commit", "-qm", "local commit edits tracked.md")
      const localTip = git(checkout, "rev-parse", "HEAD")
      writeFileSync(join(checkout, "tracked.md"), "# direct local edit\n")
      landAtOrigin("tracked.md", "# remote edit\n")
      advancePastQuietPeriod()

      const result = await projectCheckoutWithSetAside({
        repoRoot: checkout,
        // A concurrent writer dirties the cleared path again between the clear and the two-way move.
        afterWorktreeClear: () => writeFileSync(join(checkout, "tracked.md"), "# concurrent edit\n"),
      })

      expect(result).toMatchObject({ ok: false, kind: "set-aside-refused", localTip })
      if (result.ok) throw new Error("expected a refusal")
      expect(result.error).toContain("The working tree was already changed: [tracked.md] now hold")
      expect(result.error).toContain("the captured edits are preserved in")
    })
  })

  describe("library routines", () => {
    test("worktreeDirtyPaths preserves staged and untracked dirt before the first commit", () => {
      const checkout = mkdtempSync(join(tmpdir(), "gitomic-unborn-dirt-"))
      roots.push(checkout)
      git(checkout, "init", "-q", "--initial-branch=main")
      writeFileSync(join(checkout, ".gitignore"), "ignored.md\n")
      writeFileSync(join(checkout, "staged.md"), "# staged\n")
      git(checkout, "add", "staged.md")
      writeFileSync(join(checkout, "staged.md"), "# changed after staging\n")
      writeFileSync(join(checkout, "untracked.md"), "# untracked\n")
      writeFileSync(join(checkout, "ignored.md"), "# ignored\n")
      expect(worktreeDirtyPaths(checkout)).toEqual([".gitignore", "staged.md", "untracked.md"])
      expect(git(checkout, "diff", "--cached", "--name-only")).toBe("staged.md")
      expect(() => git(checkout, "rev-parse", "--verify", "HEAD")).toThrow()
    })

    test("worktreeDirtyPaths reports tracked and untracked files, ignoring ignored ones", () => {
      const { checkout } = remoteFixture()
      expect(worktreeDirtyPaths(checkout)).toEqual([])

      writeFileSync(join(checkout, "tracked.md"), "# changed\n")
      writeFileSync(join(checkout, "new-untracked.md"), "# untracked\n")
      writeFileSync(join(checkout, ".gitignore"), "ignored.md\n")
      writeFileSync(join(checkout, "ignored.md"), "# should be ignored\n")

      expect(worktreeDirtyPaths(checkout)).toEqual([".gitignore", "new-untracked.md", "tracked.md"])
      // NUL framing preserves whitespace in the first untracked and tracked path.
      writeFileSync(join(checkout, " leading.md"), "# exact path\n")
      expect(worktreeDirtyPaths(checkout)).toEqual([" leading.md", ".gitignore", "new-untracked.md", "tracked.md"])
      git(checkout, "add", " leading.md")
      expect(worktreeDirtyPaths(checkout)).toEqual([" leading.md", ".gitignore", "new-untracked.md", "tracked.md"])
    })

    test("worktreeDirtyPaths reports both paths of a staged rename", () => {
      const { checkout } = remoteFixture()
      git(checkout, "config", "diff.renames", "true")
      git(checkout, "mv", "tracked.md", "renamed.md")

      expect(worktreeDirtyPaths(checkout)).toEqual(["renamed.md", "tracked.md"])
    })

    test("worktreeDirtyPaths retains staged edits when the working file matches HEAD", () => {
      const { checkout } = remoteFixture()
      const path = join(checkout, "tracked.md")
      const original = readFileSync(path)
      writeFileSync(path, "# staged edit\n")
      git(checkout, "add", "tracked.md")
      writeFileSync(path, original)

      expect(worktreeDirtyPaths(checkout)).toEqual(["tracked.md"])
    })

    test("raw checkout evidence enumerates a HEAD listing larger than one MiB", () => {
      const { checkout } = remoteFixture()
      const blob = git(checkout, "rev-parse", "HEAD:tracked.md")
      const names = Array.from({ length: 6000 }, (_, index) => `${String(index).padStart(5, "0")}-${"x".repeat(160)}`)
      const input = names.map((name) => `100644 blob ${blob}\t${name}\n`).join("")
      expect(Buffer.byteLength(input)).toBeGreaterThan(1024 * 1024)
      const tree = spawnSync("git", ["-C", checkout, "mktree"], { encoding: "utf8", input })
      expect(tree.status).toBe(0)
      const tip = git(
        checkout,
        "commit-tree",
        tree.stdout.trim(),
        "-p",
        git(checkout, "rev-parse", "HEAD"),
        "-m",
        "large tree",
      )
      git(checkout, "update-ref", "refs/heads/main", tip)
      const rows = worktreeByteDifferences(checkout)
      expect(rows.filter((row) => row.worktree === "absent").map((row) => row.path)).toEqual(names)
    })

    // Raw observations have a distinct contract from projection's index custody.
    test.each([
      "raw equal",
      "filtered equal",
      "edit",
      "staged add",
      "staged add absent",
      "staged delete",
      "untracked",
      "file to symlink",
      "file to directory",
      "ignored",
      "unborn",
      "mode true",
      "mode false",
      "deletion",
      "symlink",
      "gitlink directory",
      "gitlink absent",
      "gitlink file",
      "sha256",
    ])("raw checkout evidence: %s", (scenario) => {
      const checkout = mkdtempSync(join(tmpdir(), "gitomic-byte-evidence-"))
      roots.push(checkout)
      git(
        checkout,
        "init",
        "-q",
        "--initial-branch=main",
        `--object-format=${scenario === "sha256" ? "sha256" : "sha1"}`,
      )
      writeFileSync(join(checkout, ".gitattributes"), "*.md text eol=lf\n")
      writeFileSync(join(checkout, ".gitignore"), "ignored.txt\n")
      writeFileSync(join(checkout, "tracked.md"), "initial\n")
      git(checkout, "add", "-A")
      if (scenario === "unborn") {
        writeFileSync(join(checkout, "ignored.txt"), "ignored\n")
        const rows = worktreeByteDifferences(checkout)
        expect(rows.map((row) => row.path)).toEqual([".gitattributes", ".gitignore", "tracked.md"])
        expect(rows.every((row) => row.head === "absent" && typeof row.worktree === "object")).toBe(true)
        return
      }
      git(checkout, "commit", "-qm", "seed")
      if (scenario === "raw equal" || scenario === "sha256") {
        writeFileSync(join(checkout, "tracked.md"), "initial\r\n")
        const oid = git(checkout, "hash-object", "-w", "--no-filters", "tracked.md")
        git(checkout, "update-index", "--cacheinfo", `100644,${oid},tracked.md`)
        const tip = git(
          checkout,
          "commit-tree",
          git(checkout, "write-tree"),
          "-p",
          git(checkout, "rev-parse", "HEAD"),
          "-m",
          "raw",
        )
        git(checkout, "update-ref", "refs/heads/main", tip)
      } else if (scenario === "filtered equal") {
        writeFileSync(join(checkout, "tracked.md"), "initial\r\n")
        expect(worktreeDirtyPaths(checkout)).toEqual([])
      } else if (scenario === "edit") writeFileSync(join(checkout, "tracked.md"), "changed\n")
      else if (scenario.startsWith("staged add")) {
        writeFileSync(join(checkout, "new.md"), "new source\n")
        git(checkout, "add", "new.md")
        expect(worktreeDirtyPaths(checkout)).toEqual(["new.md"])
        if (scenario === "staged add absent") rmSync(join(checkout, "new.md"))
      } else if (scenario === "staged delete") {
        git(checkout, "rm", "--cached", "tracked.md")
        expect(worktreeDirtyPaths(checkout)).toEqual(["tracked.md"])
      } else if (scenario === "untracked") writeFileSync(join(checkout, "new.md"), "new source\n")
      else if (scenario.startsWith("file to")) {
        rmSync(join(checkout, "tracked.md"))
        if (scenario === "file to symlink") symlinkSync("target", join(checkout, "tracked.md"))
        else mkdirSync(join(checkout, "tracked.md"))
      } else if (scenario === "ignored") writeFileSync(join(checkout, "ignored.txt"), "ignored\n")
      else if (scenario.startsWith("mode")) {
        git(checkout, "config", "core.fileMode", scenario.endsWith("false") ? "false" : "true")
        chmodSync(join(checkout, "tracked.md"), 0o755)
      } else if (scenario === "deletion") rmSync(join(checkout, "tracked.md"))
      else if (scenario === "symlink") {
        symlinkSync("first", join(checkout, "link"))
        git(checkout, "add", "link")
        git(checkout, "commit", "-qm", "symlink")
        rmSync(join(checkout, "link"))
        symlinkSync("second", join(checkout, "link"))
      } else if (scenario.startsWith("gitlink")) {
        git(checkout, "update-index", "--add", "--cacheinfo", `160000,${git(checkout, "rev-parse", "HEAD")},module`)
        const tip = git(
          checkout,
          "commit-tree",
          git(checkout, "write-tree"),
          "-p",
          git(checkout, "rev-parse", "HEAD"),
          "-m",
          "gitlink",
        )
        git(checkout, "update-ref", "refs/heads/main", tip)
        if (scenario.endsWith("directory")) mkdirSync(join(checkout, "module"))
        if (scenario.endsWith("file")) writeFileSync(join(checkout, "module"), "wrong type")
      }
      const rows = worktreeByteDifferences(checkout)
      const clean = [
        "raw equal",
        "ignored",
        "mode false",
        "gitlink directory",
        "sha256",
        "staged add absent",
        "staged delete",
      ].includes(scenario)
      expect(rows.map((row) => row.path)).toEqual(
        clean
          ? []
          : [
              scenario === "staged add" || scenario === "untracked"
                ? "new.md"
                : scenario === "symlink"
                  ? "link"
                  : scenario.startsWith("gitlink")
                    ? "module"
                    : "tracked.md",
            ],
      )
      if (scenario === "deletion") expect(rows[0]?.worktree).toBe("absent")
      if (scenario === "staged add") expect(rows[0]?.head).toBe("absent")
      if (scenario === "file to directory") expect(rows[0]?.worktree).toBe("type-mismatch")
      if (scenario === "file to symlink") expect(rows[0]?.worktree).toMatchObject({ mode: "120000" })
      if (scenario.startsWith("gitlink") && !clean) expect(rows[0]?.worktree).toBe("type-mismatch")
      if (scenario === "filtered equal" || scenario === "edit") {
        expect(rows[0]?.head).toMatchObject({ oid: git(checkout, "rev-parse", "HEAD:tracked.md"), mode: "100644" })
        expect(rows[0]?.worktree).toMatchObject({
          oid: git(checkout, "hash-object", "--no-filters", "tracked.md"),
          mode: "100644",
        })
      }
    })

    test("synchronizeCheckoutToCommit reports bare for a bare repository", () => {
      const { bare } = remoteFixture()
      const outcome = synchronizeCheckoutToCommit({
        repoRoot: bare,
        from: "0".repeat(40),
        to: "1".repeat(40),
        ref: "refs/heads/main",
        expectedDirtyPaths: [],
      })
      expect(outcome).toEqual({ ok: true, kind: "bare" })
    })

    test("sync projection uses an exact caller environment and changes nothing it was not given", () => {
      const { checkout, landAtOrigin } = remoteFixture()
      const to = landAtOrigin("tracked.md", "# environment projection\n")
      git(checkout, "fetch", "-q", "origin", "main")
      git(checkout, "update-ref", "refs/heads/main", to)
      git(checkout, "read-tree", "--reset", "-u", to)
      writeFileSync(join(checkout, "unrelated.md"), "keep me\n")
      vi.stubEnv("GITOMIC_SYNTHETIC_SECRET", "synthetic-private-value")
      const spawned = vi.mocked(spawnSync)
      spawned.mockClear()
      worktreeDirtyPaths(checkout)
      expect(spawned.mock.calls.length).toBeGreaterThan(0)
      for (const call of spawned.mock.calls) expect(call[2]?.env).toEqual({ ...process.env, LC_ALL: "C" })
      spawned.mockClear()
      const baseEnv = {
        ...process.env,
        GITOMIC_SYNTHETIC_SECRET: undefined,
        GITOMIC_MARKER: "explicit",
        GIT_INDEX_FILE: join(checkout, ".git", "index"),
      }
      const outcome = synchronizeCheckoutToCommit({
        repoRoot: checkout,
        from: to,
        to,
        ref: "refs/heads/main",
        expectedDirtyPaths: ["unrelated.md"],
        baseEnv,
      })
      expect(outcome).toMatchObject({ ok: true, kind: "already-current", dirtyPaths: ["unrelated.md"] })
      expect(readFileSync(join(checkout, "unrelated.md"), "utf8")).toBe("keep me\n")
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# environment projection\n")
      const calls = spawned.mock.calls
      expect(calls.length).toBeGreaterThan(0)
      for (const call of calls) {
        expect(call[2]?.env?.GITOMIC_SYNTHETIC_SECRET).toBeUndefined()
        expect(call[2]?.env?.GITOMIC_MARKER).toBe("explicit")
      }
      spawned.mockClear()
      checkoutLockPath(checkout)
      expect(spawned.mock.calls).toHaveLength(1)
      expect(spawned.mock.calls[0]![2]).not.toHaveProperty("env")
      spawned.mockClear()
      const held = holdCheckoutLock(checkout, { timeoutMs: 0, env: baseEnv })
      expect(held.ok).toBe(true)
      if (!held.ok) throw new Error("native synthetic lock was busy")
      held.lock.release()
      expect(spawned.mock.calls).toHaveLength(1)
      expect(spawned.mock.calls[0]![2]?.env?.GITOMIC_MARKER).toBe("explicit")
      expect(spawned.mock.calls[0]![2]?.env?.GITOMIC_SYNTHETIC_SECRET).toBeUndefined()
    })

    /** A checkout one commit behind its branch (a.md changed), with an untracked note.md the person keeps. */
    function behindByOne(): { repo: string; from: string; to: string } {
      const root = mkdtempSync(join(tmpdir(), "gitomic-defer-dirt-"))
      roots.push(root)
      git(root, "init", "-q", "--initial-branch=main", "r")
      const repo = join(root, "r")
      writeFileSync(join(repo, "a.md"), "one\n")
      git(repo, "add", "-A")
      git(repo, "commit", "-qm", "one")
      const from = git(repo, "rev-parse", "HEAD")
      writeFileSync(join(repo, "a.md"), "two\n")
      git(repo, "commit", "-qam", "two")
      const to = git(repo, "rev-parse", "HEAD")
      git(repo, "read-tree", "-m", "-u", to, from)
      writeFileSync(join(repo, "note.md"), "mine\n")
      return { repo, from, to }
    }
    const dirtReads = () =>
      vi.mocked(spawnSync).mock.calls.filter((c) => {
        const args = c[1] as string[]
        return args.includes("diff-index") && args.includes("--cached") && args.includes("--name-only")
      }).length

    test("#43368: deferDirtCheck leaves out the post-merge dirt read; verifyCheckoutDirt later answers what the inline check answers", () => {
      const inline = behindByOne()
      vi.mocked(spawnSync).mockClear()
      const now = synchronizeCheckoutToCommit({
        repoRoot: inline.repo,
        from: inline.from,
        to: inline.to,
        ref: "refs/heads/main",
        expectedDirtyPaths: ["note.md"],
      })
      const inlineReads = dirtReads()
      expect(now).toMatchObject({ ok: true, kind: "synchronized", dirtyPaths: ["note.md"] })
      expect(now).not.toHaveProperty("deferredDirtCheck")

      const deferred = behindByOne()
      vi.mocked(spawnSync).mockClear()
      const later = synchronizeCheckoutToCommit({
        repoRoot: deferred.repo,
        from: deferred.from,
        to: deferred.to,
        ref: "refs/heads/main",
        expectedDirtyPaths: ["note.md"],
        deferDirtCheck: true,
      })
      expect(dirtReads()).toBe(inlineReads - 1)
      expect(later).toMatchObject({ ok: true, kind: "synchronized", dirtyPaths: ["note.md"] })
      // The bytes are already the landing's: only the proof waits.
      expect(readFileSync(join(deferred.repo, "a.md"), "utf8")).toBe("two\n")
      if (!later.ok || later.kind !== "synchronized" || later.deferredDirtCheck === undefined) {
        throw new Error("no deferred check returned")
      }
      vi.mocked(spawnSync).mockClear()
      expect(verifyCheckoutDirt(later.deferredDirtCheck)).toEqual({
        ok: true,
        kind: "synchronized",
        dirtyPaths: ["note.md"],
      })
      expect(dirtReads()).toBe(1)
    })

    test("#43368: a deferred check whose dirt moved meanwhile refuses dirt-changed, naming both pathsets, as the inline check does", () => {
      const { repo, from, to } = behindByOne()
      const later = synchronizeCheckoutToCommit({
        repoRoot: repo,
        from,
        to,
        ref: "refs/heads/main",
        expectedDirtyPaths: ["note.md"],
        deferDirtCheck: true,
      })
      if (!later.ok || later.kind !== "synchronized" || later.deferredDirtCheck === undefined) {
        throw new Error("no deferred check returned")
      }
      // The person saves another file between the answer and the check.
      writeFileSync(join(repo, "a.md"), "theirs\n")
      const checked = verifyCheckoutDirt(later.deferredDirtCheck)
      expect(checked).toMatchObject({
        ok: false,
        kind: "dirt-changed",
        expectedDirtyPaths: ["note.md"],
        observedDirtyPaths: ["a.md", "note.md"],
      })
      if (checked.ok) throw new Error("unreachable")
      expect(checked.error).toContain(`refs/heads/main in the checkout ${repo} advanced ${from} -> ${to}`)
    })

    test("synchronizeCheckoutToCommit refuses when on wrong branch", () => {
      const { checkout } = remoteFixture()
      git(checkout, "checkout", "-qb", "feature")
      const outcome = synchronizeCheckoutToCommit({
        repoRoot: checkout,
        from: git(checkout, "rev-parse", "HEAD"),
        to: "1".repeat(40),
        ref: "refs/heads/main",
        expectedDirtyPaths: [],
      })
      expect(outcome.ok).toBe(false)
      expect(outcome.kind).toBe("wrong-branch")
    })

    test("direct synchronization accepts checkout bytes already equal to an object-side landing", () => {
      const { checkout, landAtOrigin } = remoteFixture()
      const from = git(checkout, "rev-parse", "HEAD")
      const content = "# object-side landing\n"
      writeFileSync(join(checkout, "tracked.md"), content)
      const to = landAtOrigin("tracked.md", content)
      git(checkout, "fetch", "-q", "origin", "main")
      git(checkout, "update-ref", "refs/heads/main", to, from)

      const outcome = synchronizeCheckoutToCommit({
        repoRoot: checkout,
        from,
        to,
        ref: "refs/heads/main",
        expectedDirtyPaths: ["tracked.md"],
      })

      expect(outcome).toEqual({ ok: true, kind: "synchronized", dirtyPaths: [] })
      expect(git(checkout, "diff", "--cached", "--name-only")).toBe("")
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe(content)
    })
  })

  describe("Witness 1: behind by one commit -> project fast-forwards clean tree", () => {
    test("gitomic project fast-forwards checkout to origin tip with no reverse-delta dirt", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      const tipBefore = git(checkout, "rev-parse", "HEAD")
      const landed = landAtOrigin("tracked.md", "# updated at remote\n")
      expect(landed).not.toBe(tipBefore)

      const result = await runCli(["project", checkout, "--remote", "origin", "--ref", "refs/heads/main"])
      expect(result.code).toBe(0)
      expect(result.stdout).toContain("kind=synchronized")
      expect(result.stdout).toContain(`local=${tipBefore}`)
      expect(result.stdout).toContain(`to=${landed}`)
      expect(result.stderr).toBe("")

      expect(git(checkout, "rev-parse", "HEAD")).toBe(landed)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# updated at remote\n")
      // Clean tree: no reverse-delta dirt
      expect(worktreeDirtyPaths(checkout)).toEqual([])
    })

    test("both projections fetch through a private ref: FETCH_HEAD is untouched and no scratch ref is left", async () => {
      // FETCH_HEAD is shared with whatever else fetches in the checkout: a projection that wrote it clobbered another
      // fetcher's, and one that read it back could read theirs.
      const { checkout, landAtOrigin } = remoteFixture()
      const fetchHead = join(git(checkout, "rev-parse", "--absolute-git-dir"), "FETCH_HEAD")
      const sentinel = "0000000000000000000000000000000000000000\t\tbranch 'elsewhere' of another-remote\n"
      writeFileSync(fetchHead, sentinel)

      const first = landAtOrigin("tracked.md", "# landed, then projected by its receipt\n")
      const byReceipt = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to: first,
        ref: "refs/heads/main",
        remote: "origin",
        expectedDirtyPaths: [],
      })
      expect(byReceipt).toMatchObject({ ok: true, kind: "synchronized" })
      const second = landAtOrigin("tracked.md", "# landed, then projected to the remote tip\n")
      const toTip = await runCli(["project", checkout, "--remote", "origin", "--ref", "refs/heads/main"])
      expect(toTip.code, toTip.stderr).toBe(0)
      expect(toTip.stdout).toContain(`to=${second}`)

      expect(git(checkout, "rev-parse", "HEAD")).toBe(second)
      expect(readFileSync(fetchHead, "utf8")).toBe(sentinel)
      expect(git(checkout, "for-each-ref", "refs/gitomic")).toBe("")
    })
  })

  describe("Witness 2: local-only commit -> exit 4, stranded-local-commits, nothing changed", () => {
    test("a local-only commit causes exit 4 with stranded-local-commits and leaves tree untouched", async () => {
      const { checkout } = remoteFixture()
      writeFileSync(join(checkout, "local.md"), "# local only\n")
      git(checkout, "add", "local.md")
      git(checkout, "commit", "-qm", "local commit")
      const localTip = git(checkout, "rev-parse", "HEAD")
      const indexHashBefore = git(checkout, "write-tree")
      const treeHashBefore = git(checkout, "rev-parse", `${localTip}^{tree}`)

      const result = await runCli(["project", checkout])
      expect(result.code).toBe(4)
      expect(result.stderr).toContain("stranded-local-commits")
      expect(result.stderr).toContain(`kind=stranded-local-commits local=${localTip}`)
      expect(result.stderr).toContain(`localOnly=["${localTip}"]`)

      // HEAD, index, and tree hashes identical
      expect(git(checkout, "rev-parse", "HEAD")).toBe(localTip)
      expect(git(checkout, "write-tree")).toBe(indexHashBefore)
      expect(git(checkout, "rev-parse", "HEAD^{tree}")).toBe(treeHashBefore)
    })

    test("diverged local commit reports exit 4 with landed-but-unsynchronized", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      writeFileSync(join(checkout, "local.md"), "# local only\n")
      git(checkout, "add", "local.md")
      git(checkout, "commit", "-qm", "local commit")
      const localTip = git(checkout, "rev-parse", "HEAD")

      landAtOrigin("tracked.md", "# remote advance\n")

      const result = await runCli(["project", checkout])
      expect(result.code).toBe(4)
      expect(result.stderr).toContain("landed-but-unsynchronized")
      expect(result.stderr).toContain(`kind=landed-but-unsynchronized local=${localTip}`)
    })
  })

  test("project refuses a local deletion that origin replaced without losing the removal", async () => {
    const { checkout, landAtOrigin } = remoteFixture()
    const localTip = git(checkout, "rev-parse", "HEAD")
    rmSync(join(checkout, "tracked.md"))
    expect(worktreeDirtyPaths(checkout)).toEqual(["tracked.md"])
    landAtOrigin("tracked.md", "# remote edit\n")
    expect(worktreeDirtyPaths(checkout)).toEqual(["tracked.md"])

    const result = await runCli(["project", checkout])

    expect(result.code).toBe(4)
    expect(result.stderr).toContain("tracked.md")
    expect(git(checkout, "rev-parse", "HEAD")).toBe(localTip)
    expect(worktreeDirtyPaths(checkout)).toEqual(["tracked.md"])
  })

  describe("Witness 3: pre-existing dirt on untouched path survives exactly", () => {
    test("unrelated dirty file is preserved after projection", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      writeFileSync(join(checkout, "bystander.md"), "# local uncommitted edit\n")
      writeFileSync(join(checkout, "untracked.md"), "# local untracked file\n")
      const landed = landAtOrigin("tracked.md", "# new remote content\n")

      const result = await runCli(["project", checkout])
      expect(result.code).toBe(0)
      expect(result.stdout).toContain("kind=synchronized")

      expect(git(checkout, "rev-parse", "HEAD")).toBe(landed)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# new remote content\n")
      expect(readFileSync(join(checkout, "bystander.md"), "utf8")).toBe("# local uncommitted edit\n")
      expect(readFileSync(join(checkout, "untracked.md"), "utf8")).toBe("# local untracked file\n")
      expect(worktreeDirtyPaths(checkout)).toEqual(["bystander.md", "untracked.md"])
    })
  })

  test("project reconciles a dirty checkout file whose bytes already equal the remote landing", async () => {
    const { checkout, landAtOrigin } = remoteFixture()
    const content = "# assignment already written locally\n"
    writeFileSync(join(checkout, "tracked.md"), content)
    const landed = landAtOrigin("tracked.md", content)

    const result = await runCli(["project", checkout])

    expect(result.code).toBe(0)
    expect(git(checkout, "rev-parse", "HEAD")).toBe(landed)
    expect(git(checkout, "diff", "--name-only")).toBe("")
    expect(git(checkout, "diff", "--cached", "--name-only")).toBe("")
    expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe(content)
  })

  test("project from a repository subdirectory reconciles matching landed bytes", async () => {
    const { checkout, landAtOrigin } = remoteFixture()
    const subdirectory = join(checkout, "pm")
    mkdirSync(subdirectory)
    const path = join(subdirectory, "lane.md")
    writeFileSync(path, "# old lane\n")
    git(checkout, "add", "pm/lane.md")
    git(checkout, "commit", "-qm", "add lane")
    git(checkout, "push", "-q", "origin", "main")
    const content = "# assigned lane\n"
    writeFileSync(path, content)
    const landed = landAtOrigin("pm/lane.md", content)

    const result = await runCli(["project", subdirectory])

    expect(result.code, result.stderr).toBe(0)
    expect(git(checkout, "rev-parse", "HEAD")).toBe(landed)
    expect(worktreeDirtyPaths(checkout)).toEqual([])
    expect(readFileSync(path, "utf8")).toBe(content)
  })

  /**
   * 25393: a commit hook advanced the ref, then its checkout update was refused (another git held index.lock), so
   * the index and tree stayed at the parent: `git status` shows the commit's whole inverse delta. Once the commit
   * was pushed, `project` said already-current over that stale index, because it judged only the ref.
   */
  describe("Witness 6: an index left at the pre-advance tree refuses and is preserved, never reported current", () => {
    function commitThenLeaveIndexAtParent(checkout: string): { parent: string; head: string } {
      const parent = git(checkout, "rev-parse", "HEAD")
      writeFileSync(join(checkout, "tracked.md"), "# committed by the hook\n")
      writeFileSync(join(checkout, "added.md"), "# added by the hook\n")
      git(checkout, "add", "tracked.md", "added.md")
      git(checkout, "commit", "-qm", "hook commit")
      const head = git(checkout, "rev-parse", "HEAD")
      // The refused worktree update: the ref moved, the index and tree did not.
      git(checkout, "read-tree", "-m", "-u", head, parent)
      expect(worktreeDirtyPaths(checkout)).toEqual(["added.md", "tracked.md"])
      return { parent, head }
    }

    // @failure Recovery calls an ancestor index a genuine stage and falsely reports a stale checkout current.
    // @level l1 @consumer on-demand recovery baseline provenance @testonly none
    test.each(["stale-raw", "current-raw"] as const)(
      "recovery keeps historical index provenance with %s bytes",
      async (shape) => {
        const { checkout } = remoteFixture()
        const { parent, head } = commitThenLeaveIndexAtParent(checkout)
        git(checkout, "push", "-q", "origin", "main")
        git(checkout, "fetch", "-q", "origin", "main")
        if (shape === "current-raw") {
          writeFileSync(join(checkout, "tracked.md"), "# committed by the hook\n")
          writeFileSync(join(checkout, "added.md"), "# added by the hook\n")
        }
        const indexPath = join(git(checkout, "rev-parse", "--absolute-git-dir"), "index")
        const index = readFileSync(indexPath)
        const tracked = readFileSync(join(checkout, "tracked.md"))
        const refs = git(checkout, "for-each-ref", "--format=%(refname) %(objectname)")

        const result = await projectCheckout({ repoRoot: checkout, recovery: true })

        // An index left at the pre-advance tree is refused whatever bytes the worktree has.
        expect(result, JSON.stringify(result)).toMatchObject({ ok: false, kind: "dirt-unverifiable" })
        if (result.ok) throw new Error("an ancestor index is not a proven clean start")
        expect(result.error).toMatch(/added\.md|tracked\.md/)
        expect(result.error).toContain("Resolve the intended index state by hand")
        expect(readFileSync(indexPath)).toEqual(index)
        expect(readFileSync(join(checkout, "tracked.md"))).toEqual(tracked)
        expect(parent).not.toBe(head)
        expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
        expect(git(checkout, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(refs)
      },
    )

    // @failure An older published receipt is used as raw HEAD, refusing a current checkout with unrelated staging.
    // @level l1 @consumer remote-first on-demand recovery @testonly none
    test("recovery checks current published HEAD when a receipt is superseded", async () => {
      const { checkout, bare } = remoteFixture()
      const receipt = git(checkout, "rev-parse", "HEAD")
      writeFileSync(join(checkout, "tracked.md"), "# newer published content\n")
      git(checkout, "add", "tracked.md")
      git(checkout, "commit", "-qm", "newer published tip")
      git(checkout, "push", "-q", "origin", "main")
      git(checkout, "fetch", "-q", "origin", "main")
      const head = git(checkout, "rev-parse", "HEAD")
      writeFileSync(join(checkout, "bystander.md"), "# genuine unrelated stage\n")
      git(checkout, "add", "bystander.md")
      const indexPath = join(git(checkout, "rev-parse", "--absolute-git-dir"), "index")
      const index = readFileSync(indexPath)

      const result = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        remote: bare,
        ref: "refs/heads/main",
        to: receipt,
        recovery: true,
        expectedDirtyPaths: worktreeDirtyPaths(checkout),
      })

      // Recovery runs the same admission, so the superseded receipt cannot make this checkout current.
      expect(result, JSON.stringify(result)).toMatchObject({ ok: false, kind: "dirt-unverifiable" })
      if (result.ok) throw new Error("a superseded receipt is not a clean start")
      expect(result.error).toContain("bystander.md")
      expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
      expect(readFileSync(indexPath)).toEqual(index)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# newer published content\n")
      expect(readFileSync(join(checkout, "bystander.md"), "utf8")).toBe("# genuine unrelated stage\n")
    })

    // @failure #40281 (@cto ffb15c19, live 2026-12-03T04:24:58Z): a writer projected its own admitted commit's bytes for
    // one path before moving HEAD (the km tracker's local acknowledgement), and on-demand recovery to that very commit
    // refused the checkout as dirt-unverifiable: "recovery path pm/@km/inbox/40069-tracker.md has raw bytes or mode
    // different from recorded HEAD". The caller may name its ONE in-flight commit; bytes equal to that commit's blob are
    // its own write, while a hand edit or another commit's bytes still refuse.
    // @level l1 @consumer km recover-checkout (landing-projection-child recovery) @testonly none
    describe("#40281: recovery names the writer's own in-flight commit", () => {
      function inFlightCheckout(): { checkout: string; head: string; inFlight: string; other: string } {
        const { checkout } = remoteFixture()
        const head = git(checkout, "rev-parse", "HEAD")
        writeFileSync(join(checkout, "tracked.md"), "# another commit's bytes\n")
        git(checkout, "commit", "-qam", "another commit")
        const other = git(checkout, "rev-parse", "HEAD")
        git(checkout, "update-ref", "refs/heads/main", head)
        git(checkout, "read-tree", head)
        writeFileSync(join(checkout, "tracked.md"), "# the in-flight write\n")
        git(checkout, "add", "tracked.md")
        git(checkout, "commit", "-qm", "in-flight write")
        const inFlight = git(checkout, "rev-parse", "HEAD")
        git(checkout, "push", "-q", "origin", "main")
        git(checkout, "fetch", "-q", "origin", "main")
        // The writer's state: the ref, index and every other path still at HEAD; only its own path is already written.
        git(checkout, "update-ref", "refs/heads/main", head)
        git(checkout, "read-tree", head)
        expect(worktreeDirtyPaths(checkout)).toEqual(["tracked.md"])
        return { checkout, head, inFlight, other }
      }

      test("bytes equal to the named in-flight commit's blob recover to it", async () => {
        const { checkout, inFlight } = inFlightCheckout()
        const result = await projectCheckout({ repoRoot: checkout, recovery: true, inFlight })
        expect(result, JSON.stringify(result)).toMatchObject({ ok: true })
        expect(git(checkout, "rev-parse", "HEAD")).toBe(inFlight)
        expect(worktreeDirtyPaths(checkout)).toEqual([])
        expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# the in-flight write\n")
      })

      // hh #42693 (@cto eecd120f): the live shape. Recovery staged the writer's own path, merged, then the ref advance
      // failed (a held ref lock): the landing must not stay staged, and the writer's bytes must stay on disk, unstaged.
      test("a ref advance refused after recovery staged the in-flight path leaves it unstaged, bytes on disk", async () => {
        const { checkout, head, inFlight } = inFlightCheckout()
        const lock = join(checkout, ".git", "refs", "heads", "main.lock")
        const result = await projectCheckout({
          repoRoot: checkout,
          recovery: true,
          inFlight,
          beforeRefAdvance: () => writeFileSync(lock, ""),
        })
        rmSync(lock, { force: true })
        expect(result, JSON.stringify(result)).toMatchObject({ ok: false, kind: "ref-advance-refused" })
        expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
        expect(git(checkout, "diff", "--cached", "--name-only", "HEAD")).toBe("")
        expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# the in-flight write\n")
        expect(worktreeDirtyPaths(checkout)).toEqual(["tracked.md"])

        // The checkout is back in the writer's state, so the same recovery now lands.
        const again = await projectCheckout({ repoRoot: checkout, recovery: true, inFlight })
        expect(again, JSON.stringify(again)).toMatchObject({ ok: true })
        expect(git(checkout, "rev-parse", "HEAD")).toBe(inFlight)
        expect(worktreeDirtyPaths(checkout)).toEqual([])
      })

      // hh #42693 (@cto eecd120f): a recovery that staged the writer's own path and then refused on another path's raw
      // bytes (Git calls it clean through a text filter, its bytes differ) must not leave the writer's path staged.
      test("a raw-byte refusal after the in-flight path was staged leaves nothing staged", async () => {
        const { checkout } = remoteFixture()
        writeFileSync(join(checkout, ".gitattributes"), "*.txt text=auto\n")
        writeFileSync(join(checkout, "other.txt"), "line\n")
        git(checkout, "add", ".gitattributes", "other.txt")
        git(checkout, "commit", "-qm", "a text path")
        git(checkout, "push", "-q", "origin", "main")
        const head = git(checkout, "rev-parse", "HEAD")
        writeFileSync(join(checkout, "tracked.md"), "# the in-flight write\n")
        writeFileSync(join(checkout, "other.txt"), "line two\n")
        git(checkout, "add", "tracked.md", "other.txt")
        git(checkout, "commit", "-qm", "in-flight write")
        const inFlight = git(checkout, "rev-parse", "HEAD")
        git(checkout, "push", "-q", "origin", "main")
        git(checkout, "fetch", "-q", "origin", "main")
        git(checkout, "update-ref", "refs/heads/main", head)
        git(checkout, "read-tree", "-u", "--reset", head)
        writeFileSync(join(checkout, "tracked.md"), "# the in-flight write\n")
        // Same text as HEAD, CRLF on disk: clean to `git status`, different raw bytes.
        writeFileSync(join(checkout, "other.txt"), "line\r\n")
        git(checkout, "status", "--porcelain")
        expect(worktreeDirtyPaths(checkout)).toEqual(["tracked.md"])

        const result = await projectCheckout({ repoRoot: checkout, recovery: true, inFlight })
        expect(result, JSON.stringify(result)).toMatchObject({ ok: false, kind: "dirt-unverifiable" })
        expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
        expect(git(checkout, "diff", "--cached", "--name-only", "HEAD")).toBe("")
        expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# the in-flight write\n")
      })

      test("without the named commit the same bytes still refuse, as before", async () => {
        const { checkout, head } = inFlightCheckout()
        const result = await projectCheckout({ repoRoot: checkout, recovery: true })
        expect(result, JSON.stringify(result)).toMatchObject({ ok: false, kind: "dirt-unverifiable" })
        expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
      })

      test("a hand edit of the same path still refuses and is kept", async () => {
        const { checkout, head, inFlight } = inFlightCheckout()
        writeFileSync(join(checkout, "tracked.md"), "# a hand edit\n")
        const result = await projectCheckout({ repoRoot: checkout, recovery: true, inFlight })
        expect(result, JSON.stringify(result)).toMatchObject({ ok: false })
        if (result.ok) throw new Error("only the in-flight commit's own bytes may be adopted")
        expect(["dirt-unverifiable", "worktree-update-refused"]).toContain(result.kind)
        expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
        expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# a hand edit\n")
        expect(git(checkout, "diff", "--cached", "--name-only", "HEAD")).toBe("")
      })

      test("bytes of another commit still refuse", async () => {
        const { checkout, head, inFlight } = inFlightCheckout()
        writeFileSync(join(checkout, "tracked.md"), "# another commit's bytes\n")
        const result = await projectCheckout({ repoRoot: checkout, recovery: true, inFlight })
        expect(result, JSON.stringify(result)).toMatchObject({ ok: false })
        if (result.ok) throw new Error("only the in-flight commit's own bytes may be adopted")
        expect(["dirt-unverifiable", "worktree-update-refused"]).toContain(result.kind)
        expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
      })
    })

    test("after the commit is pushed, project refuses the stale index and names its paths", async () => {
      const { checkout } = remoteFixture()
      const { parent, head } = commitThenLeaveIndexAtParent(checkout)
      git(checkout, "push", "-q", "origin", "main")
      const indexBefore = readFileSync(join(checkout, ".git", "index"))

      const result = await runCli(["project", checkout])
      expect(result.code, result.stderr).toBe(4)
      expect(result.stderr).toContain("kind=dirt-unverifiable")
      expect(result.stderr).toContain("added.md")
      expect(result.stderr).toContain("tracked.md")
      expect(result.stderr).toContain("Resolve the intended index state by hand")
      expect(result.stdout).not.toContain("already-current")
      expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
      expect(readFileSync(join(checkout, ".git", "index"))).toEqual(indexBefore)
      expect(worktreeDirtyPaths(checkout)).toEqual(["added.md", "tracked.md"])
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# original\n")
      expect(existsSync(join(checkout, "added.md"))).toBe(false)
      expect(head, "the hook's commit is intact").not.toBe(parent)
    })

    test("a checkout file already equal to the pushed tip does not make a stale index current", async () => {
      const { checkout } = remoteFixture()
      const { parent, head } = commitThenLeaveIndexAtParent(checkout)
      git(checkout, "push", "-q", "origin", "main")
      writeFileSync(join(checkout, "tracked.md"), "# committed by the hook\n")
      const indexBefore = readFileSync(join(checkout, ".git", "index"))

      const result = await runCli(["project", checkout])

      expect(result.code, result.stderr).toBe(4)
      expect(result.stderr).toContain("kind=dirt-unverifiable")
      expect(result.stdout).not.toContain("already-current")
      expect(readFileSync(join(checkout, ".git", "index"))).toEqual(indexBefore)
      expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# committed by the hook\n")
      expect(parent).not.toBe(head)
    })

    test("when origin has moved on, project refuses the stale index instead of fast-forwarding", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      const { head } = commitThenLeaveIndexAtParent(checkout)
      git(checkout, "push", "-q", "origin", "main")
      const landed = landAtOrigin("bystander.md", "# landed after the hook\n")

      const result = await runCli(["project", checkout])
      expect(result.code, result.stderr).toBe(4)
      expect(result.stderr).toContain("kind=dirt-unverifiable")
      expect(result.stderr).toContain(`the local tip is ${head}`)
      expect(result.stderr).toContain(`the requested target is ${landed}`)
      expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
      expect(readFileSync(join(checkout, "bystander.md"), "utf8"), "the landing never reached the worktree").toBe(
        "# bystander\n",
      )
    })

    test("unrelated dirt survives the refusal exactly", async () => {
      const { checkout } = remoteFixture()
      commitThenLeaveIndexAtParent(checkout)
      git(checkout, "push", "-q", "origin", "main")
      writeFileSync(join(checkout, "bystander.md"), "# local uncommitted edit\n")
      writeFileSync(join(checkout, "untracked.md"), "# local untracked file\n")

      const result = await runCli(["project", checkout])
      expect(result.code, result.stderr).toBe(4)
      expect(worktreeDirtyPaths(checkout)).toEqual(["added.md", "bystander.md", "tracked.md", "untracked.md"])
      expect(readFileSync(join(checkout, "bystander.md"), "utf8")).toBe("# local uncommitted edit\n")
      expect(readFileSync(join(checkout, "untracked.md"), "utf8")).toBe("# local untracked file\n")
    })

    test("an edit on top of the stale tree refuses, exit 4, and changes nothing", async () => {
      const { checkout } = remoteFixture()
      const { head } = commitThenLeaveIndexAtParent(checkout)
      git(checkout, "push", "-q", "origin", "main")
      writeFileSync(join(checkout, "tracked.md"), "# a local edit nobody committed\n")
      const indexBefore = git(checkout, "write-tree")

      const result = await runCli(["project", checkout])
      expect(result.code).toBe(4)
      expect(result.stderr).toContain("kind=dirt-unverifiable")
      expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
      expect(git(checkout, "write-tree")).toBe(indexBefore)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# a local edit nobody committed\n")
    })

    test("an index two commits behind is refused and its tree copy cleaned up", async () => {
      const { checkout } = remoteFixture()
      const { parent } = commitThenLeaveIndexAtParent(checkout)
      // A later landing that commits without the index, as `gitomic apply` does.
      const tree = git(checkout, "rev-parse", "HEAD^{tree}")
      const later = git(checkout, "commit-tree", tree, "-p", "HEAD", "-m", "later landing")
      git(checkout, "update-ref", "refs/heads/main", later)
      git(checkout, "push", "-q", "origin", "main")

      const result = await runCli(["project", checkout])
      expect(result.code).toBe(4)
      expect(result.stderr).toContain("kind=dirt-unverifiable")
      expect(git(checkout, "rev-parse", "HEAD~2")).toBe(parent)
      expect(worktreeDirtyPaths(checkout)).toEqual(["added.md", "tracked.md"])
      // The index's tree was read from a copy, and the copy is gone.
      const gitDir = git(checkout, "rev-parse", "--absolute-git-dir")
      expect(readdirSync(gitDir).filter((name) => name.startsWith("index") && name !== "index")).toEqual([])
    })

    // The ancestor walk is gone; a deep ancestor index is refused by the same fast comparison.
    test("an index 5,000 behind is refused promptly: no depth cliff in the refusal", () => {
      const behind = 5_000
      const root = mkdtempSync(join(tmpdir(), "gitomic-long-history-"))
      roots.push(root)
      const repo = join(root, "long")
      git(root, "init", "-q", "--initial-branch=main", "long")
      // 13,500 first-parent commits print about 1.1 MB of `%H %T` lines, past spawnSync's 1 MiB default.
      const commits = 13_500
      const stream: string[] = []
      for (let i = 1; i <= commits; i += 1) {
        const body = `${i}\n`
        stream.push(
          "commit refs/heads/main",
          `mark :${i}`,
          `committer Test <test@example.com> ${1_700_000_000 + i} +0000`,
          "data 2",
          "c",
          ...(i === 1 ? [] : [`from :${i - 1}`]),
          "M 644 inline counter.md",
          `data ${Buffer.byteLength(body)}`,
          body,
        )
      }
      const imported = spawnSync("git", ["-C", repo, "fast-import", "--quiet"], {
        input: `${stream.join("\n")}\n`,
        encoding: "utf8",
      })
      expect(imported.status, imported.stderr).toBe(0)
      git(repo, "read-tree", "--reset", "-u", "HEAD")
      const head = git(repo, "rev-parse", "HEAD")
      const parent = git(repo, "rev-parse", `HEAD~${behind}`)
      git(repo, "read-tree", "-m", "-u", head, parent)
      expect(worktreeDirtyPaths(repo)).toEqual(["counter.md"])

      const outcome = synchronizeCheckoutToCommit({
        repoRoot: repo,
        from: head,
        to: head,
        ref: "refs/heads/main",
        expectedDirtyPaths: ["counter.md"],
      })
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: false, kind: "dirt-unverifiable" })
      if (outcome.ok) throw new Error("an ancestor index is refused however deep it is")
      expect(outcome.error).toContain("counter.md")
      expect(readFileSync(join(repo, "counter.md"), "utf8")).toBe(`${commits - behind}\n`)
      expect(git(repo, "write-tree")).toBe(git(repo, "rev-parse", `${parent}^{tree}`))
    })

    test("an index left at an ancestor crosses the ancestor's directory<->file swap", () => {
      const root = mkdtempSync(join(tmpdir(), "gitomic-swap-carry-"))
      roots.push(root)
      git(root, "init", "-q", "--initial-branch=main", "swap")
      const repo = join(root, "swap")
      mkdirSync(join(repo, ".km"))
      writeFileSync(join(repo, ".km/config.yaml"), "base\n")
      git(repo, "add", "-A")
      git(repo, "commit", "-qm", "base km dir")
      const ancestor = git(repo, "rev-parse", "HEAD")
      rmSync(join(repo, ".km"), { recursive: true, force: true })
      writeFileSync(join(repo, ".km"), "trap\n")
      git(repo, "add", "-A")
      git(repo, "commit", "-qm", "swap km dir to file")
      const head = git(repo, "rev-parse", "HEAD")
      // The index remembers the ancestor while the checkout already holds the landing's shape.
      git(repo, "read-tree", ancestor)
      const expectedDirtyPaths = worktreeDirtyPaths(repo)
      expect(expectedDirtyPaths).toEqual([".km", ".km/config.yaml"])

      const outcome = synchronizeCheckoutToCommit({
        repoRoot: repo,
        from: head,
        to: head,
        ref: "refs/heads/main",
        expectedDirtyPaths,
      })

      expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: false, kind: "dirt-unverifiable" })
      if (outcome.ok) throw new Error("an ancestor index is not a proven clean start")
      expect(outcome.error).toContain(".km")
      expect(readFileSync(join(repo, ".km"), "utf8")).toBe("trap\n")
      expect(git(repo, "write-tree")).toBe(git(repo, "rev-parse", `${ancestor}^{tree}`))
      expect(ancestor).not.toBe(head)
    })

    test("a git read past the output limit names ENOBUFS, never its truncated output", () => {
      const root = mkdtempSync(join(tmpdir(), "gitomic-enobufs-"))
      roots.push(root)
      git(root, "init", "-q", "--initial-branch=main", "big")
      const repo = join(root, "big")
      writeFileSync(join(root, "big.bin"), "x".repeat(1_536 * 1024))
      const blob = git(repo, "hash-object", "-w", join(root, "big.bin"))

      const read = gitOutcomeForTest(repo, ["cat-file", "-p", blob])
      expect(read.status).not.toBe(0)
      expect(read.stderr).toContain("ENOBUFS")
      expect(read.stdout).toBe("")
    })

    test("the local git runner speaks git's English whatever the caller's locale, so a refusal is classified by its words", () => {
      // The index-locked kind is read from git's own stderr; a translated git would read as the old dirt refusal.
      const root = mkdtempSync(join(tmpdir(), "gitomic-locale-"))
      roots.push(root)
      git(root, "init", "-q", "--initial-branch=main", "repo")
      const repo = join(root, "repo")
      git(repo, "config", "alias.locale", '!printf %s "$LC_ALL"')
      const before = process.env.LC_ALL
      process.env.LC_ALL = "de_DE.UTF-8"
      try {
        expect(gitOutcomeForTest(repo, ["locale"])).toMatchObject({ status: 0, stdout: "C" })
      } finally {
        if (before === undefined) delete process.env.LC_ALL
        else process.env.LC_ALL = before
      }
    })

    test("a projection with index.lock held succeeds on the healthy path and leaves the lock untouched", async () => {
      const { checkout } = remoteFixture()
      const lockFile = join(git(checkout, "rev-parse", "--absolute-git-dir"), "index.lock")
      // Another git holds the index: its lock file exists, with whatever it has written so far.
      writeFileSync(lockFile, "another git's half-written index\n")
      try {
        const result = await runCli(["project", checkout])
        expect(result.stderr).toBe("")
        expect(result.code).toBe(0)
        expect(result.stdout).toContain("kind=already-current")
        expect(readFileSync(lockFile, "utf8")).toBe("another git's half-written index\n")

        const head = git(checkout, "rev-parse", "HEAD")
        const outcome = synchronizeCheckoutToCommit({
          repoRoot: checkout,
          from: head,
          to: head,
          ref: "refs/heads/main",
          expectedDirtyPaths: [],
        })
        expect(outcome).toEqual({ ok: true, kind: "already-current", dirtyPaths: [] })
        expect(readFileSync(lockFile, "utf8")).toBe("another git's half-written index\n")
      } finally {
        rmSync(lockFile, { force: true })
      }
    })

    test("staged changes matching no ancestor refuse, exit 4, and are never called current", async () => {
      const { checkout } = remoteFixture()
      writeFileSync(join(checkout, "tracked.md"), "# staged by hand\n")
      git(checkout, "add", "tracked.md")
      const indexBefore = git(checkout, "write-tree")

      const result = await runCli(["project", checkout])
      expect(result.code).toBe(4)
      expect(result.stderr).toContain("kind=dirt-unverifiable")
      expect(result.stderr).toContain("the local tip is")
      expect(result.stderr).toContain("Resolve the intended index state by hand")
      expect(result.stdout).not.toContain("already-current")
      expect(git(checkout, "write-tree")).toBe(indexBefore)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# staged by hand\n")
    })

    // @level l1 @consumer state-checkout-sync and every projectCheckout caller @testonly none
    describe("staged paths already at the landing's content (#42690)", () => {
      function fixture() {
        const original = remoteFixture()
        const local = git(original.checkout, "rev-parse", "HEAD")
        // The live shape: another path lands first (e1e91221), then the staged path's own landing (fd9434f5).
        original.landAtOrigin("bystander.md", "# bystander moved\n")
        const tip = original.landAtOrigin("tracked.md", "# landed tick\n")
        git(original.checkout, "fetch", "-q", "origin")
        return { ...original, local, tip }
      }

      test("an index holding the local tip plus one path at the target's content projects to the target", async () => {
        const { checkout, local, tip } = fixture()
        writeFileSync(join(checkout, "tracked.md"), "# landed tick\n")
        git(checkout, "add", "tracked.md")
        expect(git(checkout, "write-tree")).not.toBe(git(checkout, "rev-parse", `${tip}^{tree}`))
        expect(git(checkout, "rev-parse", "HEAD")).toBe(local)

        const result = await runCli(["project", checkout])
        expect(result.stderr).toBe("")
        expect(result.code).toBe(0)
        expect(git(checkout, "rev-parse", "HEAD")).toBe(tip)
        expect(git(checkout, "write-tree")).toBe(git(checkout, "rev-parse", `${tip}^{tree}`))
        expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# landed tick\n")
        expect(readFileSync(join(checkout, "bystander.md"), "utf8")).toBe("# bystander moved\n")
        expect(git(checkout, "status", "--porcelain")).toBe("")
        expect(tip).not.toBe(local)
      })

      test("a staged path at any other content still refuses, exit 4, changing nothing", async () => {
        const { checkout, local } = fixture()
        writeFileSync(join(checkout, "tracked.md"), "# local work, not the landing\n")
        git(checkout, "add", "tracked.md")
        const indexBefore = git(checkout, "write-tree")

        const result = await runCli(["project", checkout])
        expect(result.code).toBe(4)
        expect(result.stderr).toContain("kind=dirt-unverifiable")
        expect(git(checkout, "rev-parse", "HEAD")).toBe(local)
        expect(git(checkout, "write-tree")).toBe(indexBefore)
        expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# local work, not the landing\n")
      })

      test("one staged path at the target's content beside one that is not still refuses", async () => {
        const { checkout, local } = fixture()
        writeFileSync(join(checkout, "tracked.md"), "# landed tick\n")
        writeFileSync(join(checkout, "bystander.md"), "# not what landed\n")
        git(checkout, "add", "tracked.md", "bystander.md")
        const indexBefore = git(checkout, "write-tree")

        const result = await runCli(["project", checkout])
        expect(result.code).toBe(4)
        expect(result.stderr).toContain("kind=dirt-unverifiable")
        expect(git(checkout, "rev-parse", "HEAD")).toBe(local)
        expect(git(checkout, "write-tree")).toBe(indexBefore)
      })
    })

    // @failure Git-normalized staged HEAD bytes brick projection, or their admission overwrites unique local work.
    // @level l1 @consumer projectCheckout fast-forward callers @testonly none
    describe("normalized HEAD index", () => {
      function fixture(advances = true, landingPath = "tracked.md", attributes = "* text=auto\n") {
        const original = remoteFixture(true)
        const { checkout } = original
        git(checkout, "config", "core.autocrlf", "false")
        writeFileSync(join(checkout, ".gitattributes"), attributes)
        git(checkout, "add", ".gitattributes")
        const raw = "# raw HEAD\r\nretained bytes\r\n"
        writeFileSync(join(checkout, "tracked.md"), raw)
        const input = join(original.root, "raw-blob")
        writeFileSync(input, raw)
        const rawOid = git(checkout, "hash-object", "-w", "--no-filters", input)
        git(checkout, "update-index", "--cacheinfo", `100644,${rawOid},tracked.md`)
        git(checkout, "commit", "-qm", "raw object-side HEAD")
        git(checkout, "push", "-q", "origin", "main")
        const head = git(checkout, "rev-parse", "HEAD")
        // text=auto preserves existing CRLF blobs on ordinary add; reapply the
        // declared clean conversion to manufacture the measured staged class.
        git(checkout, "add", "--renormalize", "tracked.md")
        expect(git(checkout, "rev-parse", ":tracked.md")).not.toBe(rawOid)
        expect(git(checkout, "rev-parse", ":tracked.md")).toBe(git(checkout, "hash-object", "--path=tracked.md", input))
        expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe(raw)
        const to = advances ? original.landAtOrigin(landingPath, "# successor\n") : head
        return { ...original, raw, head, to }
      }

      test.each([
        { landingPath: "tracked.md", repair: false, directory: "." },
        { landingPath: "other.md", repair: false, directory: "." },
        { landingPath: "tracked.md", repair: true, directory: "." },
        { landingPath: "other.md", repair: true, directory: "." },
        // CTO precision 4: qualify the unchanged public projector's nested normalization path separately.
        { landingPath: "tracked.md", repair: false, directory: "pm" },
      ])(
        "fast-forward to $landingPath from $directory (set-aside=$repair) admits only Git's normalization and preserves unrelated raw dirt",
        async ({ landingPath, repair, directory }) => {
          const { checkout, to, raw } = fixture(true, landingPath)
          const requestedRoot = join(checkout, directory)
          if (directory !== ".") mkdirSync(requestedRoot)
          const dirt = "# unrelated raw work\r\n"
          writeFileSync(join(checkout, "bystander.md"), dirt)

          const project = repair ? projectCheckoutWithSetAside : projectCheckout
          const result = await project({ repoRoot: requestedRoot })

          expect(result, JSON.stringify(result)).toMatchObject({ ok: true, kind: "synchronized" })
          expect(git(checkout, "rev-parse", "HEAD")).toBe(to)
          expect(git(checkout, "write-tree")).toBe(git(checkout, "rev-parse", `${to}^{tree}`))
          expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe(
            landingPath === "tracked.md" ? "# successor\n" : raw,
          )
          expect(readFileSync(join(checkout, "bystander.md"), "utf8")).toBe(dirt)
          expect(worktreeDirtyPaths(checkout)).toEqual(["bystander.md"])
        },
      )

      // @failure Recovery discards a genuine stage present beside Git-normalized HEAD bytes, or refuses its second run.
      // @level l1 @consumer on-demand checkout recovery @testonly none
      test.each(["normalized", "foreign-only"] as const)(
        "recovery refuses an already-present foreign stage through two invocations (%s)",
        async (shape) => {
          const original = shape === "normalized" ? fixture() : remoteFixture()
          const { checkout } = original
          const to = "to" in original ? original.to : original.landAtOrigin("tracked.md", "# successor\n")
          const staged = "# unrelated staged work\r\n"
          writeFileSync(join(checkout, "bystander.md"), staged)
          git(checkout, "add", "bystander.md")
          const retainedEntry = git(checkout, "ls-files", "--stage", "--", "bystander.md")

          const result = await projectCheckout({
            repoRoot: checkout,
            recovery: true as const,
          })

          expect(result, JSON.stringify(result)).toMatchObject({ ok: false, kind: "dirt-unverifiable" })
          if (result.ok) throw new Error("a foreign stage is never adopted by recovery")
          expect(result.error).toContain("bystander.md")
          expect(git(checkout, "rev-parse", "HEAD")).not.toBe(to)
          expect(git(checkout, "ls-files", "--stage", "--", "bystander.md")).toBe(retainedEntry)
          expect(readFileSync(join(checkout, "bystander.md"), "utf8")).toBe(staged)
          const indexPath = join(git(checkout, "rev-parse", "--absolute-git-dir"), "index")
          const afterFirst = readFileSync(indexPath)

          const repeated = await projectCheckout({
            repoRoot: checkout,
            recovery: true as const,
          })

          expect(repeated, JSON.stringify(repeated)).toMatchObject({ ok: false, kind: "dirt-unverifiable" })
          expect(git(checkout, "rev-parse", "HEAD")).not.toBe(to)
          expect(git(checkout, "ls-files", "--stage", "--", "bystander.md")).toBe(retainedEntry)
          expect(readFileSync(indexPath)).toEqual(afterFirst)
          expect(readFileSync(join(checkout, "bystander.md"), "utf8")).toBe(staged)
        },
      )

      test("explicit recovery refuses an unrelated staged rename and keeps both of its paths", () => {
        const { checkout, landAtOrigin } = remoteFixture()
        const from = git(checkout, "rev-parse", "HEAD")
        const to = landAtOrigin("tracked.md", "# successor\n")
        git(checkout, "fetch", "-q", "origin", "main")
        git(checkout, "config", "diff.renames", "true")
        git(checkout, "mv", "bystander.md", "renamed.md")
        const staged = git(checkout, "ls-files", "--stage", "--", "bystander.md", "renamed.md")
        const expectedDirtyPaths = worktreeDirtyPaths(checkout)
        git(checkout, "update-ref", "refs/heads/main", to, from)

        const outcome = synchronizeCheckoutToCommit({
          repoRoot: checkout,
          ref: "refs/heads/main",
          from,
          to,
          expectedDirtyPaths,
          recovery: true,
        })

        expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: false, kind: "dirt-unverifiable" })
        if (outcome.ok) throw new Error("an unrelated staged rename is never adopted by recovery")
        expect(outcome.error).toContain("bystander.md")
        expect(outcome.error).toContain("renamed.md")
        expect(git(checkout, "rev-parse", "HEAD")).toBe(to)
        expect(git(checkout, "ls-files", "--stage", "--", "bystander.md", "renamed.md")).toBe(staged)
        expect(existsSync(join(checkout, "bystander.md"))).toBe(false)
        expect(readFileSync(join(checkout, "renamed.md"), "utf8")).toBe("# bystander\n")
        expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# original\n")
      })

      // @failure A post-transition recovery refusal denies the checkout and ref changes that already happened.
      // @level l1 @consumer on-demand checkout recovery diagnostics @testonly none
      test("recovery reports an advanced ref honestly when post-transition index verification fails", async () => {
        const { checkout, head, to } = fixture()
        const indexPath = join(git(checkout, "rev-parse", "--absolute-git-dir"), "index")
        let moved = false

        const result = await projectCheckout({
          repoRoot: checkout,
          recovery: true,
          // hh #42693 A: the real index follows the ref move, so the concurrent index failure lands right after it.
          afterRefAdvance: () => {
            expect(git(checkout, "rev-parse", "HEAD")).toBe(to)
            expect(readFileSync(join(checkout, "tracked.md"), "utf8"), "the probe wrote nothing").not.toBe(
              "# successor\n",
            )
            moved = true
            writeFileSync(indexPath, "concurrent incomplete index\n")
          },
        })

        expect(moved).toBe(true)
        expect(git(checkout, "rev-parse", "HEAD")).toBe(to)
        expect(result.ok).toBe(false)
        if (result.ok) throw new Error("expected post-move refusal")
        expect(result.error).not.toMatch(/nothing was changed/i)
        expect(result.error).toContain(`The ref already holds ${to}`)
        expect(result.error).not.toContain(head + " is still")
      })

      // @failure A Git-clean raw edit is overwritten between normalization proof and the recovery transition.
      // @level l1 @consumer on-demand checkout recovery raw custody @testonly none
      test.each(["same-stat", "clean-form"] as const)(
        "recovery preserves a %s raw edit before its native transition",
        async (shape) => {
          const { checkout, head } = fixture(true, "bystander.md", "* text=auto\n*.md text eol=lf\n")
          git(checkout, "fetch", "-q", "origin", "main")
          const path = join(checkout, "bystander.md")
          const original = readFileSync(path, "utf8")
          git(checkout, "config", "core.trustctime", "false")
          git(checkout, "config", "core.checkStat", "minimal")
          if (shape === "clean-form") {
            // Prime the real index's stat cache with an earlier raw representation of the same clean blob.
            writeFileSync(path, original.replaceAll("\n", "\r\n"))
            git(checkout, "add", "bystander.md")
            const prior = statSync(path)
            writeFileSync(path, original)
            utimesSync(path, prior.atime, prior.mtime)
          } else {
            // A fresh same-second stat entry has independent racy-Git protection; exercise an aged cached entry.
            const aged = new Date(Date.now() - 60_000)
            utimesSync(path, aged, aged)
            git(checkout, "add", "bystander.md")
          }
          const stat = statSync(path)
          expect(git(checkout, "rev-parse", ":bystander.md")).toBe(git(checkout, "rev-parse", `${head}:bystander.md`))
          const edited =
            shape === "same-stat" ? original.replace("bystander", "bystandEr") : original.replaceAll("\n", "\r\n")
          if (shape === "same-stat") {
            expect(Buffer.byteLength(edited)).toBe(Buffer.byteLength(original))
          } else {
            const clean = spawnSync("git", ["-C", checkout, "hash-object", "--path=bystander.md", "--stdin"], {
              input: edited,
              encoding: "utf8",
            })
            const raw = spawnSync("git", ["-C", checkout, "hash-object", "--no-filters", "--stdin"], {
              input: edited,
              encoding: "utf8",
            })
            expect(clean.status).toBe(0)
            expect(raw.status).toBe(0)
            const headBlob = git(checkout, "rev-parse", `${head}:bystander.md`)
            expect(clean.stdout.trim()).toBe(headBlob)
            expect(raw.stdout.trim()).not.toBe(headBlob)
          }
          const indexPath = join(git(checkout, "rev-parse", "--absolute-git-dir"), "index")
          const index = readFileSync(indexPath)
          const refs = git(checkout, "for-each-ref", "--format=%(refname) %(objectname)")
          const native = await vi.importActual<typeof import("node:child_process")>("node:child_process")
          const mocked = vi.mocked(spawnSync)
          let fired = false
          let transitionStarted = false
          mocked.mockImplementation((command, args, options) => {
            const argv = args ?? []
            if (
              command === "git" &&
              argv[1] === checkout &&
              argv.includes("read-tree") &&
              argv.includes("-m") &&
              argv.includes("-u")
            ) {
              transitionStarted = true
            }
            if (
              !fired &&
              command === "git" &&
              argv[1] === checkout &&
              argv.includes("hash-object") &&
              argv.includes("--no-filters") &&
              argv.includes("--stdin")
            ) {
              fired = true
              writeFileSync(path, edited)
              utimesSync(path, stat.atime, stat.mtime)
              const observed = statSync(path)
              expect(observed.mtime.getTime()).toBe(stat.mtime.getTime())
              if (shape === "same-stat") expect(observed.size).toBe(stat.size)
            }
            return native.spawnSync(command, args, options)
          })
          try {
            const result = await projectCheckout({ repoRoot: checkout, recovery: true })
            expect(fired).toBe(true)
            // Check actual bytes first: removing ONLY the raw comparison must fail on overwrite, not just ordering.
            expect(readFileSync(path, "utf8")).toBe(edited)
            expect(transitionStarted).toBe(false)
            expect(result, JSON.stringify(result)).toMatchObject({ ok: false })
            if (result.ok) throw new Error("expected raw custody refusal")
            expect(result.error).toContain("bystander.md")
            expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
            expect(readFileSync(indexPath)).toEqual(index)
            expect(readFileSync(path, "utf8")).toBe(edited)
            expect(git(checkout, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(refs)
            expect(git(checkout, "diff", "--name-only", "--", "bystander.md")).toBe("")
          } finally {
            mocked.mockImplementation(native.spawnSync)
          }
        },
      )

      test.each(["staged", "worktree-eol", "mixed", "mode", "unmerged"] as const)(
        "%s differences retain index, ref and raw worktree",
        async (change) => {
          const { checkout, raw, head } = fixture()
          if (change === "staged") {
            writeFileSync(join(checkout, "tracked.md"), "# unique staged work\n")
            git(checkout, "add", "tracked.md")
            writeFileSync(join(checkout, "tracked.md"), raw)
          } else if (change === "worktree-eol") {
            writeFileSync(join(checkout, "tracked.md"), raw.replaceAll("\r\n", "\n"))
          } else if (change === "mixed") {
            writeFileSync(join(checkout, "bystander.md"), "# unique staged work\n")
            git(checkout, "add", "bystander.md")
          } else if (change === "mode") {
            git(checkout, "update-index", "--chmod=+x", "tracked.md")
          } else {
            const blob = git(checkout, "rev-parse", ":tracked.md")
            const conflict = spawnSync("git", ["-C", checkout, "update-index", "--index-info"], {
              input: `0 ${"0".repeat(40)}\ttracked.md\n100644 ${blob} 1\ttracked.md\n100644 ${blob} 2\ttracked.md\n`,
              encoding: "utf8",
            })
            expect(conflict.status).toBe(0)
          }
          const index = readFileSync(join(git(checkout, "rev-parse", "--absolute-git-dir"), "index"))
          const bytes = readFileSync(join(checkout, "tracked.md"))

          const result = await projectCheckout({ repoRoot: checkout })

          expect(result).toMatchObject({ ok: false, kind: "dirt-unverifiable" })
          expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
          expect(readFileSync(join(git(checkout, "rev-parse", "--absolute-git-dir"), "index"))).toEqual(index)
          expect(readFileSync(join(checkout, "tracked.md"))).toEqual(bytes)
        },
      )

      test("already-current normalization does not claim a clean checkout", async () => {
        const { checkout, head, raw } = fixture(false)
        const index = readFileSync(join(git(checkout, "rev-parse", "--absolute-git-dir"), "index"))
        const result = await projectCheckout({ repoRoot: checkout })
        expect(result).toMatchObject({ ok: false, kind: "dirt-unverifiable" })
        expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
        expect(readFileSync(join(git(checkout, "rev-parse", "--absolute-git-dir"), "index"))).toEqual(index)
        expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe(raw)
      })

      // @failure The projector mistakes its own legitimate authored staging for an external index race.
      // @level l1 @consumer normalized projection with explicit or inferred authored paths @testonly none
      test.each(["explicit", "matching"] as const)(
        "%s authored landing composes with normalized HEAD index",
        async (mode) => {
          const { checkout, bare, landAtOrigin } = fixture()
          const authored = "# authored local landing\n"
          const to = landAtOrigin("bystander.md", authored)
          writeFileSync(join(checkout, "bystander.md"), authored)
          const result =
            mode === "matching"
              ? await projectCheckout({ repoRoot: checkout })
              : await projectRemoteFirstFastForward({
                  repoRoot: checkout,
                  remote: bare,
                  ref: "refs/heads/main",
                  to,
                  expectedDirtyPaths: worktreeDirtyPaths(checkout),
                  authoredPaths: ["bystander.md"],
                })
          expect(result, JSON.stringify(result)).toMatchObject({ ok: true, kind: "synchronized" })
          expect(git(checkout, "rev-parse", "HEAD")).toBe(to)
          expect(git(checkout, "write-tree")).toBe(git(checkout, "rev-parse", `${to}^{tree}`))
          expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# successor\n")
          expect(readFileSync(join(checkout, "bystander.md"), "utf8")).toBe(authored)
          expect(worktreeDirtyPaths(checkout)).toEqual([])
        },
      )

      // @failure Accepting our stage hides a foreign delta, or rollback erases another writer's staged entry.
      // @level l1 @consumer normalized projection authored staging @testonly none
      test.each(["unrelated", "authored"] as const)(
        "%s foreign staging is refused and preserved after our stage",
        async (change) => {
          const { checkout, head, raw, landAtOrigin } = fixture()
          const authored = "# authored local landing\n"
          landAtOrigin("bystander.md", authored)
          writeFileSync(join(checkout, "bystander.md"), authored)
          const originalAuthored = git(checkout, "rev-parse", ":bystander.md")
          const normalized = git(checkout, "rev-parse", ":tracked.md")
          const foreignPath = change === "authored" ? "bystander.md" : "foreign.md"
          let foreignOid = ""
          let fired = false
          const native = await vi.importActual<typeof import("node:child_process")>("node:child_process")
          const mocked = vi.mocked(spawnSync)
          mocked.mockImplementation((command, args, options) => {
            const argv = args ?? []
            const result = native.spawnSync(command, args, options)
            if (
              !fired &&
              command === "git" &&
              argv[1] === checkout &&
              argv.includes("update-index") &&
              argv.includes("--add")
            ) {
              fired = true
              writeFileSync(join(checkout, foreignPath), "# foreign staged work\n")
              git(checkout, "add", foreignPath)
              foreignOid = git(checkout, "rev-parse", `:${foreignPath}`)
              if (change === "authored") writeFileSync(join(checkout, foreignPath), authored)
            }
            return result
          })
          try {
            const result = await projectCheckout({ repoRoot: checkout })
            expect(fired).toBe(true)
            expect(result).toMatchObject({ ok: false, kind: "dirt-unverifiable" })
            if (result.ok) throw new Error("expected foreign staging refusal")
            // hh #42693 A: our stage went into the probe's copy, so the foreign stage on the real index is caught by
            // the recheck before the ref moves; nothing of ours was ever in the real index to roll back.
            expect(result.error).toContain("the index changed while the merge was being probed")
            expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
            expect(git(checkout, "rev-parse", `:${foreignPath}`)).toBe(foreignOid)
            expect(git(checkout, "rev-parse", ":bystander.md")).toBe(
              change === "authored" ? foreignOid : originalAuthored,
            )
            expect(git(checkout, "rev-parse", ":tracked.md")).toBe(normalized)
            expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe(raw)
            expect(readFileSync(join(checkout, "bystander.md"), "utf8")).toBe(authored)
          } finally {
            mocked.mockImplementation(native.spawnSync)
          }
        },
      )

      test.each(["index", "content", "residual-eol"] as const)(
        "%s mutation around the proof preserves the approved race contract",
        async (mutation) => {
          const { checkout, head, raw, to } = fixture()
          const native = await vi.importActual<typeof import("node:child_process")>("node:child_process")
          let fired = false
          let capturedIndex: Buffer | undefined
          let capturedBytes: Buffer | undefined
          const mocked = vi.mocked(spawnSync)
          mocked.mockImplementation((command, args, options) => {
            const argv = args ?? []
            const isCheckout = command === "git" && argv[1] === checkout
            const trigger =
              mutation === "residual-eol"
                ? argv.includes("read-tree") && argv.includes("-m") && argv.includes("-u")
                : argv.includes("hash-object") && argv.includes("--no-filters") && argv.includes("--stdin")
            if (isCheckout && trigger && !fired) {
              // The input hash/capture is already fixed. An actual external Git
              // writer (or raw byte writer) now changes the checkout.
              fired = true
              if (mutation === "index") {
                writeFileSync(join(checkout, "tracked.md"), "# concurrent staged work\n")
                git(checkout, "add", "tracked.md")
                writeFileSync(join(checkout, "tracked.md"), raw)
              } else {
                writeFileSync(
                  join(checkout, "tracked.md"),
                  mutation === "content" ? "# concurrent raw work\n" : raw.replaceAll("\r\n", "\n"),
                )
              }
              capturedIndex = readFileSync(join(git(checkout, "rev-parse", "--absolute-git-dir"), "index"))
              capturedBytes = readFileSync(join(checkout, "tracked.md"))
            }
            return native.spawnSync(command, args, options)
          })
          try {
            const result = await projectCheckout({ repoRoot: checkout })
            expect(fired).toBe(true)
            expect(result).toMatchObject({
              ok: false,
              kind: mutation === "residual-eol" ? "worktree-update-refused" : "dirt-unverifiable",
            })
            if (result.ok) throw new Error("expected race refusal")
            expect(result.error).toContain(
              mutation === "residual-eol" ? "not uptodate" : "changed after normalization proof",
            )
            expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
            expect(readFileSync(join(git(checkout, "rev-parse", "--absolute-git-dir"), "index"))).toEqual(capturedIndex)
            expect(readFileSync(join(checkout, "tracked.md"))).toEqual(capturedBytes)
          } finally {
            mocked.mockImplementation(native.spawnSync)
          }
        },
      )
    })

    test("an index 70 commits behind is refused: no depth cliff, and no history read decides it", async () => {
      const { checkout } = remoteFixture()
      const { parent } = commitThenLeaveIndexAtParent(checkout)
      // 69 later landings that commit without the index, as `gitomic apply` does.
      const tree = git(checkout, "rev-parse", "HEAD^{tree}")
      let tip = git(checkout, "rev-parse", "HEAD")
      for (let i = 0; i < 69; i += 1) tip = git(checkout, "commit-tree", tree, "-p", tip, "-m", `landing ${i}`)
      git(checkout, "update-ref", "refs/heads/main", tip)
      git(checkout, "push", "-q", "origin", "main")

      const result = await runCli(["project", checkout])
      expect(result.code, result.stderr).toBe(4)
      expect(result.stderr).toContain("kind=dirt-unverifiable")
      expect(git(checkout, "write-tree")).toBe(git(checkout, "rev-parse", `${parent}^{tree}`))
      expect(worktreeDirtyPaths(checkout)).toEqual(["added.md", "tracked.md"])
    })

    test("apply --checkout over a stale index refuses instead of repairing it and mixing stale entries in", async () => {
      const { bare, checkout } = remoteFixture()
      commitThenLeaveIndexAtParent(checkout)
      git(checkout, "push", "-q", "origin", "main")
      const file = join(tmpdir(), `apply-stale-${Date.now()}.txt`)
      writeFileSync(file, "# written through apply --checkout\n")

      const base = git(bare, "rev-parse", "refs/heads/main")
      const result = await runCli([
        "apply",
        `${bare}#main`,
        "--base",
        base,
        "-m",
        "over a stale index",
        "--checkout",
        checkout,
        "put",
        "bystander.md",
        file,
      ])
      rmSync(file, { force: true })
      // The commit lands at the origin; the checkout projection refuses and says so on stderr.
      expect(result.stderr).toContain("projection failed")
      expect(result.stderr).toContain("kind=dirt-unverifiable")
      expect(git(checkout, "rev-parse", "refs/heads/main")).toBe(base)
      expect(readFileSync(join(checkout, "bystander.md"), "utf8")).toBe("# bystander\n")
    })

    test("HEAD at the tip over a stale index is never reported current, even to the library", () => {
      const { checkout } = remoteFixture()
      const { parent, head } = commitThenLeaveIndexAtParent(checkout)
      const outcome = synchronizeCheckoutToCommit({
        repoRoot: checkout,
        from: head,
        to: head,
        ref: "refs/heads/main",
        expectedDirtyPaths: worktreeDirtyPaths(checkout),
      })
      expect(outcome).toMatchObject({ ok: false, kind: "dirt-unverifiable" })
      if (outcome.ok) throw new Error("a stale index is never current")
      expect(outcome.error).toContain("tracked.md")
      expect(git(checkout, "write-tree")).toBe(git(checkout, "rev-parse", `${parent}^{tree}`))
      expect(worktreeDirtyPaths(checkout)).toEqual(["added.md", "tracked.md"])
      expect(parent).not.toBe(head)
    })
  })

  // A staged difference the projection cannot prove is refused and preserved, never carried.
  describe("#44679: an ambiguous staged difference refuses with literal paths and keeps its bytes", () => {
    /** H -> B (tracked.md) -> C (bystander.md): two landings already published at origin. */
    function twoLandings() {
      const original = remoteFixture()
      const h = git(original.checkout, "rev-parse", "HEAD")
      const b = original.landAtOrigin("tracked.md", "# landed B\n")
      const c = original.landAtOrigin("bystander.md", "# landed C\n")
      git(original.checkout, "fetch", "-q", "origin")
      return { ...original, h, b, c }
    }

    function assertRefusedKeepingIndex(
      result: { code: number; stdout: string; stderr: string },
      checkout: string,
      indexTree: string,
      paths: readonly string[],
    ): void {
      expect(result.code, result.stderr).toBe(4)
      expect(result.stdout).not.toContain("already-current")
      expect(result.stderr).toContain("kind=dirt-unverifiable")
      expect(result.stderr).toContain("Resolve the intended index state by hand")
      for (const path of paths) expect(result.stderr).toContain(path)
      expect(git(checkout, "write-tree"), "the index is byte-for-byte the stage").toBe(indexTree)
    }

    test("(a) a same-version staged deletion refuses and keeps the index and the file", async () => {
      const { checkout } = remoteFixture()
      const tip = git(checkout, "rev-parse", "HEAD")
      git(checkout, "rm", "-q", "--cached", "tracked.md")
      const indexTree = git(checkout, "write-tree")

      const result = await runCli(["project", checkout])

      assertRefusedKeepingIndex(result, checkout, indexTree, ["tracked.md"])
      expect(git(checkout, "rev-parse", "HEAD")).toBe(tip)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8"), "the deleted file is still on disk").toBe(
        "# original\n",
      )
    })

    test.each([
      { name: "(b) B-penultimate, projected to C", target: "c" as const },
      { name: "(c) B-tip, projected to B", target: "b" as const },
    ])("$name refuses and keeps the staged deletion", async ({ target }) => {
      const { checkout, h, b, c } = twoLandings()
      // An interrupted projection's leftover: the landing's tree, minus the path the person had deleted.
      git(checkout, "read-tree", "--reset", "-u", b)
      git(checkout, "rm", "-q", "--cached", "tracked.md")
      const indexTree = git(checkout, "write-tree")
      expect(git(checkout, "rev-parse", "refs/heads/main"), "the ref never moved").toBe(h)

      const result = await runCli(["project", checkout])

      assertRefusedKeepingIndex(result, checkout, indexTree, ["tracked.md"])
      expect(git(checkout, "rev-parse", "HEAD")).toBe(h)
      expect(target === "b" ? b : c).not.toBe(h)
    })

    test("(d) a staged deletion followed by a newer target refuses and keeps the deletion", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      const h = git(checkout, "rev-parse", "HEAD")
      git(checkout, "rm", "-q", "--cached", "tracked.md")
      const indexTree = git(checkout, "write-tree")
      const b = landAtOrigin("tracked.md", "# landed after the stage\n")
      const c = landAtOrigin("bystander.md", "# second landing\n")

      const result = await runCli(["project", checkout])

      assertRefusedKeepingIndex(result, checkout, indexTree, ["tracked.md"])
      expect(git(checkout, "rev-parse", "HEAD")).toBe(h)
      expect(c).not.toBe(b)
      expect(readFileSync(join(checkout, "bystander.md"), "utf8")).toBe("# bystander\n")
    })

    // @level l1 @consumer km recover-checkout @testonly none
    test("(i) recovery over an equal or newer tip still refuses a staged deletion", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      const h = git(checkout, "rev-parse", "HEAD")
      git(checkout, "rm", "-q", "--cached", "tracked.md")
      const indexTree = git(checkout, "write-tree")

      const equal = await projectCheckout({ repoRoot: checkout, recovery: true })
      expect(equal, JSON.stringify(equal)).toMatchObject({ ok: false, kind: "dirt-unverifiable" })
      expect(git(checkout, "write-tree")).toBe(indexTree)

      const landed = landAtOrigin("bystander.md", "# newer target\n")
      const newer = await projectCheckout({ repoRoot: checkout, recovery: true })
      expect(newer, JSON.stringify(newer)).toMatchObject({ ok: false, kind: "dirt-unverifiable" })
      if (newer.ok) throw new Error("recovery never adopts a staged deletion")
      expect(newer.error).toContain("tracked.md")
      expect(git(checkout, "rev-parse", "refs/heads/main")).toBe(h)
      expect(git(checkout, "write-tree")).toBe(indexTree)
      expect(landed).not.toBe(h)
    })

    // @level l1 @consumer state-checkout-sync preflight @testonly none
    test("(k) an intervening staged edit after the preflight refuses before the ref moves", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      const h = git(checkout, "rev-parse", "HEAD")
      writeFileSync(join(checkout, "bystander.md"), "# local work\n")
      const landed = landAtOrigin("tracked.md", "# landing\n")

      const outcome = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to: landed,
        remote: "origin",
        ref: "refs/heads/main",
        expectedDirtyPaths: ["bystander.md"],
        beforeRefAdvance: () => {
          writeFileSync(join(checkout, "tracked.md"), "# staged between preflight and merge\n")
          git(checkout, "add", "tracked.md")
        },
      })

      expect(outcome.ok, JSON.stringify(outcome)).toBe(false)
      expect(outcome.ok ? "" : outcome.kind).toMatch(/^(dirt-unverifiable|worktree-update-refused)$/u)
      expect(outcome.ok ? "" : outcome.error).toContain("tracked.md")
      // Either refusal leaves the person's staged edit untouched, and the next projection refuses it by name.
      expect([h, landed]).toContain(git(checkout, "rev-parse", "refs/heads/main"))
      expect(git(checkout, "diff", "--cached", "--name-only")).toBe("tracked.md")
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# staged between preflight and merge\n")
    })

    test("(h) controls: a clean remote advance, then a clean explicit recovery, still project", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      const landed = landAtOrigin("tracked.md", "# clean landing\n")

      const first = await projectCheckout({ repoRoot: checkout })
      expect(first, JSON.stringify(first)).toMatchObject({ ok: true, kind: "synchronized" })
      expect(git(checkout, "rev-parse", "HEAD")).toBe(landed)
      expect(git(checkout, "write-tree")).toBe(git(checkout, "rev-parse", `${landed}^{tree}`))

      const again = await projectCheckout({ repoRoot: checkout, recovery: true })
      expect(again, JSON.stringify(again)).toMatchObject({ ok: true, kind: "already-current" })
      expect(git(checkout, "rev-parse", "HEAD")).toBe(landed)
    })
  })

  describe("index.lock held by another git: named as the lock, never as dirt", () => {
    // Another git's brief hold on the index (a status refresh) refused two live landings as "an uncommitted local
    // edit", listing dirty paths the landing never wrote; the kind is read from the failed merge's own stderr.
    function lockedLanding(ageMs = 0) {
      const { checkout, landAtOrigin } = remoteFixture()
      const before = git(checkout, "rev-parse", "HEAD")
      const landed = landAtOrigin("tracked.md", "# landed while another git held the index\n")
      const gitDir = git(checkout, "rev-parse", "--absolute-git-dir")
      const lockFile = join(gitDir, "index.lock")
      writeFileSync(lockFile, "another git's half-written index\n")
      if (ageMs > 0) {
        const then = new Date(Date.now() - ageMs)
        utimesSync(lockFile, then, then)
      }
      return { checkout, before, landed, gitDir, lockFile }
    }

    test("a lock during verification cannot prove the checkout stayed behind", async () => {
      const { checkout: repoRoot, landAtOrigin } = remoteFixture()
      const from = git(repoRoot, "rev-parse", "HEAD")
      const to = landAtOrigin("tracked.md", "# landed\n")
      expect((await projectCheckout({ repoRoot })).ok).toBe(true)
      writeFileSync(join(repoRoot, ".git/index.lock"), "busy")
      const outcome = synchronizeCheckoutToCommit({
        repoRoot,
        from,
        to,
        ref: "refs/heads/main",
        expectedDirtyPaths: [],
      })
      expect(outcome).toMatchObject({
        kind: "index-locked",
        error: expect.stringContaining("checkout state is unverified"),
      })
      expect(git(repoRoot, "diff-index", "--cached", "--name-only", to)).toBe("")
      expect(readFileSync(join(repoRoot, "tracked.md"), "utf8")).toBe("# landed\n")
    })

    test("a landing projected while another git holds index.lock is index-locked, naming the lock", async () => {
      const { checkout, before, landed, lockFile } = lockedLanding()
      try {
        const outcome = await projectRemoteFirstFastForward({
          repoRoot: checkout,
          to: landed,
          ref: "refs/heads/main",
          remote: "origin",
          expectedDirtyPaths: [],
        })
        expect(outcome).toMatchObject({ ok: false, kind: "index-locked", lockPath: lockFile })
        if (outcome.kind !== "index-locked") throw new Error("unreachable")
        expect(outcome.lockAgeMs).toBeGreaterThanOrEqual(0)
        expect(outcome.lockAgeMs).toBeLessThan(60_000)
        expect(outcome.error).toContain(`another git process holds ${lockFile}`)
        expect(outcome.error).not.toContain("uncommitted local edit")
        expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
      } finally {
        rmSync(lockFile, { force: true })
      }
    })

    test("nothing changes under an index-locked outcome: index, working tree and lock are byte-identical", async () => {
      const { checkout, landed, gitDir, lockFile } = lockedLanding()
      try {
        const indexBefore = readFileSync(join(gitDir, "index"))
        const treeBefore = ["tracked.md", "bystander.md"].map((path) => readFileSync(join(checkout, path), "utf8"))
        const outcome = await projectRemoteFirstFastForward({
          repoRoot: checkout,
          to: landed,
          ref: "refs/heads/main",
          remote: "origin",
          expectedDirtyPaths: [],
        })
        expect(outcome.kind).toBe("index-locked")
        expect(readFileSync(join(gitDir, "index")).equals(indexBefore)).toBe(true)
        expect(["tracked.md", "bystander.md"].map((path) => readFileSync(join(checkout, path), "utf8"))).toEqual(
          treeBefore,
        )
        expect(readFileSync(lockFile, "utf8")).toBe("another git's half-written index\n")
      } finally {
        rmSync(lockFile, { force: true })
      }
      // Released, the same landing projects: the refusal left nothing behind to trip over.
      const retried = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to: landed,
        ref: "refs/heads/main",
        remote: "origin",
        expectedDirtyPaths: [],
      })
      expect(retried).toMatchObject({ ok: true, kind: "synchronized" })
      expect(git(checkout, "rev-parse", "HEAD")).toBe(landed)
    })

    test("a stale lock left by a dead process reads by its age", async () => {
      const hour = 60 * 60 * 1000
      const { checkout, landed, lockFile } = lockedLanding(hour)
      try {
        const outcome = await projectRemoteFirstFastForward({
          repoRoot: checkout,
          to: landed,
          ref: "refs/heads/main",
          remote: "origin",
          expectedDirtyPaths: [],
        })
        if (outcome.kind !== "index-locked") throw new Error(`expected index-locked, got ${outcome.kind}`)
        expect(outcome.lockAgeMs).toBeGreaterThanOrEqual(hour - 5_000)
        expect(outcome.error).toMatch(/\(\d{7,} ms old;/u)
      } finally {
        rmSync(lockFile, { force: true })
      }
    })
  })

  describe("Witness 4: apply --checkout projects in the same invocation", () => {
    test("apply with --checkout lands write and projects checkout to new tip", async () => {
      const { bare, checkout } = remoteFixture()
      const tipBefore = git(checkout, "rev-parse", "HEAD")

      const tempFile = join(tmpdir(), `apply-test-${Date.now()}.txt`)
      writeFileSync(tempFile, "# written via gitomic apply\n")

      const result = await runCli([
        "apply",
        `${bare}#main`,
        "--base",
        tipBefore,
        "-m",
        "commit from apply",
        "--checkout",
        checkout,
        "put",
        "tracked.md",
        tempFile,
      ])

      rmSync(tempFile, { force: true })
      expect(result.code).toBe(0)
      const landedOid = result.stdout.trim()
      expect(landedOid).toMatch(/^[0-9a-f]{40}$/u)
      expect(landedOid).not.toBe(tipBefore)

      expect(git(checkout, "rev-parse", "HEAD")).toBe(landedOid)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# written via gitomic apply\n")
      expect(worktreeDirtyPaths(checkout)).toEqual([])
    })

    test("apply with --checkout to checkout's own repository (local case) succeeds without false dirt-changed", async () => {
      const { checkout } = remoteFixture()
      writeFileSync(join(checkout, "local-dirt.md"), "# local dirt\n")
      expect(worktreeDirtyPaths(checkout)).toEqual(["local-dirt.md"])

      const tempFile = join(tmpdir(), `apply-local-${Date.now()}.txt`)
      writeFileSync(tempFile, "# written directly to local repo\n")

      const base = git(checkout, "rev-parse", "HEAD")
      const result = await runCli([
        "apply",
        `${checkout}#main`,
        "--base",
        base,
        "-m",
        "commit from local apply",
        "--checkout",
        checkout,
        "put",
        "tracked.md",
        tempFile,
      ])

      rmSync(tempFile, { force: true })
      expect(result.code).toBe(0)
      const landedOid = result.stdout.trim()
      expect(landedOid).toMatch(/^[0-9a-f]{40}$/u)

      expect(git(checkout, "rev-parse", "HEAD")).toBe(landedOid)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# written directly to local repo\n")
      expect(worktreeDirtyPaths(checkout)).toEqual(["local-dirt.md"])
      expect(result.stderr).not.toContain("projection failed")
    })

    test("apply with --checkout and --json includes projection outcome in receipt", async () => {
      const { checkout } = remoteFixture()
      const tempFile = join(tmpdir(), `apply-json-${Date.now()}.txt`)
      writeFileSync(tempFile, "# json projection test\n")

      const base = git(checkout, "rev-parse", "HEAD")
      const result = await runCli([
        "apply",
        `${checkout}#main`,
        "--base",
        base,
        "-m",
        "commit with json receipt",
        "--checkout",
        checkout,
        "--json",
        "put",
        "tracked.md",
        tempFile,
      ])

      rmSync(tempFile, { force: true })
      expect(result.code).toBe(0)
      const receipt = JSON.parse(result.stdout.trim()) as {
        oid: string
        retries: number
        report: string[]
        projection: string
      }
      expect(receipt.oid).toMatch(/^[0-9a-f]{40}$/u)
      expect(receipt.projection).toBe("synchronized")
    })

    test("apply with --checkout reports projection failure on colliding uncommitted work while write lands", async () => {
      const { checkout } = remoteFixture()
      writeFileSync(join(checkout, "tracked.md"), "# local edit that collides\n")

      const tempFile = join(tmpdir(), `apply-fail-${Date.now()}.txt`)
      writeFileSync(tempFile, "# write that collides\n")

      const base = git(checkout, "rev-parse", "HEAD")
      const result = await runCli([
        "apply",
        `${checkout}#main`,
        "--base",
        base,
        "-m",
        "colliding write",
        "--checkout",
        checkout,
        "--json",
        "put",
        "tracked.md",
        tempFile,
      ])

      rmSync(tempFile, { force: true })
      expect(result.code).toBe(0)
      const receipt = JSON.parse(result.stdout.trim()) as { oid: string; projection: string }
      expect(receipt.projection).toBe("worktree-update-refused")
      expect(result.stderr).toContain("gitomic: projection failed:")
      expect(result.stderr).toContain("kind=worktree-update-refused")
    })

    test("apply reports repository inspection failure after landing the write", async () => {
      const { root, bare, checkout } = remoteFixture()
      const shim = join(root, "git-shim")
      mkdirSync(shim)
      const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim()
      // The first common-dir read resolves the checkout lock; the inspection that
      // fails is the one after the write lands.
      const seen = join(root, "lock-resolved")
      writeFileSync(
        join(shim, "git"),
        `#!/bin/sh\nif [ "$2" = "${checkout}" ] && [ "$3" = rev-parse ] && [ "$4" = --path-format=absolute ]; then\n  if [ -e "${seen}" ]; then\n    echo inspection unavailable >&2\n    exit 74\n  fi\n  : > "${seen}"\nfi\nexec ${realGit} "$@"\n`,
        { mode: 0o755 },
      )
      vi.stubEnv("PATH", `${shim}:${process.env.PATH}`)
      const content = join(root, "inspection.txt")
      writeFileSync(content, "# committed before projection\n")

      const base = git(bare, "rev-parse", "refs/heads/main")
      const result = await runCli([
        "apply",
        `${bare}#main`,
        "--base",
        base,
        "-m",
        "inspection failure",
        "--checkout",
        checkout,
        "--json",
        "put",
        "tracked.md",
        content,
      ])

      expect(result.code).toBe(0)
      const receipt = JSON.parse(result.stdout.trim()) as { oid: string; projection: string }
      expect(receipt.projection).toBe("repository-inspection-failed")
      expect(git(bare, "rev-parse", "refs/heads/main")).toBe(receipt.oid)
      expect(result.stderr).toContain(`cannot inspect repository "${checkout}"`)
      expect(result.stderr).toContain("inspection unavailable")
      expect(result.stderr).toContain("kind=repository-inspection-failed")
    })

    test("apply --checkout that cannot resolve the checkout lock refuses before writing", async () => {
      const { root, bare, checkout } = remoteFixture()
      const shim = join(root, "git-shim")
      mkdirSync(shim)
      const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim()
      writeFileSync(
        join(shim, "git"),
        `#!/bin/sh\nif [ "$2" = "${checkout}" ] && [ "$3" = rev-parse ] && [ "$4" = --path-format=absolute ]; then\n  echo inspection unavailable >&2\n  exit 74\nfi\nexec ${realGit} "$@"\n`,
        { mode: 0o755 },
      )
      vi.stubEnv("PATH", `${shim}:${process.env.PATH}`)
      const before = git(bare, "rev-parse", "refs/heads/main")
      const content = join(root, "inspection.txt")
      writeFileSync(content, "# never committed\n")

      const result = await runCli([
        "apply",
        `${bare}#main`,
        "--base",
        before,
        "-m",
        "lock unresolvable",
        "--checkout",
        checkout,
        "put",
        "tracked.md",
        content,
      ])

      expect(result.code).toBe(1)
      expect(result.stderr).toContain(`cannot resolve the checkout lock of "${checkout}"`)
      expect(result.stderr).toContain("inspection unavailable")
      expect(git(bare, "rev-parse", "refs/heads/main")).toBe(before)
    })
  })

  describe("Witness 5: mid-flight ref advance (beforeRefAdvance) -> ref-advance-refused", () => {
    test("a concurrent ref advance during projection refuses honestly without tearing", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      writeFileSync(join(checkout, "bystander.md"), "# local work\n")
      const tipBefore = git(checkout, "rev-parse", "HEAD")
      const landed = landAtOrigin("tracked.md", "# first remote landing\n")

      let descendant = ""
      const outcome = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to: landed,
        remote: "origin",
        ref: "refs/heads/main",
        expectedDirtyPaths: ["bystander.md"],
        beforeRefAdvance: () => {
          descendant = landAtOrigin("second.md", "# concurrent second landing\n")
          git(checkout, "fetch", "-q", "origin", "main")
          git(checkout, "update-ref", "refs/heads/main", descendant)
        },
      })

      expect(outcome.ok).toBe(false)
      expect(outcome.kind).toBe("ref-advance-refused")
      // Ref holds the concurrent mover's tip, not torn or overwriting
      expect(git(checkout, "rev-parse", "refs/heads/main")).toBe(descendant)
      expect(git(checkout, "rev-parse", "refs/heads/main")).not.toBe(tipBefore)

      // Repeating projection from this state refuses and keeps the stale index.
      const indexPath = join(checkout, ".git", "index")
      const indexBefore = readFileSync(indexPath)
      const repeat = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to: landed,
        remote: "origin",
        ref: "refs/heads/main",
        expectedDirtyPaths: ["bystander.md"],
      })
      expect(repeat.ok, "error" in repeat ? repeat.error : "").toBe(false)
      expect(repeat.ok ? "" : repeat.kind).toBe("dirt-unverifiable")
      expect(repeat.ok ? "" : repeat.error).toContain("tracked.md")
      expect(readFileSync(indexPath)).toEqual(indexBefore)
      expect(git(checkout, "rev-parse", "refs/heads/main")).toBe(descendant)
      expect(existsSync(join(checkout, "second.md"))).toBe(false)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# original\n")
      expect(readFileSync(join(checkout, "bystander.md"), "utf8")).toBe("# local work\n")
      expect(worktreeDirtyPaths(checkout)).toEqual(["bystander.md", "second.md", "tracked.md"])
    })

    // hh #42693 (@cto eecd120f): live 2026-12-09 05:40Z /hh, the ref advance failed with HEAD still at the old tip and
    // the index left holding the landing, so every later projection refused dirt-unverifiable. The refusal must leave
    // the index at HEAD's tree, never staged, and the next projection must still land.
    test("a ref advance that fails on a held ref lock leaves nothing staged, and the next projection lands", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      writeFileSync(join(checkout, "bystander.md"), "# local work\n")
      const tipBefore = git(checkout, "rev-parse", "HEAD")
      const landed = landAtOrigin("tracked.md", "# first remote landing\n")
      const lock = join(checkout, ".git", "refs", "heads", "main.lock")

      const outcome = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to: landed,
        remote: "origin",
        ref: "refs/heads/main",
        expectedDirtyPaths: ["bystander.md"],
        beforeRefAdvance: () => writeFileSync(lock, ""),
      })
      rmSync(lock, { force: true })

      expect(outcome.kind).toBe("ref-advance-refused")
      expect(git(checkout, "rev-parse", "refs/heads/main")).toBe(tipBefore)
      expect(git(checkout, "diff", "--cached", "--name-only", "HEAD")).toBe("")
      // hh #42693 A: nothing was merged into the real index, so nothing was restored (pinned by the A tests below).

      const repeat = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to: landed,
        remote: "origin",
        ref: "refs/heads/main",
        expectedDirtyPaths: ["bystander.md"],
      })
      expect(repeat.ok, "error" in repeat ? repeat.error : "").toBe(true)
      expect(git(checkout, "rev-parse", "refs/heads/main")).toBe(landed)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# first remote landing\n")
      expect(worktreeDirtyPaths(checkout)).toEqual(["bystander.md"])
    })
  })

  // hh #42693 A (@cto 0fbd92d2): all or nothing. The projection probes the merge on a scratch copy of the index with
  // `read-tree -m -u -n`, moves the ref by compare-and-swap, and only then writes the real index and worktree. So a
  // refusal before the ref moves has written nothing to undo: no real-index write is journaled for it at all.
  describe("#42693 A: a projection writes the real index only after its ref moved", () => {
    const realIndexWrites = (checkout: string): { site: string; command: string }[] => {
      const file = join(checkout, ".git", "gitomic", `index-writes.${new Date().toISOString().slice(0, 10)}.jsonl`)
      if (!existsSync(file)) return []
      return readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { pid: number; site: string; command: string })
        .filter((line) => line.pid === process.pid)
    }

    test("an untracked file the merge would overwrite fails the probe and changes nothing (@cto test 1)", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      const tipBefore = git(checkout, "rev-parse", "HEAD")
      const indexBefore = readFileSync(join(checkout, ".git", "index"))
      writeFileSync(join(checkout, "arrives.md"), "# my untracked notes\n")
      const landed = landAtOrigin("arrives.md", "# landed\n")
      const writesBefore = realIndexWrites(checkout).length

      const outcome = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to: landed,
        remote: "origin",
        ref: "refs/heads/main",
        expectedDirtyPaths: [],
      })

      expect(outcome.ok).toBe(false)
      expect(git(checkout, "rev-parse", "refs/heads/main")).toBe(tipBefore)
      expect(readFileSync(join(checkout, "arrives.md"), "utf8")).toBe("# my untracked notes\n")
      expect(
        readFileSync(join(checkout, ".git", "index")).equals(indexBefore),
        "the real index is byte-identical",
      ).toBe(true)
      expect(realIndexWrites(checkout).slice(writesBefore), "no real-index write, so nothing to undo").toEqual([])
    })

    test("a ref that moved under the projection fails before the real index is touched (@cto test 2)", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      writeFileSync(join(checkout, "bystander.md"), "# local work\n")
      const tipBefore = git(checkout, "rev-parse", "HEAD")
      const landed = landAtOrigin("tracked.md", "# first remote landing\n")
      const lock = join(checkout, ".git", "refs", "heads", "main.lock")
      const writesBefore = realIndexWrites(checkout).length

      const outcome = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to: landed,
        remote: "origin",
        ref: "refs/heads/main",
        expectedDirtyPaths: ["bystander.md"],
        beforeRefAdvance: () => writeFileSync(lock, ""),
      })
      rmSync(lock, { force: true })

      expect(outcome.kind).toBe("ref-advance-refused")
      expect(git(checkout, "rev-parse", "refs/heads/main")).toBe(tipBefore)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8"), "the worktree never took the landing").toBe(
        "# original\n",
      )
      expect(git(checkout, "diff", "--cached", "--name-only", "HEAD")).toBe("")
      expect(realIndexWrites(checkout).slice(writesBefore), "no merge into the real index and no restore").toEqual([])
    })

    test.each([false, true])(
      "a 100 ms index lock after ref advance clears under checkout custody (authored %s)",
      async (authored) => {
        const { checkout, landAtOrigin } = remoteFixture()
        const landed = landAtOrigin("tracked.md", "# landed\n")
        const lock = join(checkout, ".git", "index.lock")
        if (authored) writeFileSync(join(checkout, "tracked.md"), "# landed\n")
        const paths = authored ? ["tracked.md"] : []
        const outcome = await projectRemoteFirstFastForward({
          repoRoot: checkout,
          to: landed,
          remote: "origin",
          ref: "refs/heads/main",
          expectedDirtyPaths: paths,
          authoredPaths: paths,
          afterRefAdvance() {
            writeFileSync(lock, "", { flag: "wx" })
            spawn(process.execPath, [
              "-e",
              "setTimeout(() => require('node:fs').unlinkSync(process.argv[1]), 100)",
              lock,
            ])
          },
        })
        expect(outcome.ok, "error" in outcome ? outcome.error : "").toBe(true)
        expect(git(checkout, "rev-parse", "HEAD")).toBe(landed)
        expect(git(checkout, "diff", "--cached", "--name-only", landed)).toBe("")
        expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# landed\n")
      },
    )

    test("a real-index merge that fails after the ref moved leaves the checkout behind, and the next projection refuses it by name (@cto test 3)", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      writeFileSync(join(checkout, "bystander.md"), "# local work\n")
      const tipBefore = git(checkout, "rev-parse", "HEAD")
      const landed = landAtOrigin("tracked.md", "# first remote landing\n")
      const indexLock = join(checkout, ".git", "index.lock")

      const outcome = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to: landed,
        remote: "origin",
        ref: "refs/heads/main",
        expectedDirtyPaths: ["bystander.md"],
        afterRefAdvance: () => writeFileSync(indexLock, ""),
      })
      rmSync(indexLock, { force: true })

      expect(outcome.ok).toBe(false)
      expect("error" in outcome ? outcome.error : "").toContain(`The ref already holds ${landed}`)
      expect(git(checkout, "rev-parse", "refs/heads/main"), "the ref moved").toBe(landed)
      // Behind, never half: the index still holds the old tip's tree exactly, with nothing staged over it.
      expect(git(checkout, "diff", "--cached", "--name-only", tipBefore)).toBe("")
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# original\n")

      const indexBefore = readFileSync(join(checkout, ".git", "index"))
      const carried = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to: landed,
        remote: "origin",
        ref: "refs/heads/main",
        expectedDirtyPaths: ["bystander.md"],
      })
      expect(carried.ok, "error" in carried ? carried.error : "").toBe(false)
      expect(carried.ok ? "" : carried.kind).toBe("dirt-unverifiable")
      expect(carried.ok ? "" : carried.error).toContain("tracked.md")
      expect(carried.ok ? "" : carried.error).toContain("Resolve the intended index state by hand")
      expect(readFileSync(join(checkout, ".git", "index")), "the index is byte-identical").toEqual(indexBefore)
      expect(git(checkout, "rev-parse", "refs/heads/main")).toBe(landed)
      expect(git(checkout, "diff", "--cached", "--name-only", tipBefore)).toBe("")
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# original\n")
      expect(worktreeDirtyPaths(checkout)).toEqual(["bystander.md", "tracked.md"])
    })

    // @failure hh #43302 (live /hh 2026-12-10 05:13:23Z, ten minutes of refused projections): the merge lost another
    // git's index.lock AFTER the authored paths were staged, over a landing that also carried a foreign commit. The
    // index then held the old tip's tree plus the authored entry: no commit's tree, so the carry refused every pass.
    test("a merge cut off after the authored stage, over a landing that skips a commit, is refused by the next projection (#43302)", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      writeFileSync(join(checkout, "bystander.md"), "# local work\n")
      landAtOrigin("skipped.md", "# a foreign landing the authored one sits on\n")
      const landed = landAtOrigin("tracked.md", "# authored landing\n")
      writeFileSync(join(checkout, "tracked.md"), "# authored landing\n")
      const indexLock = join(checkout, ".git", "index.lock")

      const outcome = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to: landed,
        remote: "origin",
        ref: "refs/heads/main",
        authoredPaths: ["tracked.md"],
        expectedDirtyPaths: ["bystander.md", "tracked.md"],
        afterAuthoredStage: () => writeFileSync(indexLock, ""),
      })
      rmSync(indexLock, { force: true })

      expect(outcome.ok).toBe(false)
      expect("error" in outcome ? outcome.error : "").toContain(`The ref already holds ${landed}`)
      expect(git(checkout, "rev-parse", "refs/heads/main"), "the ref moved").toBe(landed)
      // The live shape: the authored entry is staged, the skipped commit's path is not.
      expect(git(checkout, "diff", "--cached", "--name-only", "HEAD")).toBe("skipped.md")

      const indexBefore = readFileSync(join(checkout, ".git", "index"))
      const carried = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to: landed,
        remote: "origin",
        ref: "refs/heads/main",
        expectedDirtyPaths: ["bystander.md"],
      })
      expect(carried.ok, "error" in carried ? carried.error : "").toBe(false)
      expect(carried.ok ? "" : carried.kind).toBe("dirt-unverifiable")
      expect(carried.ok ? "" : carried.error).toContain("skipped.md")
      expect(readFileSync(join(checkout, ".git", "index")), "the index is byte-identical").toEqual(indexBefore)
      expect(git(checkout, "rev-parse", "refs/heads/main")).toBe(landed)
      expect(git(checkout, "diff", "--cached", "--name-only", "HEAD")).toBe("skipped.md")
      expect(existsSync(join(checkout, "skipped.md")), "the foreign landing never reached the worktree").toBe(false)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# authored landing\n")
      expect(worktreeDirtyPaths(checkout)).toEqual(["bystander.md", "skipped.md"])
    })

    test("a staged edit no recent ancestor holds still refuses: the #43302 carry adopts only landed history", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      const landed = landAtOrigin("tracked.md", "# first remote landing\n")
      const first = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to: landed,
        remote: "origin",
        ref: "refs/heads/main",
        expectedDirtyPaths: [],
      })
      expect(first.ok, "error" in first ? first.error : "").toBe(true)
      writeFileSync(join(checkout, "tracked.md"), "# a local edit someone staged\n")
      git(checkout, "add", "tracked.md")
      const indexBefore = git(checkout, "ls-files", "-s", "tracked.md")

      const again = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to: landed,
        remote: "origin",
        ref: "refs/heads/main",
        expectedDirtyPaths: [],
      })
      expect(again.ok).toBe(false)
      expect(git(checkout, "ls-files", "-s", "tracked.md"), "the staged edit is kept").toBe(indexBefore)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# a local edit someone staged\n")
    })
  })

  // hh #42693 (@cto 444b9bad nit): the rollback gives a matching path its bytes back as Git would check them out: the
  // file mode from the landing's tree, and a conversion attribute applied, never the raw blob through writeFileSync.
  describe("#42693: a refused ref advance restores matching paths as Git checks them out", () => {
    async function refusedWith(prepare: (checkout: string) => string): Promise<{ checkout: string; path: string }> {
      const { checkout, landAtOrigin } = remoteFixture()
      const path = prepare(checkout)
      const landed = landAtOrigin(
        path,
        readFileSync(join(checkout, path), "utf8").replace(/\r\n/gu, "\n"),
        statSync(join(checkout, path)).mode & 0o777,
      )
      const lock = join(checkout, ".git", "refs", "heads", "main.lock")
      const outcome = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to: landed,
        remote: "origin",
        ref: "refs/heads/main",
        expectedDirtyPaths: worktreeDirtyPaths(checkout),
        beforeRefAdvance: () => writeFileSync(lock, ""),
      })
      rmSync(lock, { force: true })
      expect(outcome.kind, JSON.stringify(outcome)).toBe("ref-advance-refused")
      expect(git(checkout, "diff", "--cached", "--name-only", "HEAD")).toBe("")
      return { checkout, path }
    }

    test("an executable path comes back executable", async () => {
      const { checkout, path } = await refusedWith((checkout) => {
        writeFileSync(join(checkout, "tool.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 })
        return "tool.sh"
      })
      expect(statSync(join(checkout, path)).mode & 0o111).not.toBe(0)
    })

    test("a path under eol=crlf comes back with CRLF, as checkout writes it", async () => {
      const { checkout, path } = await refusedWith((checkout) => {
        writeFileSync(join(checkout, ".gitattributes"), "*.txt eol=crlf\n")
        git(checkout, "add", ".gitattributes")
        git(checkout, "commit", "-qm", "eol attribute")
        git(checkout, "push", "-q", "origin", "main")
        writeFileSync(join(checkout, "note.txt"), "one\r\ntwo\r\n")
        return "note.txt"
      })
      expect(readFileSync(join(checkout, path), "utf8")).toBe("one\r\ntwo\r\n")
    })
  })

  describe("CLI project exit codes", () => {
    test("exit 0 when checkout is already current", async () => {
      const { checkout } = remoteFixture()
      const tip = git(checkout, "rev-parse", "HEAD")
      const result = await runCli(["project", checkout])
      expect(result.code).toBe(0)
      expect(result.stdout).toContain("kind=already-current")
      expect(result.stdout).toContain(`local=${tip} to=${tip}`)
    })

    test("exit 1 when remote fetch fails", async () => {
      const { checkout, bare } = remoteFixture()
      rmSync(bare, { recursive: true, force: true })
      const result = await runCli(["project", checkout])
      expect(result.code).toBe(1)
      expect(result.stderr).toContain("fetch-failed")
    })

    test("exit 1 when checkout is on wrong branch", async () => {
      const { checkout } = remoteFixture()
      git(checkout, "checkout", "-qb", "other")
      const result = await runCli(["project", checkout])
      expect(result.code).toBe(1)
      expect(result.stderr).toContain("wrong-branch")
    })

    test("exit 2 on usage error (missing path)", async () => {
      const result = await runCli(["project"])
      expect(result.code).toBe(2)
      expect(result.stderr).toContain("missing <path>")
    })

    test("exit 2 on unknown flag", async () => {
      const { checkout } = remoteFixture()
      const result = await runCli(["project", checkout, "--bad-flag"])
      expect(result.code).toBe(2)
      expect(result.stderr).toContain("unrecognized flag")
    })

    test("exit 4 with worktree-update-refused when uncommitted local changes collide with incoming remote commit", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      writeFileSync(join(checkout, "tracked.md"), "# conflicting local dirt\n")
      landAtOrigin("tracked.md", "# incoming remote landing\n")

      const result = await runCli(["project", checkout])
      expect(result.code).toBe(4)
      expect(result.stderr).toContain("kind=worktree-update-refused")
    })

    // 39567: a checkout whose branch lags the rail can hold, at a tracked path, the blob an INTERMEDIATE commit of
    // this same projection introduced there. That is a stale rendering of the rail, not a local edit: refusing it
    // froze every later landing on the same path until a daemon restart.
    test("a landed intermediate blob left in the worktree does not refuse the projection (39567)", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      landAtOrigin("tracked.md", "# intermediate landing\n")
      writeFileSync(join(checkout, "tracked.md"), "# intermediate landing\n")
      const tip = landAtOrigin("tracked.md", "# later landing\n")

      const result = await runCli(["project", checkout])
      expect(result.code).toBe(0)
      expect(result.stdout).toContain("kind=synchronized")
      expect(result.stderr).toContain("restored stale rendering of tracked.md")
      expect(git(checkout, "rev-parse", "HEAD")).toBe(tip)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# later landing\n")
      expect(worktreeDirtyPaths(checkout)).toEqual([])
    })

    // 39567: the create shape - the path is not in the lagging HEAD at all, so the landed blob sits there as an
    // untracked file and read-tree refuses "untracked working tree file would be overwritten".
    test("an untracked file holding a landed blob the rail has moved past is replaced, not refused (39567)", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      landAtOrigin("note.md", "# note\nv1\n")
      writeFileSync(join(checkout, "note.md"), "# note\nv1\n")
      const tip = landAtOrigin("note.md", "# note\nv1\nv2\n")

      const result = await runCli(["project", checkout])
      expect(result.code).toBe(0)
      expect(git(checkout, "rev-parse", "HEAD")).toBe(tip)
      expect(readFileSync(join(checkout, "note.md"), "utf8")).toBe("# note\nv1\nv2\n")
      expect(worktreeDirtyPaths(checkout)).toEqual([])
    })

    // The guard: content that is no landed blob of the path is a genuine local edit and still refuses, preserved.
    test("a genuine local edit that is no landed blob still refuses and is preserved (39567)", async () => {
      const { checkout, landAtOrigin } = remoteFixture()
      landAtOrigin("tracked.md", "# intermediate landing\n")
      writeFileSync(join(checkout, "tracked.md"), "# a draft nobody committed\n")
      const head = git(checkout, "rev-parse", "HEAD")
      landAtOrigin("tracked.md", "# later landing\n")

      const result = await runCli(["project", checkout])
      expect(result.code).toBe(4)
      expect(result.stderr).toContain("kind=worktree-update-refused")
      expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# a draft nobody committed\n")
    })

    test("exit 2 on malformed or non-positive --timeout", async () => {
      const { checkout } = remoteFixture()
      const resAlpha = await runCli(["project", checkout, "--timeout", "abc"])
      expect(resAlpha.code).toBe(2)
      expect(resAlpha.stderr).toContain("--timeout must be a positive integer")

      const resZero = await runCli(["project", checkout, "--timeout", "0"])
      expect(resZero.code).toBe(2)
      expect(resZero.stderr).toContain("--timeout must be a positive integer")

      const resNeg = await runCli(["project", checkout, "--timeout", "-10"])
      expect(resNeg.code).toBe(2)
      expect(resNeg.stderr).toContain("--timeout must be a positive integer")
    })
  })

  describe("Fresh-process CLI load (owed receipt 7)", () => {
    test("fresh process gitomic project exits 0 on current checkout", () => {
      const { checkout } = remoteFixture()
      const tip = git(checkout, "rev-parse", "HEAD")
      const result = runCliSubprocess(["project", checkout])
      expect(result.code).toBe(0)
      expect(result.stdout).toContain("kind=already-current")
      expect(result.stdout).toContain(`local=${tip} to=${tip}`)
    })

    test("fresh process gitomic apply --checkout projects successfully", () => {
      const { checkout } = remoteFixture()
      const tempFile = join(tmpdir(), `apply-fresh-${Date.now()}.txt`)
      writeFileSync(tempFile, "# fresh process write\n")

      const result = runCliSubprocess([
        "apply",
        `${checkout}#main`,
        "-m",
        "commit from fresh process apply",
        "--checkout",
        checkout,
        "--json",
        "put",
        "fresh.md",
        tempFile,
        "--create",
      ])

      rmSync(tempFile, { force: true })
      expect(result.code).toBe(0)
      const receipt = JSON.parse(result.stdout.trim()) as { oid: string; projection: string }
      expect(receipt.oid).toMatch(/^[0-9a-f]{40}$/u)
      expect(receipt.projection).toBe("synchronized")
      expect(readFileSync(join(checkout, "fresh.md"), "utf8")).toBe("# fresh process write\n")
    })
  })

  // 25350 S3 (@cto 7473e4ec): a write authored IN the checkout lands the files the caller already wrote, so the
  // projection must stage exactly those paths — after proving they are the landing — and never write one.
  describe("authoredPaths: the checkout's content IS the landing", () => {
    /** Land `files` at origin from a fresh clone; a null content removes the path. Returns the landed commit. */
    function landFiles(bare: string, root: string, name: string, files: Record<string, string | null>): string {
      git(root, "clone", "-q", bare, name)
      const lander = join(root, name)
      git(lander, "config", "user.email", "lander@example.invalid")
      git(lander, "config", "user.name", "Lander")
      for (const [path, content] of Object.entries(files)) {
        if (content === null) git(lander, "rm", "-q", path)
        else {
          writeFileSync(join(lander, path), content)
          git(lander, "add", path)
        }
      }
      git(lander, "commit", "-qm", `land ${Object.keys(files).join(" ")}`)
      git(lander, "push", "-q", "origin", "main")
      return git(lander, "rev-parse", "HEAD")
    }
    const indexHolds = (checkout: string, commit: string): boolean =>
      gitOutcomeForTest(checkout, ["diff-index", "--cached", "--quiet", commit, "--"]).status === 0

    test("a clean landing of an authored put and rm ends clean, with the index at the landing's tree", async () => {
      const { root, bare, checkout } = remoteFixture()
      // Authored checkout bytes may differ from Git's clean-filtered blob (CRLF or LFS).
      git(checkout, "config", "core.autocrlf", "false")
      writeFileSync(join(checkout, ".gitattributes"), "*.md text eol=lf\n")
      git(checkout, "add", ".gitattributes")
      git(checkout, "commit", "-qm", "tracked clean filter")
      git(checkout, "push", "-q", "origin", "main")
      writeFileSync(join(checkout, "tracked.md"), "# authored\r\n")
      rmSync(join(checkout, "bystander.md"))
      const expectedDirtyPaths = worktreeDirtyPaths(checkout)
      const to = landFiles(bare, root, "author", { "tracked.md": "# authored\n", "bystander.md": null })

      const outcome = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to,
        ref: "refs/heads/main",
        remote: "origin",
        expectedDirtyPaths,
        authoredPaths: ["tracked.md", "bystander.md"],
      })

      expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, kind: "synchronized", dirtyPaths: [] })
      expect(git(checkout, "rev-parse", "HEAD")).toBe(to)
      expect(indexHolds(checkout, to)).toBe(true)
      expect(worktreeDirtyPaths(checkout)).toEqual([])
    })

    test("a path the landing turns from a file into a directory projects clean: EISDIR is the same swap", async () => {
      const { root, bare, checkout } = remoteFixture()
      // base: ".km" is a FILE
      writeFileSync(join(checkout, ".km"), "trap\n")
      git(checkout, "add", ".km")
      git(checkout, "commit", "-qm", "base km file")
      git(checkout, "push", "-q", "origin", "main")

      // the checkout already holds the landing's shape: ".km" is a DIRECTORY
      rmSync(join(checkout, ".km"), { force: true })
      mkdirSync(join(checkout, ".km"))
      writeFileSync(join(checkout, ".km/config.yaml"), "trap\n")
      const expectedDirtyPaths = worktreeDirtyPaths(checkout)

      git(root, "clone", "-q", bare, "swapper2")
      const swapper = join(root, "swapper2")
      git(swapper, "config", "user.email", "swapper@example.invalid")
      git(swapper, "config", "user.name", "Swapper")
      rmSync(join(swapper, ".km"), { force: true })
      mkdirSync(join(swapper, ".km"))
      writeFileSync(join(swapper, ".km/config.yaml"), "trap\n")
      git(swapper, "add", ".km")
      git(swapper, "commit", "-qm", "swap km file to dir")
      git(swapper, "push", "-q", "origin", "main")
      const to = git(swapper, "rev-parse", "HEAD")

      const outcome = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to,
        ref: "refs/heads/main",
        remote: "origin",
        expectedDirtyPaths,
        authoredPaths: [".km", ".km/config.yaml"],
      })

      expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, kind: "synchronized", dirtyPaths: [] })
      expect(git(checkout, "rev-parse", "HEAD")).toBe(to)
      expect(indexHolds(checkout, to)).toBe(true)
      expect(worktreeDirtyPaths(checkout)).toEqual([])
    })

    test("a landing that also carries another writer's path (a CAS retry) ends clean at the landing's tree", async () => {
      const { root, bare, checkout } = remoteFixture()
      writeFileSync(join(checkout, "tracked.md"), "# authored\n")
      const expectedDirtyPaths = worktreeDirtyPaths(checkout)
      landFiles(bare, root, "peer", { "bystander.md": "# the peer's write\n" })
      const to = landFiles(bare, root, "author", { "tracked.md": "# authored\n" })

      const outcome = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to,
        ref: "refs/heads/main",
        remote: "origin",
        expectedDirtyPaths,
        authoredPaths: ["tracked.md"],
      })

      expect(outcome).toMatchObject({ ok: true, kind: "synchronized", dirtyPaths: [] })
      expect(indexHolds(checkout, to)).toBe(true)
      expect(readFileSync(join(checkout, "bystander.md"), "utf8")).toBe("# the peer's write\n")
      expect(worktreeDirtyPaths(checkout)).toEqual([])
    })

    test("a checkout path that disagrees with the landing refuses with both oids, staging nothing", async () => {
      const { root, bare, checkout } = remoteFixture()
      const before = git(checkout, "rev-parse", "HEAD")
      writeFileSync(join(checkout, "tracked.md"), "# what the checkout holds\n")
      const expectedDirtyPaths = worktreeDirtyPaths(checkout)
      const to = landFiles(bare, root, "author", { "tracked.md": "# what landed\n" })

      const outcome = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to,
        ref: "refs/heads/main",
        remote: "origin",
        expectedDirtyPaths,
        authoredPaths: ["tracked.md"],
      })

      expect(outcome).toMatchObject({
        ok: false,
        kind: "authored-mismatch",
        path: "tracked.md",
        checkoutOid: git(checkout, "hash-object", "tracked.md"),
        landedOid: git(checkout, "rev-parse", `${to}:tracked.md`),
      })
      expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
      expect(indexHolds(checkout, before)).toBe(true)
      expect(readFileSync(join(checkout, "tracked.md"), "utf8")).toBe("# what the checkout holds\n")
    })

    test("an authored path the landing did not change refuses, naming it, staging nothing", async () => {
      const { root, bare, checkout } = remoteFixture()
      const before = git(checkout, "rev-parse", "HEAD")
      writeFileSync(join(checkout, "tracked.md"), "# authored\n")
      const expectedDirtyPaths = worktreeDirtyPaths(checkout)
      const to = landFiles(bare, root, "author", { "tracked.md": "# authored\n" })

      const outcome = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to,
        ref: "refs/heads/main",
        remote: "origin",
        expectedDirtyPaths,
        authoredPaths: ["tracked.md", "bystander.md"],
      })

      expect(outcome).toMatchObject({ ok: false, kind: "authored-mismatch", path: "bystander.md" })
      expect(outcome.ok ? "" : outcome.error).toContain("the landing did not change that path")
      expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
      expect(indexHolds(checkout, before)).toBe(true)
    })

    test("a path the landing turns from a directory into a file projects clean: ENOTDIR is absence, not dirt", async () => {
      const { root, bare, checkout } = remoteFixture()
      // base: ".km" is a directory holding config.yaml
      mkdirSync(join(checkout, ".km"))
      writeFileSync(join(checkout, ".km/config.yaml"), "base\n")
      git(checkout, "add", ".km/config.yaml")
      git(checkout, "commit", "-qm", "base km dir")
      git(checkout, "push", "-q", "origin", "main")

      // the checkout already holds the landing's shape: ".km" is a FILE, so ".km/config.yaml" cannot exist
      rmSync(join(checkout, ".km"), { recursive: true })
      writeFileSync(join(checkout, ".km"), "trap\n")
      const expectedDirtyPaths = worktreeDirtyPaths(checkout)

      // the landing performs the same directory -> file swap
      git(root, "clone", "-q", bare, "swapper")
      const swapper = join(root, "swapper")
      git(swapper, "config", "user.email", "swapper@example.invalid")
      git(swapper, "config", "user.name", "Swapper")
      git(swapper, "rm", "-q", ".km/config.yaml")
      rmSync(join(swapper, ".km"), { recursive: true, force: true })
      writeFileSync(join(swapper, ".km"), "trap\n")
      git(swapper, "add", ".km")
      git(swapper, "commit", "-qm", "swap km dir to file")
      git(swapper, "push", "-q", "origin", "main")
      const to = git(swapper, "rev-parse", "HEAD")

      const outcome = await projectRemoteFirstFastForward({
        repoRoot: checkout,
        to,
        ref: "refs/heads/main",
        remote: "origin",
        expectedDirtyPaths,
        authoredPaths: [".km", ".km/config.yaml"],
      })

      expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, kind: "synchronized", dirtyPaths: [] })
      expect(git(checkout, "rev-parse", "HEAD")).toBe(to)
      expect(indexHolds(checkout, to)).toBe(true)
      expect(worktreeDirtyPaths(checkout)).toEqual([])
    })

    test("synchronizeCheckoutToCommit stages the authored paths of an object-side landing and ends clean", () => {
      const { root, bare, checkout } = remoteFixture()
      const from = git(checkout, "rev-parse", "HEAD")
      writeFileSync(join(checkout, "tracked.md"), "# authored\n")
      const expectedDirtyPaths = worktreeDirtyPaths(checkout)
      const to = landFiles(bare, root, "author", { "tracked.md": "# authored\n" })
      git(checkout, "fetch", "-q", "origin")
      git(checkout, "update-ref", "refs/heads/main", to, from)

      const outcome = synchronizeCheckoutToCommit({
        repoRoot: checkout,
        from,
        to,
        ref: "refs/heads/main",
        expectedDirtyPaths,
        authoredPaths: ["tracked.md"],
      })

      expect(outcome).toMatchObject({ ok: true, kind: "synchronized", dirtyPaths: [] })
      expect(indexHolds(checkout, to)).toBe(true)
    })
  })
})
