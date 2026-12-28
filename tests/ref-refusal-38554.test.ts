// @failure A ref the store cannot resolve is refused with Git's bare "Needed a single revision", naming neither the repository, nor one ref the store holds, nor the form that works, so a caller guesses at HEAD or a commit sha.
// @level l1
// @consumer any seat addressing <repo>#<ref>, which reads a shorthand as refs/heads/<name> and nothing else as a revision

import { describe, expect, test } from "vitest"

import { createShellBackend, openReader } from "../src/index.js"
import { createBareRepo, git, gitWithInput } from "./helpers/git.js"

describe("a refused ref names the repository, a ref it holds, and the form that works (38554)", () => {
  test("a full name the store does not hold is refused with the refs it does hold", async () => {
    const fixture = await createBareRepo()
    try {
      const shell = createShellBackend()
      const message = await shell.head(fixture.repo, "refs/heads/absent-branch").then(
        () => {
          throw new Error("expected the lookup to be refused")
        },
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      )
      expect(message).toContain('ref "refs/heads/absent-branch" does not resolve in')
      expect(message).toContain(fixture.repo)
      expect(message).toContain("refs/heads/main")
      expect(message).toMatch(/<repo>#<ref>/)
      expect(message).toContain("HEAD and a bare commit sha are revisions, not refs")
      expect(message).toContain("Cause: no exact ref of that name")
    } finally {
      await fixture.cleanup()
    }
  })

  test("only a branch satisfies a bare branch name", async () => {
    const { repo, initial, cleanup } = await createBareRepo()
    try {
      const tag = "refs/tags/refs/heads/release"
      await git(repo, "update-ref", tag, initial)
      expect(await (await openReader({ repo, ref: tag })).head()).toBe(initial)
      await expect(openReader({ repo, ref: "release" })).rejects.toThrow('ref "refs/heads/release" does not resolve')
      const shell = createShellBackend()
      await git(repo, "update-ref", "refs/tags/release", initial)
      const blob = await gitWithInput(repo, "one", "hash-object", "-w", "--stdin")
      const tree = await gitWithInput(repo, `100644 blob ${blob}\tfile\n`, "mktree")
      const tip = await git(repo, "commit-tree", tree, "-p", initial, "-m", "release")
      for (const ref of ["release", "HEAD", initial, `${tip}:file`]) {
        await expect(shell.head(repo, ref)).rejects.toThrow("no exact ref of that name")
      }
      await git(repo, "update-ref", "refs/heads/release", tip)
      expect(await shell.head(repo, "release")).toBe(tip)
    } finally {
      await cleanup()
    }
  })

  test("a description of a commit must itself name an existing branch", async () => {
    const { repo, initial, cleanup } = await createBareRepo()
    try {
      const ref = `other-1-g${initial}`
      await expect(openReader({ repo, ref })).rejects.toThrow(`ref "refs/heads/${ref}" does not resolve`)
      await git(repo, "update-ref", `refs/heads/${ref}`, initial)
      expect(await (await openReader({ repo, ref })).head()).toBe(initial)
    } finally {
      await cleanup()
    }
  })

  test("a resolvable ref still resolves, unchanged", async () => {
    const fixture = await createBareRepo()
    try {
      const shell = createShellBackend()
      expect(await shell.head(fixture.repo, "refs/heads/main")).toBe(fixture.initial)
    } finally {
      await fixture.cleanup()
    }
  })
})
