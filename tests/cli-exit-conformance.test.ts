// @failure A stale write or a gate refusal could exit with a code that also means something else, print a receipt, or
// move the ref on one backend or address kind while the others refuse cleanly — so a seat scripting the door would
// read a refusal as a landing (or the reverse) depending on where the repository lives.
// @level l2
// @consumer 24168 slice A: STATE writers branch on exit 3 (re-read and retry) versus 4 (fix the content), through a
// remote address as well as a local one; A3's projector reads the same table

import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { main } from "../src/bin.js"
import {
  CANDIDATE_CONFIG,
  createShellBackend,
  open,
  PublicationRejected,
  readRepositoryDeclaration,
  trustDeclaration,
  type GitomicBackend,
} from "../src/index.js"
import { createIsoBackend } from "../src/iso.js"
import { createBareRepo, git, gitWithInput } from "./helpers/git.js"

type Target = {
  readonly name: string
  /** The backend the CLI is handed; `undefined` runs the real address path (a URL opens a remote). */
  readonly backend: GitomicBackend | undefined
  readonly address: (repo: string) => string
}

const targets: readonly Target[] = [
  { name: "a local path on shell", backend: createShellBackend(), address: (repo) => `${repo}#main` },
  { name: "a local path on iso", backend: createIsoBackend(), address: (repo) => `${repo}#main` },
  { name: "a file URL (remote)", backend: undefined, address: (repo) => `${pathToFileURL(repo).href}#main` },
]

let work: string
let fixture: { repo: string; cleanup(): Promise<void> }

beforeEach(async () => {
  // A runner carrying GITOMIC_CACHE_DIR (hh's timers do) must not move URL rows onto its kept copy (hh 25615).
  vi.stubEnv("GITOMIC_CACHE_DIR", "")
  work = await mkdtemp(join(tmpdir(), "gitomic-exit-conformance-"))
  // A URL address's trust lives in the caller's global git config: point it at a scratch file, never the real one.
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(work, "global-gitconfig"))
  fixture = await createBareRepo()
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await fixture.cleanup()
  await rm(work, { recursive: true, force: true })
})

async function file(name: string, content: string): Promise<string> {
  const path = join(work, name)
  await writeFile(path, content, "utf8")
  return path
}

async function cli(target: Target, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = []
  const err: string[] = []
  async function* emptyStdin(): AsyncGenerator<string> {}
  const code = await main(args, {
    ...(target.backend === undefined ? {} : { backend: target.backend }),
    stdin: emptyStdin(),
    stdout: { write: (chunk: string) => void out.push(chunk) },
    stderr: { write: (chunk: string) => void err.push(chunk) },
  })
  return { code, stdout: out.join(""), stderr: err.join("") }
}

const tip = async () => ({
  ref: await git(fixture.repo, "rev-parse", "main"),
  tree: await git(fixture.repo, "rev-parse", "main^{tree}"),
})

describe.each(targets)("the CLI exit contract on $name", (target) => {
  test("a stale --expect exits 3 with facts only, prints no receipt, and leaves the ref and tree unchanged", async () => {
    const address = target.address(fixture.repo)
    const seeded = await cli(target, [
      "write",
      address,
      "-m",
      "seed",
      "--create",
      "a.md",
      `a.md=${await file("one.md", "one\n")}`,
    ])
    expect(seeded.code).toBe(0)
    const original = await gitWithInput(fixture.repo, "one\n", "hash-object", "--stdin")
    const replaced = await cli(target, [
      "write",
      address,
      "-m",
      "fresh edit",
      "--expect",
      `a.md=${original}`,
      `a.md=${await file("two.md", "two\n")}`,
    ])
    expect(replaced.code).toBe(0)
    const before = await tip()

    // The witness: this edit was authored against the ORIGINAL blob, which the fresh edit replaced.
    const stale = await cli(target, [
      "write",
      address,
      "-m",
      "stale edit",
      "--expect",
      `a.md=${original}`,
      `a.md=${await file("three.md", "three\n")}`,
    ])
    expect(stale.code).toBe(3)
    expect(stale.stdout).toBe("")
    expect(stale.stderr).toContain("kind=put")
    expect(stale.stderr).toContain(`expected=${original}`)
    expect(await tip()).toEqual(before)
    expect(await git(fixture.repo, "show", "main:a.md")).toBe("two")
  })

  test("a gate refusal through apply exits 4 with the machine line, prints no receipt, and the ref does not move", async () => {
    const check = join(work, "check.sh")
    await writeFile(check, '#!/bin/sh\necho "a.md: refused by the gate"\nexit 1\n', "utf8")
    await chmod(check, 0o755)
    const declarer = await open({ repo: fixture.repo, ref: "main", writer: "declare", backend: createShellBackend() })
    const gate = await declarer.transact(
      async (map) => map.set(CANDIDATE_CONFIG, `[candidate]\n\tcheck = ${check}\n`),
      "gate",
    )
    // Trust it where this target's writes read trust: the repository's config for a path, global for a URL (25325).
    const url = target.backend === undefined ? target.address(fixture.repo).replace(/#main$/u, "") : undefined
    const declaration = await readRepositoryDeclaration(fixture.repo, gate.oid)
    await trustDeclaration({ repo: fixture.repo, ...(url === undefined ? {} : { url }) }, declaration?.blob ?? "")
    const before = await tip()

    const refused = await cli(target, [
      "apply",
      target.address(fixture.repo),
      "-m",
      "refused",
      "put",
      "a.md",
      await file("a.md", "a\n"),
      "--create",
    ])
    expect(refused.code).toBe(4)
    expect(refused.stdout).toBe("")
    expect(refused.stderr).toContain(`code=candidate-refused base=${before.ref} reasons=["a.md: refused by the gate"]`)
    expect(await tip()).toEqual(before)
  })

  test("replace exits 3 on text-unique failure with facts only, prints no receipt, and leaves ref unchanged", async () => {
    const address = target.address(fixture.repo)
    const seeded = await cli(target, [
      "apply",
      address,
      "-m",
      "seed",
      "put",
      "a.md",
      await file("a-seed.md", "row 1\nrow 2\n"),
      "--create",
    ])
    expect(seeded.code).toBe(0)
    const before = await tip()

    const refused = await cli(target, [
      "apply",
      address,
      "-m",
      "replace absent",
      "replace",
      "a.md",
      await file("old-absent.md", "absent row\n"),
      await file("new.md", "new row\n"),
    ])
    expect(refused.code).toBe(3)
    expect(refused.stdout).toBe("")
    expect(refused.stderr).toContain("kind=replace")
    expect(refused.stderr).toContain("precondition=text-unique")
    expect(refused.stderr).toContain("expected 1 occurrence of old text")
    expect(refused.stderr).toContain("expected=1")
    expect(refused.stderr).toContain("actual=0")
    expect(await tip()).toEqual(before)
  })

  test("append onto an absent path exits 3 with facts only, prints no receipt, and the ref does not move", async () => {
    const address = target.address(fixture.repo)
    const before = await tip()

    const refused = await cli(target, [
      "apply",
      address,
      "-m",
      "append mistyped path",
      "append",
      "@hh/tooling/mistyped.md",
      await file("payload.md", "x\n"),
    ])
    expect(refused.code).toBe(3)
    expect(refused.stdout).toBe("")
    expect(refused.stderr).toContain("kind=append")
    expect(refused.stderr).toContain("precondition=blob-present")
    expect(refused.stderr).toContain("path=@hh/tooling/mistyped.md")
    expect(refused.stderr).toContain("expected=present")
    expect(refused.stderr).toContain("actual=absent")
    expect(await tip()).toEqual(before)
  })

  test("a put onto a relative-only path exits 2, prints no receipt, and the ref does not move", async () => {
    const declarer = await open({ repo: fixture.repo, ref: "main", writer: "declare", backend: createShellBackend() })
    const gate = await declarer.transact(async (map) => {
      map.set(CANDIDATE_CONFIG, "[edits]\nrelative-only = protected.md\n")
      map.set("protected.md", "initial line\n")
    }, "gate")
    const url = target.backend === undefined ? target.address(fixture.repo).replace(/#main$/u, "") : undefined
    const declaration = await readRepositoryDeclaration(fixture.repo, gate.oid)
    await trustDeclaration({ repo: fixture.repo, ...(url === undefined ? {} : { url }) }, declaration?.blob ?? "")
    const before = await tip()

    const address = target.address(fixture.repo)
    const refused = await cli(target, [
      "apply",
      address,
      "--base",
      gate.oid,
      "-m",
      "clobber protected",
      "put",
      "protected.md",
      await file("clobber.md", "clobber\n"),
    ])
    expect(refused.code).toBe(2)
    expect(refused.stdout).toBe("")
    expect(refused.stderr).toContain("gitomic: protected.md is declared relative-only in .gitomic.conf")
    expect(refused.stderr).toContain("put, put-bytes, rm, and mv are refused; use 'replace' or 'append'")
    expect(await tip()).toEqual(before)
  })

  test("replace with empty old text exits 2 as usage error", async () => {
    const address = target.address(fixture.repo)
    const before = await tip()
    const result = await cli(target, [
      "apply",
      address,
      "-m",
      "empty old",
      "replace",
      "a.md",
      await file("empty.md", ""),
      await file("new.md", "something\n"),
    ])
    expect(result.code).toBe(2)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("gitomic: replace old text cannot be empty")
    expect(await tip()).toEqual(before)
  })

  // #31509: a replacement file written without its trailing newline glued the next line onto the replaced one
  // (three root commits and two repairs). A replace whose old text ends a line must keep the line end.
  test("replace whose old text ends a line but whose new file does not exits 2 naming the file, and the ref does not move", async () => {
    const address = target.address(fixture.repo)
    const seeded = await cli(target, [
      "apply",
      address,
      "-m",
      "seed",
      "put",
      "a.md",
      await file("a-seed.md", "row 1\nrow 2\n"),
      "--create",
    ])
    expect(seeded.code).toBe(0)
    const before = await tip()
    const newFile = await file("new-no-eol.md", "row 1 changed")
    const result = await cli(target, [
      "apply",
      address,
      "-m",
      "glue",
      "replace",
      "a.md",
      await file("old-line.md", "row 1\n"),
      newFile,
    ])
    expect(result.code).toBe(2)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain(`gitomic: replace new text in ${newFile} does not end with a newline`)
    expect(await tip()).toEqual(before)

    const kept = await cli(target, [
      "apply",
      address,
      "-m",
      "line kept",
      "replace",
      "a.md",
      await file("old-line-2.md", "row 1\n"),
      await file("new-eol.md", "row 1 changed\n"),
    ])
    expect(kept.code).toBe(0)
  })

  test("two stdin '-' operands in one apply exit 2 as usage error", async () => {
    const address = target.address(fixture.repo)
    const before = await tip()
    const result = await cli(target, [
      "apply",
      address,
      "-m",
      "two stdin",
      "put",
      "a.md",
      "-",
      "--create",
      "append",
      "b.md",
      "-",
    ])
    expect(result.code).toBe(2)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("gitomic: apply: stdin ('-') may only be used once in one apply invocation")
    expect(await tip()).toEqual(before)
  })
})

/**
 * @failure Publication failures must not print a landing receipt or become a contention exit code.
 * @level l2
 * @consumer CLI apply callers handling a known rejection versus an unknown publication
 * @testonly none: existing CLI backend injection, real repository fixture and public apply entry.
 */
test.each(["rejected", "unknown"])("apply exits 1 and reports a %s publication without a receipt", async (kind) => {
  const shell = createShellBackend()
  const target: Target = {
    name: "publication failure",
    address: (repo) => `${repo}#main`,
    backend: {
      ...shell,
      async compareAndSwap(_repo, ref, next, expected) {
        if (kind === "rejected") {
          throw new PublicationRejected(
            [{ ref, oid: next, expect: expected }],
            ["[remote rejected] (failed)"],
            "remote unpack failed: index-pack failed",
          )
        }
        throw new Error("publication connection lost")
      },
    },
  }
  const before = await tip()
  const result = await cli(target, [
    "apply",
    target.address(fixture.repo),
    "-m",
    "refused",
    "put",
    "a.md",
    await file("a.md", "a\n"),
    "--create",
  ])
  expect(result.code).toBe(1)
  expect(result.stdout).toBe("")
  expect(result.stderr).toMatch(kind === "rejected" ? /did not land.*nothing was retried/ : /publication.*unknown/i)
  expect(result.stderr).not.toMatch(/\n\s+at /)
  expect(await tip()).toEqual(before)
})

/**
 * @failure On an unknown push outcome, `gitomic apply` already reads the ref back into `PublicationUnknown.verified`
 * and `attempt.observed`, but omitted those facts from CLI stderr (#44116).
 * @level l2
 * @consumer CLI apply callers deciding whether a timed-out push landed or another writer moved the ref
 * @testonly none: existing CLI backend injection, real repository fixture and public apply entry.
 */
describe("apply reports PublicationUnknown readback facts on stderr (#44116)", () => {
  test("reports verified=no-receipt with observed===expected when ref tip is unchanged", async () => {
    const shell = createShellBackend()
    let candidateOid = ""
    const target: Target = {
      name: "unknown-unchanged",
      address: (repo) => `${repo}#main`,
      backend: {
        ...shell,
        async compareAndSwap(_repo, _ref, next) {
          candidateOid = next
          throw new Error("git push timed out")
        },
      },
    }
    const before = await tip()
    const result = await cli(target, [
      "apply",
      target.address(fixture.repo),
      "-m",
      "timed out push",
      "put",
      "a.md",
      await file("a.md", "a\n"),
      "--create",
    ])
    expect(result.code).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("transaction absent as of readback")
    expect(result.stderr).toContain("unchanged from expected")
    expect(result.stderr).toContain(
      `verified=no-receipt observed=${before.ref} expected=${before.ref} candidate=${candidateOid} base=${before.ref}`,
    )
    expect(result.stderr).toContain("git push timed out")
  })

  test("reports verified=no-receipt with observed!==expected when another writer advanced the ref", async () => {
    const shell = createShellBackend()
    const before = await tip()
    let candidateOid = ""
    let winnerOid = ""
    const target: Target = {
      name: "unknown-advanced",
      address: (repo) => `${repo}#main`,
      backend: {
        ...shell,
        async compareAndSwap(repo, _ref, next) {
          candidateOid = next
          // Simulate another writer landing on the ref while our push timed out.
          const other = await open({ repo, ref: "main", writer: "other", backend: shell })
          const landed = await other.transact(async (map) => map.set("other.md", "winner\n"), "competing write")
          winnerOid = landed.oid
          throw new Error("git push timed out")
        },
      },
    }
    const result = await cli(target, [
      "apply",
      target.address(fixture.repo),
      "-m",
      "timed out push",
      "put",
      "a.md",
      await file("a.md", "a\n"),
      "--create",
    ])
    expect(result.code).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("transaction absent as of readback")
    expect(result.stderr).toContain(`advanced from expected ${before.ref} by another writer`)
    expect(result.stderr).toContain(
      `verified=no-receipt observed=${winnerOid} expected=${before.ref} candidate=${candidateOid} base=${before.ref}`,
    )
  })

  test("reports verified=unverified and names the readback failure when post-unknown refresh fails", async () => {
    const shell = createShellBackend()
    let candidateOid = ""
    let casCalled = false
    const target: Target = {
      name: "unknown-unverified",
      address: (repo) => `${repo}#main`,
      backend: {
        ...shell,
        async head(repo, ref) {
          if (casCalled) throw new Error("readback connection refused")
          return shell.head(repo, ref)
        },
        async compareAndSwap(_repo, _ref, next) {
          casCalled = true
          candidateOid = next
          throw new Error("git push timed out")
        },
      },
    }
    const before = await tip()
    const result = await cli(target, [
      "apply",
      target.address(fixture.repo),
      "-m",
      "timed out push",
      "put",
      "a.md",
      await file("a.md", "a\n"),
      "--create",
    ])
    expect(result.code).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("Ref readback failed: readback connection refused")
    expect(result.stderr).toContain(
      `verified=unverified expected=${before.ref} candidate=${candidateOid} base=${before.ref}`,
    )
    expect(result.stderr).not.toContain("observed=")
  })
})
