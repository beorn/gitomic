// @failure The CLI could read a stale value, silently corrupt binary/invalid-UTF-8 content, apply a refused write anyway, ignore a --expect naming the wrong thing, or swallow a bad invocation instead of failing loudly with a distinct exit code.
// @level l1
// @consumer file-level-door CLI users — any agent or script reading and writing one repo by address, with no checkout
/**
 * @reach fs-walk <fixture-only: CLI filesystem reads use temporary repositories>
 */

import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import childProcess, { execFile } from "node:child_process"
import fs from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { logGlobMatches, main, VERBS } from "../src/bin.js"
import { objectOid } from "../src/git-object.js"
import { createShellBackend, open, openReader, type CommitMeta, type GitomicBackend } from "../src/index.js"
import { createMemBackend } from "../src/mem.js"
import { createBareRepo, git, gitWithInput } from "./helpers/git.js"

/** Point TMPDIR at a fresh directory until the returned restore runs, which also removes it. */
async function ownTmpdir(): Promise<() => Promise<void>> {
  const scratch = await mkdtemp(join(tmpdir(), "gitomic-cli-tmpdir-"))
  const saved = process.env.TMPDIR
  process.env.TMPDIR = scratch
  return async () => {
    if (saved === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = saved
    await rm(scratch, { recursive: true, force: true })
  }
}

const ADDRESS = "repo#main"

/** The blob oid of some content — independently computed, to check the CLI's own output against. */
function oidOf(content: string): string {
  return objectOid("blob", Buffer.from(content, "utf8"))
}

function capture(): { write(chunk: string): void; text(): string } {
  const chunks: string[] = []
  return {
    write(chunk: string) {
      chunks.push(chunk)
    },
    text: () => chunks.join(""),
  }
}

async function run(backend: GitomicBackend, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = capture()
  const stderr = capture()
  async function* emptyStdin(): AsyncGenerator<string> {}
  const code = await main(args, { backend, stdin: emptyStdin(), stdout, stderr })
  return { code, stdout: stdout.text(), stderr: stderr.text() }
}

// `write`'s <path>=<file> pairs read from the local filesystem, so tests need real files.
let workdir: string

beforeEach(async () => {
  workdir = await mkdtemp(join(tmpdir(), "gitomic-cli-test-"))
  // A fixed actor, so no test depends on the machine's git identity: without one, every write adds the no-author
  // note to stderr (ADR-0020's fallback, tested on its own in cli-candidate.test.ts). CI runners have none.
  vi.stubEnv("GIT_AUTHOR_NAME", "CLI Test")
  vi.stubEnv("GIT_AUTHOR_EMAIL", "cli@example.org")
  // A runner that carries GITOMIC_CACHE_DIR (hh's timers do) must not move every URL row onto its kept copy:
  // empty is unset, and the kept-copy rows pass their own directory (hh 25615, review2 76eaab55).
  vi.stubEnv("GITOMIC_CACHE_DIR", "")
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(workdir, { recursive: true, force: true })
})

async function fileWith(name: string, content: string): Promise<string> {
  const path = join(workdir, name)
  await writeFile(path, content, "utf8")
  return path
}

/** Convenience: `write` one path=content pair via a freshly written temp file, anchored at `--base` when no precondition flag is passed. */
async function writeOne(
  backend: GitomicBackend,
  path: string,
  content: string,
  extra: string[] = [],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const file = await fileWith(path.replaceAll("/", "_"), content)
  const hasAnchor = extra.includes("--base") || extra.includes("--expect") || extra.includes("--create")
  const anchor = hasAnchor ? [] : ["--base", await backend.head("repo", "refs/heads/main")]
  return run(backend, ["write", ADDRESS, "-m", `write ${path}`, ...anchor, ...extra, `${path}=${file}`])
}

describe("gitomic CLI — remote opening", () => {
  test("writes and reads from an unrelated process cwd using only a file URL", async () => {
    const fixture = await createBareRepo()
    try {
      const address = `${pathToFileURL(fixture.repo).href}#main`
      const file = await fileWith("input.md", "from a URL\n")
      const scratch = join(workdir, "owned-tmp")
      fs.mkdirSync(scratch)
      // Exercise the source CLI with its TypeScript runtime, independently of
      // whether the enclosing Vitest process runs on Node or Bun.
      const invoke = (args: string[]) =>
        promisify(execFile)("bun", [fileURLToPath(new URL("../src/bin.ts", import.meta.url)), ...args], {
          cwd: workdir,
          env: { ...process.env, TMPDIR: scratch, GIT_TERMINAL_PROMPT: "0" },
          encoding: "utf8",
        })
      const write = await invoke([
        "write",
        address,
        "-m",
        "URL write",
        "--create",
        "note.md",
        "--json",
        `note.md=${file}`,
      ])
      expect(write.stderr).toBe("")
      expect(JSON.parse(write.stdout)).toMatchObject({ oid: await git(fixture.repo, "rev-parse", "main"), retries: 0 })
      expect(await invoke(["read", address, "note.md"])).toMatchObject({ stdout: "from a URL\n", stderr: "" })
      expect(fs.readdirSync(scratch)).toEqual([])
    } finally {
      await fixture.cleanup()
    }
  })

  test("an injected backend owns even URL-shaped repository names", async () => {
    const backend = createMemBackend()
    const address = "file:///must-not-be-cloned#main"
    const store = await open({ repo: "file:///must-not-be-cloned", ref: "main", backend })
    await store.transact(async (map) => map.set("note", "virtual"), "seed")
    expect(await run(backend, ["read", address, "note"])).toEqual({ code: 0, stdout: "virtual", stderr: "" })
  })

  test("both clone and cleanup failures reach stderr and a nonzero exit", async () => {
    const source = pathToFileURL(join(workdir, "missing.git")).href
    const stdout = capture()
    const stderr = capture()
    // Its own TMPDIR, as in remote.test.ts: the first rmSync must be this clone's cleanup, never the sweep of a clone
    // another test file's run left in the shared one (seen once in a full run, 42107).
    const restoreTmpdir = await ownTmpdir()
    const remove = vi.spyOn(fs, "rmSync").mockImplementationOnce(() => {
      throw new Error("cleanup denied")
    })
    try {
      const code = await main(["read", `${source}#main`, "note"], { stdout, stderr })
      expect(code).toBe(1)
      expect(stdout.text()).toBe("")
      for (const fact of [source, "git clone", "cleanup denied"]) expect(stderr.text()).toContain(fact)
    } finally {
      const parents = remove.mock.calls.map(([path]) => path)
      remove.mockRestore()
      for (const parent of parents) fs.rmSync(parent, { recursive: true, force: true })
      await restoreTmpdir()
    }
  })

  test("an operation failure and disposal failure both survive using and history context", async () => {
    const fixture = await createBareRepo()
    const source = pathToFileURL(fixture.repo).href
    try {
      for (const args of [
        ["read", source, "missing-note"],
        ["log", source, "--at", "0".repeat(40)],
      ]) {
        const stdout = capture()
        const stderr = capture()
        const restoreTmpdir = await ownTmpdir()
        const remove = vi.spyOn(fs, "rmSync").mockImplementationOnce(() => {
          throw new Error("cleanup denied")
        })
        try {
          expect(await main(args, { stdout, stderr })).toBe(1)
          expect(stdout.text()).toBe("")
          expect(stderr.text()).toContain(args[0] === "read" ? "missing-note" : "0".repeat(40))
          expect(stderr.text()).toContain("cleanup denied")
        } finally {
          const parents = remove.mock.calls.map(([path]) => path)
          remove.mockRestore()
          for (const parent of parents) fs.rmSync(parent, { recursive: true, force: true })
          await restoreTmpdir()
        }
      }
    } finally {
      await fixture.cleanup()
    }
  })

  test.each([
    ["file:///absent/repo", true],
    ["https://example.invalid/repo", true],
    ["git@example.invalid:repo", true],
    ["host:repo", true],
    ["./host:repo", false],
    ["../host:repo", false],
    ["/absent/host:repo", false],
    ["C:\\absent\\repo", false],
    ["C:/absent/repo", false],
    ["absent/repo", false],
  ] as const)("address %s selects remote=%s by syntax alone", async (address, remote) => {
    const clone = vi.spyOn(childProcess, "spawn").mockImplementation(() => {
      throw new Error("selected clone")
    })
    const stdout = capture()
    const stderr = capture()
    try {
      expect(await main(["read", address, "note"], { stdout, stderr })).toBe(1)
      expect(clone.mock.calls.some(([, args]) => Array.isArray(args) && args.includes("clone"))).toBe(remote)
      expect(stdout.text()).toBe("")
    } finally {
      clone.mockRestore()
    }
  })
})

/**
 * @failure Every STATE write through the CLI cloned the whole remote (280 MB, 14 to 23 s; 21 clones an hour on
 *          hh's host) because the CLI opened URL addresses with no kept copy, while km's transport keeps one per
 *          URL (hh 25615, @cto ruling A: an opt-in kept copy, never a silent fall back to a temporary clone).
 */
describe("gitomic CLI — the kept copy per URL (--cache-dir, GITOMIC_CACHE_DIR)", () => {
  let fixture: Awaited<ReturnType<typeof createBareRepo>>
  let url: string
  let scratch: string
  let traces: string
  let invocation = 0
  beforeEach(async () => {
    fixture = await createBareRepo()
    url = pathToFileURL(fixture.repo).href
    scratch = join(workdir, "owned-tmp")
    fs.mkdirSync(scratch)
    traces = join(workdir, "traces")
    fs.mkdirSync(traces)
  })
  afterEach(async () => {
    await fixture.cleanup()
  })

  const keptName = () => `${createHash("sha256").update(url).digest("hex")}.git`

  /** The source CLI in its own process, as a seat runs it, with git's trace2 events recorded per invocation. */
  function invoke(args: string[], env: Record<string, string> = {}) {
    const trace = join(traces, `${invocation++}.jsonl`)
    return promisify(execFile)("bun", [fileURLToPath(new URL("../src/bin.ts", import.meta.url)), ...args], {
      cwd: workdir,
      env: { ...process.env, TMPDIR: scratch, GIT_TERMINAL_PROMPT: "0", GIT_TRACE2_EVENT: trace, ...env },
      encoding: "utf8",
    }).then(
      (result) => ({ code: 0, ...result, trace }),
      (error: { code?: number; stdout?: string; stderr?: string }) => ({
        code: error.code ?? -1,
        stdout: error.stdout ?? "",
        stderr: error.stderr ?? "",
        trace,
      }),
    )
  }

  /** The target directory of every `git clone` the invocation ran. */
  function cloneTargets(trace: string): string[] {
    if (!fs.existsSync(trace)) return []
    return fs
      .readFileSync(trace, "utf8")
      .split("\n")
      .filter((line) => line.includes('"event":"start"'))
      .map((line) => (JSON.parse(line) as { argv: string[] }).argv)
      .filter((argv) => argv[1] === "clone")
      .map((argv) => argv.at(-1) ?? "")
  }

  async function put(path: string, content: string, env: Record<string, string>, extra: string[] = []) {
    return invoke(
      ["apply", `${url}#main`, ...extra, "-m", path, "put", path, await fileWith(path, content), "--create"],
      env,
    )
  }

  test("with GITOMIC_CACHE_DIR, an apply clones into the kept dir, never a temporary one, and later ones clone nothing", async () => {
    const cacheDir = join(workdir, "kept")
    const first = await put("a.md", "first\n", { GITOMIC_CACHE_DIR: cacheDir })
    expect(first).toMatchObject({ code: 0, stderr: "" })
    expect(cloneTargets(first.trace).every((target) => target.startsWith(cacheDir))).toBe(true)
    const later = await put("b.md", "second\n", { GITOMIC_CACHE_DIR: cacheDir })
    expect(later).toMatchObject({ code: 0, stderr: "" })
    expect(cloneTargets(later.trace)).toEqual([])
    expect(fs.readdirSync(cacheDir).filter((name) => !name.startsWith("."))).toEqual([keptName()])
    expect(fs.readdirSync(scratch)).toEqual([])
    expect(await git(fixture.repo, "show", "main:b.md")).toBe("second")
  })

  test("--cache-dir wins over GITOMIC_CACHE_DIR", async () => {
    const fromEnv = join(workdir, "from-env")
    const fromFlag = join(workdir, "from-flag")
    const result = await put("a.md", "first\n", { GITOMIC_CACHE_DIR: fromEnv }, ["--cache-dir", fromFlag])
    expect(result).toMatchObject({ code: 0, stderr: "" })
    expect(fs.readdirSync(fromFlag).filter((name) => !name.startsWith("."))).toEqual([keptName()])
    expect(fs.existsSync(fromEnv)).toBe(false)
  })

  test("no flag and no env (or an empty env) keeps today's temporary clone, removed on exit", async () => {
    for (const env of [{}, { GITOMIC_CACHE_DIR: "" }] as Record<string, string>[]) {
      const result = await put(`note-${invocation}.md`, "temporary\n", env)
      expect(result).toMatchObject({ code: 0, stderr: "" })
      const targets = cloneTargets(result.trace)
      expect(targets).toHaveLength(1)
      expect(targets[0]?.startsWith(scratch)).toBe(true)
      expect(fs.readdirSync(scratch)).toEqual([])
    }
  })

  test.each([
    [["--cache-dir", "kept"], {}, '--cache-dir must be an absolute path, got "kept"'],
    [[], { GITOMIC_CACHE_DIR: "./kept" }, 'GITOMIC_CACHE_DIR must be an absolute path, got "./kept"'],
  ] as const)("a relative kept dir refuses naming it, before any clone (%j %j)", async (extra, env, message) => {
    const result = await put("a.md", "first\n", env, [...extra])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
    expect(cloneTargets(result.trace)).toEqual([])
    expect(await git(fixture.repo, "rev-parse", "main")).toBe(fixture.initial)
  })

  test.each([
    [["--cache-dir"], "--cache-dir requires a value"],
    [["--cache-dir", "/tmp/one", "--cache-dir", "/tmp/two"], "--cache-dir may be given once"],
  ] as const)("a malformed --cache-dir refuses as a usage error before any clone (%j)", async (extra, message) => {
    // The flag goes last, so the value-less spelling has nothing after it to swallow.
    const file = await fileWith("a.md", "first\n")
    const result = await invoke(["apply", `${url}#main`, "-m", "a", "put", "a.md", file, ...extra])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
    expect(cloneTargets(result.trace)).toEqual([])
    expect(await git(fixture.repo, "rev-parse", "main")).toBe(fixture.initial)
  })

  test("an unwritable kept dir refuses loudly naming the path, and never falls back to a temporary clone", async () => {
    const locked = join(workdir, "locked")
    fs.mkdirSync(locked, { mode: 0o500 })
    try {
      const cacheDir = join(locked, "kept")
      const result = await put("a.md", "first\n", { GITOMIC_CACHE_DIR: cacheDir })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain(cacheDir)
      expect(cloneTargets(result.trace)).toEqual([])
      expect(fs.readdirSync(scratch)).toEqual([])
      expect(await git(fixture.repo, "rev-parse", "main")).toBe(fixture.initial)
    } finally {
      fs.chmodSync(locked, 0o700)
    }
  })

  test("two concurrent applies on one kept copy both land, and git fsck stays clean", async () => {
    const cacheDir = join(workdir, "kept")
    const pair = await Promise.all([
      put("a.md", "first\n", { GITOMIC_CACHE_DIR: cacheDir }),
      put("b.md", "second\n", { GITOMIC_CACHE_DIR: cacheDir }),
    ])
    for (const result of pair) expect(result).toMatchObject({ code: 0, stderr: "" })
    expect(await git(fixture.repo, "show", "main:a.md")).toBe("first")
    expect(await git(fixture.repo, "show", "main:b.md")).toBe("second")
    expect(fs.readdirSync(cacheDir).filter((name) => !name.startsWith("."))).toEqual([keptName()])
    await git(join(cacheDir, keptName()), "fsck", "--no-progress")
    await git(fixture.repo, "fsck", "--no-progress")
  })

  test("a CLI apply concurrent with a library Store refreshing the same kept copy (km's shape) both land", async () => {
    const cacheDir = join(workdir, "kept")
    expect(await put("seed.md", "seed\n", { GITOMIC_CACHE_DIR: cacheDir })).toMatchObject({ code: 0 })
    const kept = join(cacheDir, keptName())
    const store = await open({ repo: kept, ref: "main", remote: "origin", writer: "km", refresh: "always" })
    const [cli] = await Promise.all([
      put("cli.md", "from the CLI\n", { GITOMIC_CACHE_DIR: cacheDir }),
      store.transact(async (map) => map.set("store.md", "from the store\n"), "store write"),
    ])
    expect(cli).toMatchObject({ code: 0, stderr: "" })
    expect(await git(fixture.repo, "show", "main:cli.md")).toBe("from the CLI")
    expect(await git(fixture.repo, "show", "main:store.md")).toBe("from the store")
    await git(kept, "fsck", "--no-progress")
  })
})

describe("gitomic CLI — read verbs", () => {
  test("read prints a path's exact content", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "a.md", "one\n")

    const result = await run(backend, ["read", ADDRESS, "a.md"])
    expect(result).toMatchObject({ code: 0, stdout: "one\n", stderr: "" })
  })

  test("read fails loudly on an absent path", async () => {
    const backend = createMemBackend()

    const result = await run(backend, ["read", ADDRESS, "missing.md"])
    expect(result.code).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("missing.md")
  })

  test("ls with no glob lists every path, sorted", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "b.md", "b\n")
    await writeOne(backend, "a.md", "a\n")
    await writeOne(backend, "dir/c.md", "c\n")

    const result = await run(backend, ["ls", ADDRESS])
    expect(result.code).toBe(0)
    expect(result.stdout.trim().split("\n")).toEqual(["a.md", "b.md", "dir/c.md"])
  })

  test("ls filters by glob, including ** crossing directories", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "a.md", "a\n")
    await writeOne(backend, "dir/c.md", "c\n")
    await writeOne(backend, "dir/d.txt", "d\n")

    const flat = await run(backend, ["ls", ADDRESS, "*.md"])
    expect(flat.stdout.trim().split("\n")).toEqual(["a.md"])

    const deep = await run(backend, ["ls", ADDRESS, "**/*.md"])
    expect(deep.stdout.trim().split("\n")).toEqual(["a.md", "dir/c.md"])
  })

  test("--at reads a path as of an earlier commit, ignoring later writes", async () => {
    const backend = createMemBackend()
    const first = await writeOne(backend, "a.md", "one\n")
    await writeOne(backend, "a.md", "two\n", ["--expect", `a.md=${oidOf("one\n")}`])

    const atTip = await run(backend, ["read", ADDRESS, "a.md"])
    expect(atTip.stdout).toBe("two\n")

    const atFirst = await run(backend, ["read", ADDRESS, "a.md", "--at", first.stdout.trim()])
    expect(atFirst).toMatchObject({ code: 0, stdout: "one\n" })

    // 31619: a short oid must never be resolved as a prefix and answered from another revision.
    const shortAt = await run(backend, ["read", ADDRESS, "a.md", "--at", first.stdout.trim().slice(0, 12)])
    expect(shortAt.code).toBe(2)
    expect(shortAt.stderr).toContain("expected a full 40- or 64-character lowercase hex id")
  })

  test("grep prints path:line for every matching line, across matching paths", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "a.md", "hello world\nsecond line\n")
    await writeOne(backend, "b.md", "no match here\n")
    await writeOne(backend, "dir/c.md", "hello again\n")

    const result = await run(backend, ["grep", ADDRESS, "hello"])
    expect(result.code).toBe(0)
    expect(result.stdout.trim().split("\n")).toEqual(["a.md:hello world", "dir/c.md:hello again"])
  })

  test("grep narrows by glob and supports regex patterns", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "a.md", "value=42\n")
    await writeOne(backend, "a.txt", "value=42\n")

    const result = await run(backend, ["grep", ADDRESS, "value=\\d+", "*.md"])
    expect(result.stdout.trim().split("\n")).toEqual(["a.md:value=42"])
  })

  test("grep refuses a second scope argument instead of silently searching only the first", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "a.md", "hello world\n")
    await writeOne(backend, "dir/c.md", "hello again\n")

    const result = await run(backend, ["grep", ADDRESS, "hello", "*.md", "dir/**"])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("grep")
    expect(result.stderr).toContain("dir/**")
    expect(result.stdout).toBe("")
  })

  // grep's catch-and-skip-with-a-stderr-note path for a non-UTF-8 blob is not
  // exercised here: the mem backend's own storage is `ReadonlyMap<string,
  // string>` (see src/mem.ts's `MemCommit.files`), and gitomic's own `map.set`
  // rejects invalid UTF-8 at write time (`assertUtf8`), so there is no way to
  // get a real binary blob into a mem-backed tree. That path only exists for a
  // real git blob read back as `Uint8Array` (shell/iso backends) — see
  // tests/binary-blobs.test.ts for how those are constructed.

  test("an invalid grep pattern fails loudly as a usage error", async () => {
    const backend = createMemBackend()
    const result = await run(backend, ["grep", ADDRESS, "("])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("grep")
  })
})

/** A real, one-path mem history; size includes its empty initial commit. */
async function historyOfSize(size: number) {
  const backend = createMemBackend()
  const store = await open({ repo: "repo", ref: "main", backend, writer: "history" })
  for (let index = 1; index < size; index += 1) {
    await store.transact(async (map) => map.set("counter", String(index)), `step ${index}`)
  }
  return { backend, store, tip: await store.head() }
}

describe("gitomic CLI — path-filtered log past one scan window (#31240)", () => {
  test("pages the same first-parent chain instead of failing at the 1,024-commit window", async () => {
    const backend = createMemBackend()
    const store = await open({ repo: "repo", ref: "main", backend, writer: "history", clock: () => 946_684_800 })
    const initial = await store.head()
    const touchedAtStart = await store.transact(async (map) => map.set("plan.md", "v1"), "plan v1")
    for (let index = 0; index < 8; index += 1) {
      await store.transact(async (map) => map.set(`noise-${index}`, String(index)), `noise ${index}`)
    }
    const touchedNearTip = await store.transact(async (map) => map.set("plan.md", "v2"), "plan v2")
    const reader = await openReader({ repo: "repo", ref: "main", backend })
    const tip = await reader.head()

    // Page size 4 puts the second match past the first window: the old single-window scan threw here.
    const newest = await logGlobMatches({ reader, from: tip, limit: 1, glob: "plan.md", pageSize: 4 })
    expect(newest.commits.map(({ oid }) => oid)).toEqual([touchedNearTip.oid])

    const both = await logGlobMatches({ reader, from: tip, limit: 2, glob: "plan.md", pageSize: 4 })
    expect(both.commits.map(({ oid }) => oid)).toEqual([touchedNearTip.oid, touchedAtStart.oid])

    const none = await logGlobMatches({ reader, from: tip, limit: 1, glob: "never-touched.md", pageSize: 4 })
    expect(none.commits).toEqual([])
    // Root reached, so the walked count is the whole chain and the caller reports "no matches" rather than a refusal.
    const chain = 1 + 1 + 8 + 1
    expect(none.walked).toBe(chain)
    expect(touchedAtStart.oid).not.toBe(initial)
  })

  test("never reports a merged-in second-parent touch while paging across the boundary", async () => {
    const fixture = await createBareRepo()
    try {
      const blob = (content: string) => gitWithInput(fixture.repo, content, "hash-object", "-w", "--stdin")
      const tree = (entries: Array<[string, string]>) =>
        gitWithInput(fixture.repo, entries.map(([path, oid]) => `100644 blob ${oid}\t${path}\n`).join(""), "mktree")
      const commit = (treeOid: string, parents: string[], message: string) =>
        git(fixture.repo, "commit-tree", treeOid, ...parents.flatMap((parent) => ["-p", parent]), "-m", message)

      const noise = await blob("noise\n")
      const planV1 = await blob("plan v1\n")
      const planV2 = await blob("plan v2\n")
      // Noise commits keep plan.md byte-identical, so only the two deliberate edits count as touches.
      const noiseTree = await tree([
        ["noise.md", noise],
        ["plan.md", planV1],
      ])
      const planV1Tree = await tree([
        ["noise.md", noise],
        ["plan.md", planV1],
      ])
      const planV2Tree = await tree([
        ["noise.md", noise],
        ["plan.md", planV2],
      ])

      const root = await commit(planV1Tree, [], "root")
      const second = await commit(noiseTree, [root], "noise 2")
      const third = await commit(noiseTree, [second], "noise 3")
      const side = await commit(planV2Tree, [third], "side touches plan")
      const merged = await commit(noiseTree, [third, side], "merge side")
      const sixth = await commit(noiseTree, [merged], "noise 6")
      const seventh = await commit(planV2Tree, [sixth], "plan again")
      await git(fixture.repo, "update-ref", "refs/heads/main", seventh)

      const reader = await openReader({ repo: fixture.repo, ref: "main", backend: createShellBackend() })
      const tip = await reader.head()
      expect(tip).toBe(seventh)
      const matches = await logGlobMatches({ reader, from: tip, limit: 5, glob: "plan.md", pageSize: 2 })
      const subjects = matches.commits.map((commit) => commit.message.split("\n", 1)[0])
      expect(subjects).toEqual(["plan again", "root"])
    } finally {
      await fixture.cleanup()
    }
  })
})

describe("gitomic CLI — caller-supplied stop anchor (#31349)", () => {
  test("stops at the anchor instead of walking to root when nothing matches", async () => {
    const backend = createMemBackend()
    const store = await open({ repo: "repo", ref: "main", backend, writer: "history", clock: () => 946_684_800 })
    for (let index = 0; index < 20; index += 1) {
      await store.transact(async (map) => map.set(`old-${index}`, String(index)), `old noise ${index}`)
    }
    const anchor = await store.transact(async (map) => map.set("anchor", "1"), "anchor")
    for (let index = 0; index < 12; index += 1) {
      await store.transact(async (map) => map.set(`noise-${index}`, String(index)), `noise ${index}`)
    }
    const reader = await openReader({ repo: "repo", ref: "main", backend })
    const tip = await reader.head()

    const bounded = await logGlobMatches({
      reader,
      from: tip,
      limit: 1,
      glob: "never-touched.md",
      pageSize: 4,
      stopAt: anchor.oid,
    })
    expect(bounded.commits).toEqual([])
    expect(bounded.anchorConsumed).toBe(true)
    expect(bounded.reachedRoot).toBe(false)
    // The anchor commit is examined, then the walk ends. `walked` counts paged commits, so the page containing the
    // anchor is read whole: twelve recent commits plus the anchor inside four pages of four, and the twenty older
    // commits below it are never touched.
    expect(bounded.walked).toBe(16)

    const unbounded = await logGlobMatches({ reader, from: tip, limit: 1, glob: "never-touched.md", pageSize: 4 })
    expect(unbounded.reachedRoot).toBe(true)
    expect(unbounded.walked).toBe(34)
  })

  test("returns a match above the anchor in one page", async () => {
    const backend = createMemBackend()
    const store = await open({ repo: "repo", ref: "main", backend, writer: "history", clock: () => 946_684_800 })
    const anchor = await store.transact(async (map) => map.set("anchor", "1"), "anchor")
    const plan = await store.transact(async (map) => map.set("plan.md", "v1"), "plan v1")
    for (let index = 0; index < 3; index += 1) {
      await store.transact(async (map) => map.set(`noise-${index}`, String(index)), `noise ${index}`)
    }
    const reader = await openReader({ repo: "repo", ref: "main", backend })
    const tip = await reader.head()

    const bounded = await logGlobMatches({
      reader,
      from: tip,
      limit: 1,
      glob: "plan.md",
      pageSize: 4,
      stopAt: anchor.oid,
    })
    expect(bounded.commits.map(({ oid }) => oid)).toEqual([plan.oid])
    // Filling the limit is a result, not a chain that ran out before its anchor.
    expect(bounded.reachedRoot).toBe(false)
  })

  test("fails after the walk when the anchor sits only on a second parent", async () => {
    const fixture = await createBareRepo()
    try {
      const blob = (content: string) => gitWithInput(fixture.repo, content, "hash-object", "-w", "--stdin")
      const tree = (entries: Array<[string, string]>) =>
        gitWithInput(fixture.repo, entries.map(([path, oid]) => `100644 blob ${oid}\t${path}\n`).join(""), "mktree")
      const commit = (treeOid: string, parents: string[], message: string) =>
        git(fixture.repo, "commit-tree", treeOid, ...parents.flatMap((parent) => ["-p", parent]), "-m", message)

      const noise = await blob("noise\n")
      const planV1 = await blob("plan v1\n")
      const planV2 = await blob("plan v2\n")
      const noiseTree = await tree([
        ["noise.md", noise],
        ["plan.md", planV1],
      ])
      const planV2Tree = await tree([
        ["noise.md", noise],
        ["plan.md", planV2],
      ])

      const root = await commit(noiseTree, [], "root")
      const second = await commit(noiseTree, [root], "noise 2")
      // The anchor is reachable only through the merge's second parent, so `--is-ancestor` accepts it and the first-parent
      // walk never consumes it.
      const side = await commit(planV2Tree, [second], "side touches plan")
      const merged = await commit(noiseTree, [second, side], "merge side")
      await git(fixture.repo, "update-ref", "refs/heads/main", merged)

      const backend = createShellBackend()
      const reader = await openReader({ repo: fixture.repo, ref: "main", backend })
      const tip = await reader.head()
      const walked = await logGlobMatches({ reader, from: tip, limit: 5, glob: "plan.md", pageSize: 2, stopAt: side })
      expect(walked.anchorConsumed).toBe(false)
      expect(walked.reachedRoot).toBe(true)

      const result = await run(backend, ["log", `${fixture.repo}#main`, "plan.md", "--stop-at", side])
      expect(result.code).toBe(1)
      expect(result.stderr).toContain(side)
      expect(result.stderr).toContain("first-parent")
    } finally {
      await fixture.cleanup()
    }
  })

  test("refuses an anchor on an unfiltered read instead of ignoring it", async () => {
    const backend = createMemBackend()
    const { tip } = await historyOfSize(3)
    const result = await run(backend, ["log", ADDRESS, "--stop-at", tip])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("--stop-at")
  })

  test("fails before the walk when the anchor does not resolve", async () => {
    const fixture = await createBareRepo()
    try {
      const backend = createShellBackend()
      const missing = "0123456789abcdef0123456789abcdef01234567"
      const result = await run(backend, ["log", `${fixture.repo}#main`, "plan.md", "--stop-at", missing])
      expect(result.code).toBe(1)
      expect(result.stderr).toContain(missing)
      expect(result.stdout).toBe("")
    } finally {
      await fixture.cleanup()
    }
  })
})

describe("gitomic CLI — history reads", () => {
  test("log and diff expose anchored metadata and sorted blob changes in plain and JSON modes", async () => {
    const backend = createMemBackend()
    // The test's own writer asks for deterministic dates by name (25486): parent + 1 keeps the pinned timestamps.
    const store = await open({ repo: "repo", ref: "main", backend, writer: "history", clock: () => 946_684_800 })
    const initial = await store.head()
    const first = await store.transact(async (map) => {
      map.set("b.md", "before")
      map.set("dir/gone.txt", "gone")
    }, "first\n\nfull body")
    const second = await store.transact(async (map) => {
      map.set("b.md", "after")
      map.set("a.md", "added")
      map.delete("dir/gone.txt")
    }, "second")
    await store.transact(async (map) => map.set("noise", "later"), "third")

    const log = await run(backend, ["log", ADDRESS, "--at", second.oid, "--json"])
    expect(log).toMatchObject({ code: 0, stderr: "" })
    const records = JSON.parse(log.stdout) as CommitMeta[]
    expect(records.map(({ oid }) => oid)).toEqual([second.oid, first.oid, initial])
    expect(records[1]).toEqual({
      oid: first.oid,
      parent: initial,
      parents: [initial],
      trailers: [],
      writer: "history",
      instance: expect.any(String),
      seq: 0,
      provenance: null,
      author: { name: "gitomic", email: "gitomic@localhost" },
      committer: { name: "gitomic", email: "gitomic@localhost" },
      timestamp: 946_684_801,
      message: expect.stringMatching(/^history: first\n\nfull body\n\nGitomic-Instance: [^\n]+\nGitomic-Seq: 0\n$/),
    })
    expect(records[2]).toEqual({
      oid: initial,
      parent: null,
      parents: [],
      trailers: [],
      writer: null,
      instance: null,
      seq: null,
      provenance: null,
      author: { name: "gitomic", email: "gitomic@localhost" },
      committer: { name: "gitomic", email: "gitomic@localhost" },
      message: "initial\n",
      timestamp: 946_684_800,
    })
    expect(await run(backend, ["log", ADDRESS, "--at", first.oid, "-n", "1"])).toEqual({
      code: 0,
      stdout: `${first.oid} history: first\n`,
      stderr: "",
    })
    const filtered = await run(backend, ["log", ADDRESS, "dir/*.txt", "-n", "2", "--json"])
    expect(filtered).toMatchObject({ code: 0, stderr: "" })
    expect((JSON.parse(filtered.stdout) as CommitMeta[]).map(({ oid }) => oid)).toEqual([second.oid, first.oid])
    const literalLifecycle = await run(backend, ["log", ADDRESS, "dir/gone.txt", "-n", "2", "--json"])
    expect(literalLifecycle).toMatchObject({ code: 0, stderr: "" })
    expect((JSON.parse(literalLifecycle.stdout) as CommitMeta[]).map(({ oid }) => oid)).toEqual([second.oid, first.oid])

    // A root-complete short result is success, with explicit completeness context.
    for (const json of [false, true]) {
      const short = await run(backend, [
        "log",
        ADDRESS,
        "dir/*.txt",
        "--at",
        second.oid,
        "-n",
        "3",
        ...(json ? ["--json"] : []),
      ])
      expect(short.code).toBe(0)
      expect(short.stdout).toBe(
        json
          ? `${JSON.stringify([records[0], records[1]])}\n`
          : `${second.oid} history: second\n${first.oid} history: first\n`,
      )
      for (const fact of [ADDRESS, second.oid, "dir/*.txt", "2 of 3", "root after 3", "first-parent", "mode-only"]) {
        expect(short.stderr).toContain(fact)
      }
    }

    const diffArgs = ["diff", ADDRESS, "--base", first.oid, "--at", second.oid]
    expect(await run(backend, diffArgs)).toEqual({ code: 0, stdout: "A\ta.md\nM\tb.md\nD\tdir/gone.txt\n", stderr: "" })
    const diff = await run(backend, [...diffArgs, "--json"])
    expect(diff).toMatchObject({ code: 0, stderr: "" })
    expect(JSON.parse(diff.stdout)).toEqual([
      { path: "a.md", from: null, to: oidOf("added") },
      { path: "b.md", from: oidOf("before"), to: oidOf("after") },
      { path: "dir/gone.txt", from: oidOf("gone"), to: null },
    ])
    expect(await run(backend, [...diffArgs, "dir/**"])).toEqual({ code: 0, stdout: "D\tdir/gone.txt\n", stderr: "" })
    expect(await run(backend, ["diff", ADDRESS, "--base", second.oid, "noise"])).toEqual({
      code: 0,
      stdout: "A\tnoise\n",
      stderr: "",
    })
    expect(await run(backend, ["diff", ADDRESS, "--base", second.oid, "--at", second.oid, "--json"])).toEqual({
      code: 0,
      stdout: "[]\n",
      stderr: "",
    })
  })

  test("default log pins its start and asks for fifty records in one read, while -n asks only for its count", async () => {
    const { backend, store, tip } = await historyOfSize(53)
    const reads: Array<{ tips: readonly string[]; limit: number | undefined }> = []
    let advanced = false
    const observed: GitomicBackend = {
      ...backend,
      readCommit: async () => {
        throw new Error("log reads history in one call, never commit by commit")
      },
      readHistory: async (repo, tips, options) => {
        reads.push({ tips, limit: options?.limit })
        if (!advanced) {
          advanced = true
          await store.transact(async (map) => map.set("late", "excluded"), "advance during log")
        }
        return backend.readHistory(repo, tips, options)
      },
    }
    const result = await run(observed, ["log", ADDRESS, "--json"])
    expect(result).toMatchObject({ code: 0, stderr: "" })
    const records = JSON.parse(result.stdout) as CommitMeta[]
    expect(records).toHaveLength(50)
    expect(records[0]?.oid).toBe(tip)
    expect(reads).toEqual([{ tips: [tip], limit: 50 }])
    reads.length = 0
    const short = await run(observed, ["log", ADDRESS, "--at", tip, "-n", "2", "--json"])
    expect(short.code).toBe(0)
    expect((JSON.parse(short.stdout) as CommitMeta[]).map(({ oid }) => oid)).toEqual([tip, records[1]?.oid])
    expect(reads).toEqual([{ tips: [tip], limit: 2 }])
  })

  test("exactly 1024 records ending at parent=null succeeds and explains the empty filtered scope", async () => {
    const { backend, tip } = await historyOfSize(1_024)
    const result = await run(backend, ["log", ADDRESS, "absent/*", "-n", "1", "--json"])
    expect(result).toMatchObject({ code: 0, stdout: "[]\n" })
    for (const fact of [ADDRESS, tip, "absent/*", "root", "first-parent", "mode-only"]) {
      expect(result.stderr).toContain(fact)
    }
  })

  test("refuses recursive '**' path globs before walking history, naming gitomic ls and the literal-path form", async () => {
    const { backend, tip } = await historyOfSize(3)
    const readHistory = vi.fn(backend.readHistory)
    const readTree = vi.fn(backend.readTree)
    const observed: GitomicBackend = { ...backend, readHistory, readTree }
    for (const argv of [
      ["log", ADDRESS, "pm/@pm/infra/**/43957*", "-n", "5"],
      ["log", ADDRESS, "absent/**", "-n", "1", "--json"],
      ["log", ADDRESS, "**/*.md", "--stop-at", tip],
    ]) {
      const result = await run(observed, argv)
      expect(result.code).toBe(2)
      expect(result.stdout).toBe("")
      expect(result.stderr).toContain("**")
      expect(result.stderr).toContain("gitomic ls")
      expect(result.stderr).toContain("literal")
    }
    expect(readHistory).not.toHaveBeenCalled()
    expect(readTree).not.toHaveBeenCalled()
  })

  test("past 1024 records with a remaining parent pages to root and reports no matches without expanding whole trees", async () => {
    const { backend, tip } = await historyOfSize(1_025)
    // 29598: a literal-file lookup must not expand every tree; the real STATE specimen did so 2,048 times.
    // Existing cap/output coverage checked correctness but could not detect that allocation and I/O cost.
    const wholeTrees = vi.fn(backend.readTree)
    // 31240: reaching root is a complete answer, not a refusal — the second page continues the same chain.
    const literal = await run({ ...backend, readTree: wholeTrees }, ["log", ADDRESS, "hh.hab.tsx", "-n", "4", "--json"])
    expect(literal).toMatchObject({ code: 0, stdout: "[]\n" })
    expect(literal.stderr).toContain("no matches")
    expect(literal.stderr).toContain("reached root after 1025 commits")
    expect(wholeTrees).not.toHaveBeenCalled()
    for (const json of [[], ["--json"]]) {
      const result = await run(backend, ["log", ADDRESS, "absent/*", "-n", "1", ...json])
      expect(result).toMatchObject({ code: 0, stdout: json.length > 0 ? "[]\n" : "" })
      for (const fact of [ADDRESS, tip, "absent/*", "1025", "first-parent"]) expect(result.stderr).toContain(fact)
    }
    const narrowed: Array<string | undefined> = []
    const observed: GitomicBackend = {
      ...backend,
      readHistory: async (repo, tips, options) => {
        narrowed.push(options?.path)
        return backend.readHistory(repo, tips, options)
      },
    }
    const matched = await run(observed, ["log", ADDRESS, "counter", "-n", "1", "--json"])
    expect(matched).toMatchObject({ code: 0, stderr: "" })
    expect((JSON.parse(matched.stdout) as CommitMeta[]).map(({ oid }) => oid)).toEqual([tip])
    // The history read is the only route now: the per-commit fallback is gone, so this read must happen.
    expect(narrowed.length).toBeGreaterThan(0)
  })

  test("native root history and binary diff preserve object identity without decoding values", async () => {
    const fixture = await createBareRepo()
    try {
      const blob = await gitWithInput(fixture.repo, Uint8Array.of(0xff, 0x00, 0xfe), "hash-object", "-w", "--stdin")
      const tree = await gitWithInput(fixture.repo, `100644 blob ${blob}\timage.bin\0`, "mktree", "-z")
      const root = await git(fixture.repo, "commit-tree", tree, "-m", "binary root")
      const backend = createShellBackend()
      const log = await run(backend, ["log", fixture.repo, "*.bin", "--at", root, "--json"])
      expect(log.code).toBe(0)
      expect(log.stderr).toContain("1 of 50")
      expect(JSON.parse(log.stdout)).toEqual([
        {
          oid: root,
          parent: null,
          parents: [],
          trailers: [],
          message: "binary root\n",
          writer: null,
          instance: null,
          seq: null,
          provenance: null,
          author: { name: "gitomic", email: "gitomic@localhost" },
          committer: { name: "gitomic", email: "gitomic@localhost" },
          timestamp: 946_684_800,
        },
      ])
      const literalRoot = await run(backend, ["log", fixture.repo, "image.bin", "--at", root, "--json"])
      expect(literalRoot).toMatchObject({ code: log.code, stdout: log.stdout })
      expect(literalRoot.stderr).toContain('filter="image.bin"')
      const executableTree = await gitWithInput(fixture.repo, `100755 blob ${blob}\timage.bin\0`, "mktree", "-z")
      const modeOnly = await git(fixture.repo, "commit-tree", executableTree, "-p", root, "-m", "mode only")
      const emptyTree = await gitWithInput(fixture.repo, "", "mktree")
      const removed = await git(fixture.repo, "commit-tree", emptyTree, "-p", modeOnly, "-m", "remove binary")
      const lifecycle = await run(backend, ["log", fixture.repo, "image.bin", "--at", removed, "-n", "3", "--json"])
      expect(lifecycle.code).toBe(0)
      expect((JSON.parse(lifecycle.stdout) as CommitMeta[]).map(({ oid }) => oid)).toEqual([removed, root])
      expect(lifecycle.stderr).toContain("2 of 3")
      const diff = await run(backend, ["diff", fixture.repo, "--base", fixture.initial, "--at", root, "--json"])
      expect(diff).toMatchObject({ code: 0, stderr: "" })
      expect(JSON.parse(diff.stdout)).toEqual([{ path: "image.bin", from: null, to: blob }])
    } finally {
      await fixture.cleanup()
    }
  })

  test.each([false, true])("history usage errors leave stdout empty before backend reads (json=%s)", async (asJson) => {
    const oid = "a".repeat(40)
    const cases: Array<[string[], string]> = [
      [["log"], "address"],
      [["log", ADDRESS, "--at"], "--at"],
      [["log", ADDRESS, "--at", "short"], "--at"],
      [["log", ADDRESS, "--at", "A".repeat(40)], "--at"],
      [["log", ADDRESS, "-n"], "-n"],
      [["log", ADDRESS, "-n", "0"], "-n"],
      [["log", ADDRESS, "-n", "-1"], "-n"],
      [["log", ADDRESS, "-n", "1.5"], "-n"],
      [["log", ADDRESS, "-n", "1025"], "-n"],
      [["log", ADDRESS, "-n", "9007199254740992"], "-n"],
      [["log", ADDRESS, "-n", "nope"], "-n"],
      [["log", ADDRESS, "one", "two"], "extra"],
      [["log", ADDRESS, "--bogus"], "--bogus"],
      [["log", "repo#"], "ref"],
      [["diff", ADDRESS], "--base"],
      [["diff", ADDRESS, "--base"], "--base"],
      [["diff", ADDRESS, "--base", "short"], "--base"],
      [["diff", ADDRESS, "--base", oid, "--at", "short"], "--at"],
      [["diff", ADDRESS, "--base", oid, "one", "two"], "extra"],
      [["diff", ADDRESS, "--base", oid, "-n", "1"], "-n"],
    ]
    let reads = 0
    const mem = createMemBackend()
    const backend: GitomicBackend = {
      ...mem,
      head: async (repo, ref) => {
        reads += 1
        return mem.head(repo, ref)
      },
    }
    for (const [args, fact] of cases) {
      const result = await run(backend, [...args, ...(asJson ? ["--json"] : [])])
      expect(result, args.join(" ")).toMatchObject({ code: 2, stdout: "" })
      expect(result.stderr, args.join(" ")).toContain(fact)
    }
    expect(reads).toBe(0)
  })

  test.each([false, true])("late history failures never publish partial records (json=%s)", async (asJson) => {
    const { backend, tip } = await historyOfSize(4)
    const json = asJson ? ["--json"] : []
    const failingLog: GitomicBackend = {
      ...backend,
      readHistory: async () => {
        throw new Error("later metadata unavailable")
      },
    }
    const log = await run(failingLog, ["log", ADDRESS, "-n", "3", ...json])
    expect(log).toMatchObject({ code: 1, stdout: "" })
    expect(log.stderr).toContain("later metadata unavailable")
    let files = 0
    const failingFilter: GitomicBackend = {
      ...backend,
      readTree: async (repo, oid, prefix) => {
        if (++files === 3) throw new Error("later tree unavailable")
        return backend.readTree(repo, oid, prefix)
      },
      readTreeExact: async (repo, oid, path) => {
        if (++files === 3) throw new Error("later tree unavailable")
        return backend.readTreeExact(repo, oid, path)
      },
    }
    const filtered = await run(failingFilter, ["log", ADDRESS, "counter", "-n", "2", ...json])
    expect(filtered).toMatchObject({ code: 1, stdout: "" })
    expect(filtered.stderr).toContain("later tree unavailable")
    const missing = "f".repeat(40)
    for (const args of [
      ["log", ADDRESS, "--at", missing],
      ["diff", ADDRESS, "--base", tip, "--at", missing],
      ["diff", ADDRESS, "--base", missing, "--at", missing],
    ]) {
      const failed = await run(backend, [...args, ...json])
      expect(failed).toMatchObject({ code: 1, stdout: "" })
      expect(failed.stderr).toContain(missing)
    }
  })
})

describe("gitomic CLI — write", () => {
  test("a path with --base creates it, and prints the landed commit oid", async () => {
    const backend = createMemBackend()

    const result = await writeOne(backend, "a.md", "one\n")
    expect(result.code).toBe(0)
    expect(result.stderr).toBe("")
    expect(result.stdout.trim().length).toBeGreaterThan(0)

    const read = await run(backend, ["read", ADDRESS, "a.md"])
    expect(read.stdout).toBe("one\n")
  })

  test("a present path with --base anchors on that base and replaces it", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "a.md", "one\n")

    const result = await writeOne(backend, "a.md", "two\n")
    expect(result.code).toBe(0)
    expect(result.stderr).toBe("")
    expect((await run(backend, ["read", ADDRESS, "a.md"])).stdout).toBe("two\n")
  })

  test("write --create refuses when the path already exists, landing nothing", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "a.md", "one\n")

    const result = await writeOne(backend, "a.md", "two\n", ["--create", "a.md"])
    expect(result.code).toBe(3)
    expect(result.stderr).toContain("edit-does-not-apply")
    expect(result.stderr).toContain("precondition=blob-absent")
    expect((await run(backend, ["read", ADDRESS, "a.md"])).stdout).toBe("one\n")
  })

  test("write --create succeeds on an absent path, same as the default create", async () => {
    const backend = createMemBackend()

    const result = await writeOne(backend, "a.md", "one\n", ["--create", "a.md"])
    expect(result.code).toBe(0)
    expect((await run(backend, ["read", ADDRESS, "a.md"])).stdout).toBe("one\n")
  })

  test("--create and --expect together for the same path is a usage error", async () => {
    const backend = createMemBackend()
    const file = await fileWith("a.md", "one\n")
    const result = await run(backend, [
      "write",
      ADDRESS,
      "-m",
      "contradiction",
      "--expect",
      `a.md=${oidOf("one\n")}`,
      "--create",
      "a.md",
      `a.md=${file}`,
    ])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("a.md")
  })

  test("several <path>=<file> pairs land as one commit", async () => {
    const backend = createMemBackend()
    const fileA = await fileWith("a.md", "a\n")
    const fileB = await fileWith("dir_b.md", "b\n")

    const result = await run(backend, [
      "write",
      ADDRESS,
      "-m",
      "two files",
      "--create",
      "a.md",
      "--create",
      "dir/b.md",
      `a.md=${fileA}`,
      `dir/b.md=${fileB}`,
    ])
    expect(result.code).toBe(0)

    expect((await run(backend, ["read", ADDRESS, "a.md"])).stdout).toBe("a\n")
    expect((await run(backend, ["read", ADDRESS, "dir/b.md"])).stdout).toBe("b\n")
  })

  test("`-` as the file reads that pair's content from stdin", async () => {
    const backend = createMemBackend()
    const stdout = capture()
    const stderr = capture()
    async function* stdinOf(): AsyncGenerator<string> {
      yield "from stdin\n"
    }
    const code = await main(["write", ADDRESS, "-m", "from stdin", "--create", "a.md", "a.md=-"], {
      backend,
      stdin: stdinOf(),
      stdout,
      stderr,
    })
    expect(code).toBe(0)
    expect((await run(backend, ["read", ADDRESS, "a.md"])).stdout).toBe("from stdin\n")
  })

  test("write with a wrong --expect refuses with exit 3 and refusal facts on stderr, landing nothing", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "a.md", "one\n")

    const result = await writeOne(backend, "a.md", "two\n", ["--expect", `a.md=${oidOf("not-this")}`])
    expect(result.code).toBe(3)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("edit-does-not-apply")
    expect(result.stderr).toContain("kind=put")
    expect(result.stderr).toContain("path=a.md")
    expect(result.stderr).toContain("precondition=blob-identical")

    expect((await run(backend, ["read", ADDRESS, "a.md"])).stdout).toBe("one\n")
  })

  test("the correct oid read from an earlier write, fed back as --expect, lands", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "a.md", "one\n")

    const replaced = await writeOne(backend, "a.md", "two\n", ["--expect", `a.md=${oidOf("one\n")}`])
    expect(replaced.code).toBe(0)
    expect((await run(backend, ["read", ADDRESS, "a.md"])).stdout).toBe("two\n")
  })

  test("two -m values join as paragraphs, as git joins them (29417)", async () => {
    const backend = createMemBackend()
    const file = await fileWith("a.md", "one\n")
    const result = await run(backend, [
      "write",
      ADDRESS,
      "-m",
      "subject line",
      "-m",
      "body paragraph",
      "--create",
      "a.md",
      `a.md=${file}`,
    ])
    expect(result.code).toBe(0)
    const commit = await backend.readCommit("repo", result.stdout.trim())
    expect(commit.message).toMatch(/^gitomic: subject line\n\nbody paragraph\n/u)
  })

  test("--writer labels the subject and remains readable without a Writer trailer", async () => {
    const backend = createMemBackend()
    const result = await writeOne(backend, "a.md", "one\n", ["--writer", "cli-test"])
    expect(result.code).toBe(0)
    const commit = await backend.readCommit("repo", result.stdout.trim())
    expect(commit.writer).toBe("cli-test")
    expect(commit.message).toMatch(/^cli-test: write a\.md\n/u)
  })

  test("--expect naming a path not being written is a usage error", async () => {
    const backend = createMemBackend()
    const file = await fileWith("a.md", "one\n")
    const result = await run(backend, [
      "write",
      ADDRESS,
      "-m",
      "mismatched expect",
      "--expect",
      `other.md=${oidOf("x")}`,
      `a.md=${file}`,
    ])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("other.md")
  })

  test("a duplicate target path in one write is a usage error", async () => {
    const backend = createMemBackend()
    const file = await fileWith("a.md", "one\n")
    const result = await run(backend, ["write", ADDRESS, "-m", "dup", `a.md=${file}`, `a.md=${file}`])
    expect(result.code).toBe(2)
  })

  test("write requires at least one <path>=<file> pair", async () => {
    const backend = createMemBackend()
    const result = await run(backend, ["write", ADDRESS, "-m", "nothing to write"])
    expect(result.code).toBe(2)
  })

  test("write fails loudly when the local file does not exist", async () => {
    const backend = createMemBackend()
    const result = await run(backend, [
      "write",
      ADDRESS,
      "-m",
      "missing file",
      "--create",
      "a.md",
      `a.md=${join(workdir, "does-not-exist.md")}`,
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("does-not-exist.md")
  })
})

describe("gitomic CLI — rm", () => {
  test("two -m values join as paragraphs, as git joins them (29417)", async () => {
    const backend = createMemBackend()
    const seeded = await writeOne(backend, "a.md", "one\n")

    const result = await run(backend, [
      "rm",
      ADDRESS,
      "--base",
      seeded.stdout.trim(),
      "-m",
      "subject line",
      "-m",
      "body paragraph",
      "a.md",
    ])
    expect(result.code).toBe(0)
    const commit = await backend.readCommit("repo", result.stdout.trim())
    expect(commit.message).toMatch(/^gitomic: subject line\n\nbody paragraph\n/u)
  })

  test("rm with an explicit --expect removes the path", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "a.md", "one\n")

    const result = await run(backend, ["rm", ADDRESS, "-m", "rm a", "--expect", `a.md=${oidOf("one\n")}`, "a.md"])
    expect(result.code).toBe(0)
    expect((await run(backend, ["read", ADDRESS, "a.md"])).code).toBe(1)
  })

  test("rm with --base reads the oid at that base and removes the path", async () => {
    const backend = createMemBackend()
    const seeded = await writeOne(backend, "a.md", "one\n")

    const result = await run(backend, ["rm", ADDRESS, "--base", seeded.stdout.trim(), "-m", "rm a", "a.md"])
    expect(result.code).toBe(0)
    expect((await run(backend, ["read", ADDRESS, "a.md"])).code).toBe(1)
  })

  test("rm removes several paths as one commit", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "a.md", "a\n")
    const seeded = await writeOne(backend, "b.md", "b\n")

    const result = await run(backend, ["rm", ADDRESS, "--base", seeded.stdout.trim(), "-m", "rm both", "a.md", "b.md"])
    expect(result.code).toBe(0)
    expect((await run(backend, ["read", ADDRESS, "a.md"])).code).toBe(1)
    expect((await run(backend, ["read", ADDRESS, "b.md"])).code).toBe(1)
  })

  test("rm on a path that was already moved out from under it (wrong --expect) refuses with exit 3, landing nothing", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "a.md", "one\n")
    await writeOne(backend, "a.md", "two\n", ["--expect", `a.md=${oidOf("one\n")}`])

    const result = await run(backend, ["rm", ADDRESS, "-m", "stale rm", "--expect", `a.md=${oidOf("one\n")}`, "a.md"])
    expect(result.code).toBe(3)
    expect(result.stderr).toContain("kind=rm")
    expect((await run(backend, ["read", ADDRESS, "a.md"])).stdout).toBe("two\n")
  })

  test("rm on an absent path with --base fails loudly (nothing at base)", async () => {
    const backend = createMemBackend()
    const base = await backend.head("repo", "refs/heads/main")
    const result = await run(backend, ["rm", ADDRESS, "--base", base, "-m", "rm missing", "missing.md"])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("missing.md")
  })

  test("rm requires at least one <path>", async () => {
    const backend = createMemBackend()
    const result = await run(backend, ["rm", ADDRESS, "-m", "nothing"])
    expect(result.code).toBe(2)
  })
})

describe("gitomic CLI — mv", () => {
  test("two -m values join as paragraphs, as git joins them (29417)", async () => {
    const backend = createMemBackend()
    const seeded = await writeOne(backend, "from.md", "body\n")

    const result = await run(backend, [
      "mv",
      ADDRESS,
      "--base",
      seeded.stdout.trim(),
      "-m",
      "subject line",
      "-m",
      "body paragraph",
      "from.md",
      "to.md",
    ])
    expect(result.code).toBe(0)
    const commit = await backend.readCommit("repo", result.stdout.trim())
    expect(commit.message).toMatch(/^gitomic: subject line\n\nbody paragraph\n/u)
  })

  test("mv with --expect moves the content and clears the source", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "from.md", "body\n")

    const result = await run(backend, ["mv", ADDRESS, "--expect", oidOf("body\n"), "-m", "mv", "from.md", "to.md"])
    expect(result.code).toBe(0)
    expect((await run(backend, ["read", ADDRESS, "from.md"])).code).toBe(1)
    expect((await run(backend, ["read", ADDRESS, "to.md"])).stdout).toBe("body\n")
  })

  test("mv refuses with exit 3 when the destination is already occupied, landing nothing", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "from.md", "body\n")
    const seeded = await writeOne(backend, "to.md", "occupied\n")

    const result = await run(backend, ["mv", ADDRESS, "--base", seeded.stdout.trim(), "-m", "mv", "from.md", "to.md"])
    expect(result.code).toBe(3)
    expect(result.stderr).toContain("kind=mv")
    expect(result.stderr).toContain("precondition=destination-absent")
    expect((await run(backend, ["read", ADDRESS, "from.md"])).stdout).toBe("body\n")
    expect((await run(backend, ["read", ADDRESS, "to.md"])).stdout).toBe("occupied\n")
  })

  test("mv fails loudly on an absent source", async () => {
    const backend = createMemBackend()
    const base = await backend.head("repo", "refs/heads/main")
    const result = await run(backend, ["mv", ADDRESS, "--base", base, "-m", "mv", "missing.md", "to.md"])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("missing.md")
  })
})

describe("gitomic CLI — apply", () => {
  test("two -m values join as paragraphs, as git joins them (29414)", async () => {
    const backend = createMemBackend()
    const putFile = await fileWith("new.md", "new content\n")
    const result = await run(backend, [
      "apply",
      ADDRESS,
      "-m",
      "subject line",
      "-m",
      "body paragraph",
      "put",
      "new.md",
      putFile,
      "--create",
    ])
    expect(result.code).toBe(0)
    const commit = await backend.readCommit("repo", result.stdout.trim())
    expect(commit.message).toMatch(/^gitomic: subject line\n\nbody paragraph\n/u)
  })

  test("put-bytes reads invalid UTF-8 from a file and commits the exact bytes", async () => {
    const backend = createMemBackend()
    const bytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0xff, 0x00)
    const path = join(workdir, "image.png")
    await writeFile(path, bytes)
    const result = await run(backend, [
      "apply",
      ADDRESS,
      "-m",
      "archive image",
      "put-bytes",
      "file/image.png",
      path,
      "--create",
    ])
    expect(result.code).toBe(0)
    const store = await open({ repo: "repo", ref: "main", writer: "test", backend })
    expect(await store.at(result.stdout.trim()).oid("file/image.png")).toBe(objectOid("blob", Buffer.from(bytes)))
    await expect(store.at(result.stdout.trim()).get("file/image.png")).rejects.toThrow("valid UTF-8")
  })

  test("put-bytes names a missing input file and lands no edit", async () => {
    const backend = createMemBackend()
    const path = join(workdir, "missing-image.png")
    const result = await run(backend, [
      "apply",
      ADDRESS,
      "-m",
      "missing image",
      "put-bytes",
      "file/image.png",
      path,
      "--create",
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(path)
    const store = await open({ repo: "repo", ref: "main", writer: "test", backend })
    expect(await store.at().has("file/image.png")).toBe(false)
  })

  test("apply lands a mixed put/append/rm/mv edit list as one commit", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "keep.md", "keep\n")
    await writeOne(backend, "gone.md", "bye\n")
    await writeOne(backend, "moved-from.md", "moving\n")
    const seeded = await writeOne(backend, "log.md", "line1\n")
    const putFile = await fileWith("new.md", "new content\n")
    const appendFile = await fileWith("log-append.md", "line2\n")

    const result = await run(backend, [
      "apply",
      ADDRESS,
      "--base",
      seeded.stdout.trim(),
      "-m",
      "mixed batch",
      "put",
      "new.md",
      putFile,
      "append",
      "log.md",
      appendFile,
      "rm",
      "gone.md",
      "mv",
      "moved-from.md",
      "moved-to.md",
    ])
    expect(result.code).toBe(0)
    expect(result.stdout.trim().length).toBeGreaterThan(0)

    expect((await run(backend, ["read", ADDRESS, "new.md"])).stdout).toBe("new content\n")
    expect((await run(backend, ["read", ADDRESS, "log.md"])).stdout).toBe("line1\nline2\n")
    expect((await run(backend, ["read", ADDRESS, "gone.md"])).code).toBe(1)
    expect((await run(backend, ["read", ADDRESS, "moved-from.md"])).code).toBe(1)
    expect((await run(backend, ["read", ADDRESS, "moved-to.md"])).stdout).toBe("moving\n")
    expect((await run(backend, ["read", ADDRESS, "keep.md"])).stdout).toBe("keep\n")
  })

  test("the overwrite-move: rm before mv frees the destination, landing both edits in one commit", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "from.md", "body\n")
    const seeded = await writeOne(backend, "to.md", "occupied\n")

    const result = await run(backend, [
      "apply",
      ADDRESS,
      "--base",
      seeded.stdout.trim(),
      "-m",
      "overwrite move",
      "rm",
      "to.md",
      "mv",
      "from.md",
      "to.md",
    ])
    expect(result.code).toBe(0)
    expect((await run(backend, ["read", ADDRESS, "to.md"])).stdout).toBe("body\n")
    expect((await run(backend, ["read", ADDRESS, "from.md"])).code).toBe(1)
  })

  test("clause order matters: mv before rm refuses because the destination is still occupied", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "from.md", "body\n")
    const seeded = await writeOne(backend, "to.md", "occupied\n")

    const result = await run(backend, [
      "apply",
      ADDRESS,
      "--base",
      seeded.stdout.trim(),
      "-m",
      "wrong order",
      "mv",
      "from.md",
      "to.md",
      "rm",
      "to.md",
    ])
    expect(result.code).toBe(3)
    expect(result.stderr).toContain("kind=mv")
    expect(result.stderr).toContain("precondition=destination-absent")
    expect((await run(backend, ["read", ADDRESS, "from.md"])).stdout).toBe("body\n")
    expect((await run(backend, ["read", ADDRESS, "to.md"])).stdout).toBe("occupied\n")
  })

  test("a refused clause aborts the whole apply, landing nothing from an earlier clause either", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "a.md", "one\n")
    await writeOne(backend, "a.md", "two\n", ["--expect", `a.md=${oidOf("one\n")}`])
    const putFile = await fileWith("b.md", "b content\n")

    // "put b.md" (clause 0) would succeed alone; "rm a.md" (clause 1) carries a
    // stale --expect (a.md moved to "two\n" above) and refuses. Because apply is
    // all-or-nothing, clause 0's put must not land either.
    const result = await run(backend, [
      "apply",
      ADDRESS,
      "-m",
      "should abort",
      "put",
      "b.md",
      putFile,
      "--create",
      "rm",
      "a.md",
      "--expect",
      oidOf("one\n"),
    ])
    expect(result.code).toBe(3)
    expect(result.stderr).toContain("kind=rm")
    expect((await run(backend, ["read", ADDRESS, "b.md"])).code).toBe(1)
    expect((await run(backend, ["read", ADDRESS, "a.md"])).stdout).toBe("two\n")
  })

  test("--base anchors auto-read at an earlier commit, refusing instead of silently using the live tip", async () => {
    const backend = createMemBackend()
    const first = await writeOne(backend, "a.md", "one\n")
    await writeOne(backend, "a.md", "two\n", ["--expect", `a.md=${oidOf("one\n")}`])
    const putFile = await fileWith("a-again.md", "three\n")

    const result = await run(backend, [
      "apply",
      ADDRESS,
      "-m",
      "stale base",
      "--base",
      first.stdout.trim(),
      "put",
      "a.md",
      putFile,
    ])
    expect(result.code).toBe(3)
    expect(result.stderr).toContain("kind=put")
    expect(result.stderr).toContain("path=a.md")
    expect(result.stderr).toContain("precondition=blob-identical")
    expect((await run(backend, ["read", ADDRESS, "a.md"])).stdout).toBe("two\n")
  })

  test("apply requires at least one clause", async () => {
    const backend = createMemBackend()
    const result = await run(backend, ["apply", ADDRESS, "-m", "nothing to do"])
    expect(result.code).toBe(2)
  })

  test("an unknown apply clause keyword fails loudly instead of being misread as a path", async () => {
    const backend = createMemBackend()
    const result = await run(backend, ["apply", ADDRESS, "-m", "bad clause", "frobnicate", "a.md"])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("frobnicate")
  })

  // 29724: a clause path is resolved against the repository ROOT, so a path composed from a cwd one level deeper
  // mints a whole new directory. The specimen was a vault-relative put of @i/10-yrd/29716-….md landed at the root
  // in the same commit its author believed was an edit (2f77738d) — and @i was ALREADY present at that base, from
  // earlier strays, so the directory that write minted was @i/10-yrd. The notice therefore names the SHALLOWEST
  // path prefix absent at --base (the top of the new subtree; everything under it is implied), which is why it
  // fires below and stays silent for an ordinary edit.
  test("a put that mints a new directory names it on stderr (29724)", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "@i/1-instruments/29619-quality-vs-cost.md", "the earlier stray\n")
    const putFile = await fileWith("stray.md", "stray\n")
    const result = await run(backend, [
      "apply",
      ADDRESS,
      "-m",
      "stray",
      "put",
      "@i/10-yrd/29716.md",
      putFile,
      "--create",
    ])
    expect(result.code).toBe(0)
    expect(result.stderr).toBe("gitomic: minted a new directory: @i/10-yrd\n")
    expect(result.stdout.trim().length).toBeGreaterThan(0)
  })

  test("a put that mints a top-level segment names that segment, and an ordinary edit prints nothing (29724)", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "docs/keep.md", "keep\n")
    const first = await fileWith("new.md", "new\n")
    const minted = await run(backend, ["apply", ADDRESS, "-m", "mint", "put", "vault/29716.md", first, "--create"])
    expect(minted.code).toBe(0)
    expect(minted.stderr).toBe("gitomic: minted a new directory: vault\n")
    const second = await fileWith("more.md", "more\n")
    const ordinary = await run(backend, ["apply", ADDRESS, "-m", "ordinary", "put", "docs/more.md", second, "--create"])
    expect(ordinary.code).toBe(0)
    expect(ordinary.stderr).toBe("")
  })

  test("a write that mints more than one directory names each on its one line (29724)", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "docs/keep.md", "keep\n")
    const first = await fileWith("one.md", "one\n")
    const second = await fileWith("two.md", "two\n")
    const result = await run(backend, [
      "apply",
      ADDRESS,
      "-m",
      "two mints",
      "put",
      "vault/one.md",
      first,
      "--create",
      "put",
      "notes/two.md",
      second,
      "--create",
    ])
    expect(result.code).toBe(0)
    expect(result.stderr).toBe("gitomic: minted new directories: vault, notes\n")
  })

  test("two absent ancestors report the shallowest one, which implies the rest (29724)", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "docs/keep.md", "keep\n")
    const putFile = await fileWith("deep.md", "deep\n")
    const result = await run(backend, ["apply", ADDRESS, "-m", "deep mint", "put", "a/b/f.md", putFile, "--create"])
    expect(result.code).toBe(0)
    // `a` is the new root of the subtree, so it is the one named; `a/b` is implied and is NOT a second line.
    expect(result.stderr).toBe("gitomic: minted a new directory: a\n")
  })
})

describe("gitomic CLI — apply keyword-named paths (./ escape)", () => {
  test("./name addresses a path spelled exactly like a clause keyword", async () => {
    const backend = createMemBackend()
    const putFile = await fileWith("put-content.md", "i am the file named put\n")

    // A bare `put` in path position would start a second clause; `./put` is the path.
    const result = await run(backend, [
      "apply",
      ADDRESS,
      "-m",
      "keyword-named path",
      "put",
      "./put",
      putFile,
      "--create",
    ])
    expect(result.code).toBe(0)

    // The escape names exactly `put` — not `./put`, which is not a valid gitomic path.
    expect((await run(backend, ["read", ADDRESS, "put"])).stdout).toBe("i am the file named put\n")
    expect((await run(backend, ["ls", ADDRESS])).stdout.trim().split("\n")).toEqual(["put"])
  })

  test("mv renames between keyword-named paths, both escaped with ./", async () => {
    const backend = createMemBackend()
    const seeded = await writeOne(backend, "rm", "body\n") // a path literally named `rm`

    const result = await run(backend, [
      "apply",
      ADDRESS,
      "--base",
      seeded.stdout.trim(),
      "-m",
      "rename keyword path",
      "mv",
      "./rm",
      "./mv",
    ])
    expect(result.code).toBe(0)
    expect((await run(backend, ["read", ADDRESS, "rm"])).code).toBe(1)
    expect((await run(backend, ["read", ADDRESS, "mv"])).stdout).toBe("body\n")
  })

  test("a bare keyword in path position is read as a new clause — the ./ escape is required", async () => {
    const backend = createMemBackend()
    const putFile = await fileWith("f.md", "x\n")

    // `put put <file>`: the second bare `put` starts a new (malformed) clause, not a path.
    const result = await run(backend, ["apply", ADDRESS, "-m", "unescaped keyword", "put", "put", putFile])
    expect(result.code).toBe(2)
  })
})

describe("gitomic CLI — --json receipt on write verbs", () => {
  test("write --json prints a one-line {oid, retries} receipt instead of the bare oid", async () => {
    const backend = createMemBackend()

    const result = await writeOne(backend, "a.md", "one\n", ["--json"])
    expect(result.code).toBe(0)
    expect(result.stderr).toBe("")
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(1)
    const receipt = JSON.parse(result.stdout.trim()) as { oid: string; retries: number }
    expect(receipt.oid).toMatch(/^[0-9a-f]{40}$/)
    expect(receipt.retries).toBe(0)
    expect((await run(backend, ["read", ADDRESS, "a.md"])).stdout).toBe("one\n")
  })

  test("rm --json prints the {oid, retries} receipt", async () => {
    const backend = createMemBackend()
    const seeded = await writeOne(backend, "a.md", "one\n")

    const result = await run(backend, [
      "rm",
      ADDRESS,
      "--base",
      seeded.stdout.trim(),
      "-m",
      "json rm",
      "--json",
      "a.md",
    ])
    expect(result.code).toBe(0)
    expect((JSON.parse(result.stdout.trim()) as { oid: string }).oid).toMatch(/^[0-9a-f]{40}$/)
  })

  test("mv --json prints the {oid, retries} receipt", async () => {
    const backend = createMemBackend()
    const seeded = await writeOne(backend, "from.md", "body\n")

    const result = await run(backend, [
      "mv",
      ADDRESS,
      "--base",
      seeded.stdout.trim(),
      "-m",
      "json mv",
      "--json",
      "from.md",
      "to.md",
    ])
    expect(result.code).toBe(0)
    expect((JSON.parse(result.stdout.trim()) as { oid: string }).oid).toMatch(/^[0-9a-f]{40}$/)
  })

  test("apply --json prints the {oid, retries} receipt", async () => {
    const backend = createMemBackend()
    const putFile = await fileWith("new.md", "new\n")

    const result = await run(backend, [
      "apply",
      ADDRESS,
      "-m",
      "json apply",
      "--json",
      "put",
      "new.md",
      putFile,
      "--create",
    ])
    expect(result.code).toBe(0)
    const receipt = JSON.parse(result.stdout.trim()) as { oid: string; retries: number }
    expect(receipt.oid).toMatch(/^[0-9a-f]{40}$/)
    expect(receipt.retries).toBe(0)
  })

  test("--json leaves a refusal facts-only on stderr (exit 3), with no JSON on stdout", async () => {
    const backend = createMemBackend()
    await writeOne(backend, "a.md", "one\n")

    const result = await writeOne(backend, "a.md", "two\n", ["--json", "--expect", `a.md=${oidOf("not-this")}`])
    expect(result.code).toBe(3)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("edit-does-not-apply")
    expect(result.stderr).toContain("kind=put")
  })
})

describe("gitomic CLI — usage errors (exit 2, never silent)", () => {
  test.each(["--help", "-h"])("%s prints every verb without opening a repository", async (flag) => {
    // A managed temporary directory may sit inside a repository; keep discovery inside this fixture.
    const env = { ...process.env, GIT_CEILING_DIRECTORIES: join(workdir, "..") }
    await expect(promisify(execFile)("git", ["rev-parse", "--git-dir"], { cwd: workdir, env })).rejects.toMatchObject({
      code: 128,
    })

    const result = await promisify(execFile)("bun", [fileURLToPath(new URL("../src/bin.ts", import.meta.url)), flag], {
      cwd: workdir,
      env,
      encoding: "utf8",
    })

    expect(result.stderr).toBe("")
    expect(result.stdout).toContain("Usage: gitomic <verb> <repo>#<ref> [args] [flags]")
    for (const verb of VERBS) expect(result.stdout).toContain(verb)
  })

  test.each(["--help", "-h"])("apply %s exits 0 with usage while -m is absent (30531)", async (flag) => {
    const env = { ...process.env, GIT_CEILING_DIRECTORIES: join(workdir, "..") }
    const result = await promisify(execFile)(
      "bun",
      [fileURLToPath(new URL("../src/bin.ts", import.meta.url)), "apply", flag],
      { cwd: workdir, env, encoding: "utf8" },
    )

    expect(result.stderr).toBe("")
    expect(result.stdout).toContain("Usage: gitomic apply <repo>#<ref>")
    expect(result.stdout).toContain("-m <message>")
    // The clause forms and flag order must match runApply's parser (review of 30531).
    expect(result.stdout).toContain("replace <path> <old-file> <new-file>")
    expect(result.stdout.indexOf("--base <oid>")).toBeLessThan(result.stdout.indexOf("<clause>..."))
    expect(result.stdout).not.toContain("<clause>... [--base")
  })

  test("write --help prints the <path>=<file> pair form its parser accepts (30531)", async () => {
    const env = { ...process.env, GIT_CEILING_DIRECTORIES: join(workdir, "..") }
    const result = await promisify(execFile)(
      "bun",
      [fileURLToPath(new URL("../src/bin.ts", import.meta.url)), "write", "--help"],
      { cwd: workdir, env, encoding: "utf8" },
    )

    expect(result.stderr).toBe("")
    expect(result.stdout).toContain("<path>=<file>...")
    expect(result.stdout).not.toContain("<path> <file>")
  })

  test.each([
    ["read", ["note.md"]],
    ["ls", []],
    ["grep", ["x"]],
    ["log", []],
    ["diff", ["--base", "0".repeat(40)]],
  ] as const)("%s refuses a 12-char --at with the malformed-oid usage error (31619)", async (verb, extra) => {
    const backend = createMemBackend()
    await writeOne(backend, "note.md", "x\n")

    const result = await run(backend, [verb, ADDRESS, ...extra, "--at", "ae5427c3a0dc"])

    expect(result.code).toBe(2)
    expect(result.stderr).toContain("expected a full 40- or 64-character lowercase hex id")
  })

  test("an unknown verb fails loudly, naming itself", async () => {
    const backend = createMemBackend()
    const result = await run(backend, ["frobnicate", ADDRESS])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("frobnicate")
  })

  test("a missing verb fails loudly", async () => {
    const backend = createMemBackend()
    const result = await run(backend, [])
    expect(result.code).toBe(2)
    expect(result.stderr.length).toBeGreaterThan(0)
  })

  test("a bad address (empty ref after '#') fails loudly", async () => {
    const backend = createMemBackend()
    const result = await run(backend, ["read", "repo#", "a.md"])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("ref")
  })

  test("a missing positional argument fails loudly, naming what is missing", async () => {
    const backend = createMemBackend()
    const result = await run(backend, ["read", ADDRESS])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("path")
  })

  test("an unrecognized flag fails loudly instead of being read as a positional", async () => {
    const backend = createMemBackend()
    const result = await run(backend, ["ls", ADDRESS, "--bogus"])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("--bogus")
  })
})

describe("gitomic CLI — stale-base overwrite prevention", () => {
  test("apply refuses whole-file replace on a multi-line file (exit 2) and preserves intervening commits", async () => {
    const backend = createMemBackend()
    const seed = await writeOne(backend, "hh.hab.tsx", "live-seats: old\nwire-dep: old\n", ["--create", "hh.hab.tsx"])
    expect(seed.code).toBe(0)
    const oldHunk = await fileWith("old-live.txt", "live-seats: old\n")
    const newHunk = await fileWith("new-live.txt", "live-seats: updated\n")
    const concurrent = await run(backend, [
      "apply",
      ADDRESS,
      "-m",
      "update live-seats",
      "replace",
      "hh.hab.tsx",
      oldHunk,
      newHunk,
    ])
    expect(concurrent.code).toBe(0)
    const tip = concurrent.stdout.trim()
    const tipFile = await fileWith("whole-old.tsx", "live-seats: updated\nwire-dep: old\n")
    const staleDraft = await fileWith("whole-new.tsx", "live-seats: old\nwire-dep: removed\n")

    const refused = await run(backend, [
      "apply",
      ADDRESS,
      "--base",
      tip,
      "-m",
      "whole-file replace",
      "replace",
      "hh.hab.tsx",
      tipFile,
      staleDraft,
    ])
    expect(refused.code).toBe(2)
    expect(refused.stderr).toContain("spans the entire multi-line file")
    expect((await run(backend, ["read", ADDRESS, "hh.hab.tsx"])).stdout).toBe("live-seats: updated\nwire-dep: old\n")

    // Surrounding whitespace difference on whole-file replace is also refused.
    const trimmedTipFile = await fileWith("whole-old-trimmed.tsx", "live-seats: updated\nwire-dep: old")
    const trimmedDraft = await fileWith("whole-new-trimmed.tsx", "live-seats: old\nwire-dep: removed")
    const trimmedRefused = await run(backend, [
      "apply",
      ADDRESS,
      "--base",
      tip,
      "-m",
      "trimmed whole-file replace",
      "replace",
      "hh.hab.tsx",
      trimmedTipFile,
      trimmedDraft,
    ])
    expect(trimmedRefused.code).toBe(2)
    expect(trimmedRefused.stderr).toContain("spans the entire multi-line file")

    // Multi-clause atomicity: an earlier valid clause does not land when a later whole-file replace refuses.
    const sideFile = await fileWith("side.md", "should not land\n")
    const multiRefused = await run(backend, [
      "apply",
      ADDRESS,
      "--base",
      tip,
      "-m",
      "atomic refusal",
      "put",
      "side.md",
      sideFile,
      "--create",
      "replace",
      "hh.hab.tsx",
      tipFile,
      staleDraft,
    ])
    expect(multiRefused.code).toBe(2)
    expect(await backend.head("repo", "refs/heads/main")).toBe(tip)
    expect((await run(backend, ["read", ADDRESS, "side.md"])).code).toBe(1)

    // Narrow-hunk replace authored against the earlier seed cleanly survives the unrelated concurrent edit.
    const narrowOld = await fileWith("old-wire.txt", "wire-dep: old\n")
    const narrowNew = await fileWith("new-wire.txt", "wire-dep: removed\n")
    const narrowOk = await run(backend, [
      "apply",
      ADDRESS,
      "--base",
      seed.stdout.trim(),
      "-m",
      "narrow-hunk wire edit",
      "replace",
      "hh.hab.tsx",
      narrowOld,
      narrowNew,
    ])
    expect(narrowOk.code).toBe(0)
    expect((await run(backend, ["read", ADDRESS, "hh.hab.tsx"])).stdout).toBe(
      "live-seats: updated\nwire-dep: removed\n",
    )
  })

  test("apply refuses unanchored put, put-bytes, rm, and mv without --base, --expect, or --create (exit 2)", async () => {
    const backend = createMemBackend()
    const seed = await writeOne(backend, "a.md", "one\n", ["--create", "a.md"])
    expect(seed.code).toBe(0)
    const draft = await fileWith("draft.md", "stale\n")

    const putRes = await run(backend, ["apply", ADDRESS, "-m", "unanchored put", "put", "a.md", draft])
    expect(putRes.code).toBe(2)
    expect(putRes.stderr).toContain("requires --base <oid>, --expect <oid>, or --create")

    const putBytesRes = await run(backend, ["apply", ADDRESS, "-m", "unanchored put-bytes", "put-bytes", "a.md", draft])
    expect(putBytesRes.code).toBe(2)
    expect(putBytesRes.stderr).toContain("requires --base <oid>, --expect <oid>, or --create")

    const rmRes = await run(backend, ["apply", ADDRESS, "-m", "unanchored rm", "rm", "a.md"])
    expect(rmRes.code).toBe(2)
    expect(rmRes.stderr).toContain("requires --base <oid> or --expect <oid>")

    const mvRes = await run(backend, ["apply", ADDRESS, "-m", "unanchored mv", "mv", "a.md", "b.md"])
    expect(mvRes.code).toBe(2)
    expect(mvRes.stderr).toContain("requires --base <oid> or --expect <oid>")

    expect((await run(backend, ["read", ADDRESS, "a.md"])).stdout).toBe("one\n")
  })

  test("standalone write, rm, and mv refuse unanchored mutations without --base, --expect, or --create (exit 2)", async () => {
    const backend = createMemBackend()
    const seed = await writeOne(backend, "a.md", "one\n", ["--create", "a.md"])
    expect(seed.code).toBe(0)
    const draft = await fileWith("draft.md", "stale\n")

    const writeRes = await run(backend, ["write", ADDRESS, "-m", "unanchored write", `a.md=${draft}`])
    expect(writeRes.code).toBe(2)
    expect(writeRes.stderr).toContain("requires --base <oid>, --expect")

    const rmRes = await run(backend, ["rm", ADDRESS, "-m", "unanchored rm", "a.md"])
    expect(rmRes.code).toBe(2)
    expect(rmRes.stderr).toContain("requires --base <oid> or --expect")

    const mvRes = await run(backend, ["mv", ADDRESS, "-m", "unanchored mv", "a.md", "b.md"])
    expect(mvRes.code).toBe(2)
    expect(mvRes.stderr).toContain("requires --base <oid> or --expect")

    expect((await run(backend, ["read", ADDRESS, "a.md"])).stdout).toBe("one\n")
  })
})
