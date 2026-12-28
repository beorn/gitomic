// @failure Git plumbing could scan all history, normalize commit metadata, or hide a real ref-update failure as contention.
// @level l1
// @consumer default shell-backend users and optional iso reader users
/**
 * @reach fs-walk <fixture-only: shell backends run against temporary Git repositories and their trace files>
 */

import { execFile, spawnSync } from "node:child_process"
import fs from "node:fs"
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { promisify } from "node:util"

import { describe, expect, test, vi } from "vitest"

import * as gitomic from "../src/index.js"
import {
  apply,
  Conflict,
  batchCheck,
  createShellBackend,
  danglingRefs,
  isMissingObjectFetchError,
  open,
  openReader,
  openRemoteRepository,
  objectOid,
} from "../src/index.js"
import type { GitomicBackend } from "../src/index.js"
import { createIsoBackend } from "../src/iso.js"
import { fetchedNamespace, isRemoteCompareAndSwapRejection, parseRefLockFailures } from "../src/shell.js"
import { appendEmptyHistory, createBareRepo, createRemoteRepos, git, gitWithInput } from "./helpers/git.js"

// @failure A public consumer cannot use the existing bounded command runner or loses a command's failure evidence.
// @level l1
// @consumer Node consumers of gitomic#runCommand, including Brain public-key verification
test("public command runner preserves command output and refuses missing or timed-out executables", async () => {
  const result = await gitomic.runCommand(
    process.execPath,
    [
      "-e",
      'process.stdin.on("data", bytes => process.stdout.write(bytes)); process.stdin.on("end", () => { process.stderr.write("command diagnostic"); process.exitCode = 7 })',
    ],
    { input: Buffer.from("command input"), timeoutMs: 5_000 },
  )
  expect(result.code).toBe(7)
  expect(result.stdout.toString()).toBe("command input")
  expect(result.stderr.toString()).toBe("command diagnostic")
  await expect(
    gitomic.runCommand(join(tmpdir(), "gitomic-required-command-does-not-exist"), [], { timeoutMs: 5_000 }),
  ).rejects.toMatchObject({ code: "ENOENT" })
  const timedOut: unknown = await gitomic
    .runCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 100 })
    .then(
      () => undefined,
      (error: unknown) => error,
    )
  expect(timedOut).toBeInstanceOf(gitomic.GitTimeout)
  // The bare runner is standalone: the whole group was stopped, and the error says exactly that.
  expect((timedOut as gitomic.GitTimeout).stopped).toBe("group")
  expect((timedOut as gitomic.GitTimeout).message).toMatch(/its process group was stopped$/)
})

// @failure An opt-in signed batch is emitted unsigned or a failed configured signer silently falls back.
// @level l1
// @consumer Brain signed-batch production through the existing shell backend
// Existing shell tests cover unsigned commits; this checks real Git signature and refusal at the public backend.
test("configured commit signing signs the exact batch and refuses an unavailable signer", async () => {
  const { repo, initial, cleanup } = await createBareRepo()
  const directory = await mkdtemp(join(tmpdir(), "gitomic-signing-"))
  try {
    const key = join(directory, "key")
    const generated = await gitomic.runCommand("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], {
      timeoutMs: 5000,
    })
    expect(generated.code, generated.stderr.toString()).toBe(0)
    await git(repo, "config", "gpg.format", "ssh")
    await git(repo, "config", "user.signingkey", key)
    const allowed = join(directory, "allowed")
    await writeFile(allowed, `gitomic@localhost ${await readFile(`${key}.pub`, "utf8")}`)
    await git(repo, "config", "gpg.ssh.allowedSignersFile", allowed)
    const input = {
      parent: initial,
      time: 946684900,
      changes: new Map([["record.md", "durable accepted record"]]),
      message: "signed batch",
      writer: "Brain",
      instance: "signing-test",
      seq: 0,
      trailers: [["Brain-Actor", "github:1"]] as const,
    }
    const backend = createShellBackend({ signing: { timeoutMs: 5000 } })
    const signed = await backend.writeCommit(repo, input)
    expect(await git(repo, "cat-file", "commit", signed)).toContain("-----BEGIN SSH SIGNATURE-----")
    await git(repo, "verify-commit", signed)
    const empty = await backend.writeCommit(repo, { ...input, changes: new Map() })
    await git(repo, "verify-commit", empty)
    expect(await git(repo, "show", `${signed}:record.md`)).toBe("durable accepted record")
    expect(await git(repo, "rev-parse", "refs/heads/main")).toBe(initial)
    await git(repo, "config", "user.signingkey", join(directory, "absent"))
    await expect(backend.writeCommit(repo, input)).rejects.toThrow(/signer.*5000/i)
    expect(await git(repo, "rev-parse", "refs/heads/main")).toBe(initial)
    const unsigned = await createShellBackend().writeCommit(repo, input)
    expect(await git(repo, "cat-file", "commit", unsigned)).not.toContain("-----BEGIN SSH SIGNATURE-----")
    await git(repo, "config", "user.signingkey", key)
    // @failure A local default overrides the caller's explicit longer signing deadline (27385).
    // Existing signer refusal coverage has no local default or slower successful signer.
    const delayedSigner = join(directory, "delayed-signer")
    await writeFile(
      delayedSigner,
      [
        "#!/usr/bin/env node",
        'const { spawnSync } = require("node:child_process")',
        "setTimeout(() => {",
        '  const result = spawnSync("ssh-keygen", process.argv.slice(2), { stdio: "inherit" })',
        "  if (result.error) throw result.error",
        "  if (result.signal) { process.kill(process.pid, result.signal); return }",
        '  if (result.status === null) throw new Error("delayed signer has no exit status")',
        "  process.exit(result.status)",
        "}, 1500)",
      ].join("\n"),
    )
    await chmod(delayedSigner, 0o755)
    await git(repo, "config", "gpg.ssh.program", delayedSigner)
    const explicitSigning = createShellBackend({ localTimeoutMs: 1000, signing: { timeoutMs: 5000 } })
    const delayedSigned = await explicitSigning.writeCommit(repo, input)
    expect(await git(repo, "cat-file", "commit", delayedSigned)).toContain("-----BEGIN SSH SIGNATURE-----")
    // @failure The explicit signing limit overrides the original absolute ceiling.
    // @level l2
    // @consumer WINDOW backend absoluteDeadlineMs (27385); ordinary local precedence cannot observe this cap.
    const absoluteSigning = createShellBackend({
      localTimeoutMs: 1000,
      signing: { timeoutMs: 5000 },
      absoluteDeadlineMs: performance.now() + 2800,
    })
    const signingOutcome = await absoluteSigning.writeCommit(repo, input).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(signingOutcome).toBeInstanceOf(Error)
    expect((signingOutcome as Error).cause).toBeInstanceOf(gitomic.GitTimeout)
    await git(repo, "config", "gpg.ssh.program", "ssh-keygen")
    await git(repo, "verify-commit", delayedSigned)
    expect(await git(repo, "rev-parse", "refs/heads/main")).toBe(initial)
    const blockedSigner = join(directory, "blocked-signer")
    await writeFile(blockedSigner, "#!/usr/bin/env node\nsetInterval(() => {}, 1000)\n")
    await chmod(blockedSigner, 0o755)
    await git(repo, "config", "gpg.ssh.program", blockedSigner)
    await expect(createShellBackend({ signing: { timeoutMs: 100 } }).writeCommit(repo, input)).rejects.toThrow(
      /signer.*100/i,
    )
    expect(await git(repo, "rev-parse", "refs/heads/main")).toBe(initial)
  } finally {
    await cleanup()
    await rm(directory, { recursive: true, force: true })
  }
})

const TRANSACTION_SEARCH_LIMIT = 1_024
const gitInitHelp = spawnSync("git", ["init", "-h"], { encoding: "utf8" })
const supportsReftable = `${gitInitHelp.stdout}${gitInitHelp.stderr}`.includes("--ref-format")
const supportsObjectFormat = `${gitInitHelp.stdout}${gitInitHelp.stderr}`.includes("--object-format")

// @failure A genesis commit names Git's virtual empty tree without storing it, so a clean cache fails fsck.
// @level l1
// @consumer event-chain roots advertised by km's kept repositories; #29438
test.each(["sha1", "sha256"])("genesis stores its required empty tree in a fresh %s repository", async (format) => {
  const directory = await mkdtemp(join(tmpdir(), "gitomic-genesis-"))
  const repo = join(directory, "state.git")
  try {
    // createBareRepo materializes the empty tree during setup and would mask this failure.
    await gitomic.runGit(["init", "--bare", `--object-format=${format}`, repo])
    const backend = createShellBackend()
    const genesis = await backend.writeGenesis!(repo)
    await git(repo, "update-ref", "refs/km/items/probe", genesis)
    const integrity = await gitomic.runGit(["--git-dir", repo, "fsck", "--full"])
    expect(integrity.code, `${integrity.stdout}\n${integrity.stderr}`).toBe(0)
    expect(await backend.writeGenesis!(repo)).toBe(genesis)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

type TraceEvent = {
  event?: string
  argv?: string[]
}

type LocalCommandEvent = {
  stage: string
  pid: number
}

function replaceEnvironment(values: Record<string, string | undefined>): () => void {
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]))
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function createGitWrapper(): Promise<{
  bin: string
  log: string
  cleanup(): Promise<void>
}> {
  const directory = await mkdtemp(join(tmpdir(), "gitomic-git-wrapper-"))
  const bin = join(directory, "bin")
  const wrapper = join(bin, "git")
  const log = join(directory, "environment.log")
  await mkdir(bin)
  await writeFile(
    wrapper,
    [
      "#!/usr/bin/env node",
      'const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs")',
      "const args = process.argv.slice(2)",
      'if (process.env.GITOMIC_FAKE_REF_OBSERVATIONS && args.includes("fetch") && args.includes("--stdin")) args.push(...readFileSync(0, "utf8").trim().split("\\n"))',
      "const commands = process.env.GITOMIC_COMMAND_LOG",
      'if (commands) appendFileSync(commands, JSON.stringify(args) + "\\n")',
      "const log = process.env.GITOMIC_GIT_ENV_LOG",
      'if (log) appendFileSync(log, `${process.env.LC_ALL ?? "<unset>"}\\n`)',
      "const fullLog = process.env.GITOMIC_GIT_FULL_ENV_LOG",
      "if (fullLog) appendFileSync(fullLog, `${JSON.stringify({ GIT_DIR: process.env.GIT_DIR, GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT, LC_ALL: process.env.LC_ALL })}\\n`)",
      'const stage = args[0] === "--version" ? "version" : args.includes("--git-common-dir") ? "resolve" : args.includes("for-each-ref") ? "refs" : args.includes("fetch") ? "fetch" : args.some((arg) => arg.startsWith("--batch-check=")) ? "held" : undefined',
      "if (stage !== undefined && process.env.GITOMIC_DELAY_STAGE === stage) {",
      '  appendFileSync(process.env.GITOMIC_DELAY_LOG, JSON.stringify({ stage, pid: process.pid }) + "\\n")',
      '  process.on("SIGTERM", () => {})',
      "  setTimeout(() => {",
      '    const output = stage === "version" ? "git version 2.39.0\\n" : stage === "resolve" ? process.env.GITOMIC_FAKE_GITDIR + "\\n" : stage === "held" ? process.env.GITOMIC_FAKE_BATCH_CHECK : process.env.GITOMIC_FAKE_LOCAL_REFS',
      "    process.stdout.write(output)",
      "    process.exit(0)",
      "  }, 8000)",
      "  return",
      "}",
      'if (args.includes("fetch") && process.env.GITOMIC_FAKE_FETCH_ERROR !== undefined) {',
      '  if (process.env.GITOMIC_FETCH_LOG) appendFileSync(process.env.GITOMIC_FETCH_LOG, "fetch\\n")',
      "  process.stderr.write(process.env.GITOMIC_FAKE_FETCH_ERROR)",
      "  process.exit(128)",
      "}",
      'if ((args.includes("fetch") || args.includes("ls-remote")) && process.env.GITOMIC_FAKE_REF_OBSERVATIONS) {',
      "  const observations = JSON.parse(process.env.GITOMIC_FAKE_REF_OBSERVATIONS)",
      "  const names = JSON.parse(process.env.GITOMIC_FAKE_REF_NAMES)",
      "  const mark = process.env.GITOMIC_FAKE_REF_MARK",
      '  let seen = existsSync(mark) ? Number(readFileSync(mark, "utf8")) : -1',
      '  if (args.includes("ls-remote")) { seen++; writeFileSync(mark, String(seen)) }',
      "  const observation = observations[Math.min(Math.max(seen, 0), observations.length - 1)]",
      "  const moving = names.at(-1)",
      '  if (args.includes("ls-remote")) {',
      '    writeFileSync(1, names.map(ref => `${ref === moving ? observation.listed : "1".repeat(40)}\\t${ref}\\n`).join(""))',
      "  } else {",
      '    for (const spec of args.filter(arg => arg.startsWith("+"))) {',
      '      const [source, destination] = spec.slice(1).split(":").map(ref => ref.replace(/\\*$/, ""))',
      "      if (!names.includes(source)) continue",
      "      if (source === moving && observation.fetched === null) {",
      "        writeFileSync(2, `fatal: couldn\u0027t find remote ref ${source}\\n`)",
      "        process.exit(128)",
      "      }",
      '      writeFileSync(1, `= ${"0".repeat(40)} ${source === moving ? observation.fetched : "1".repeat(40)} ${destination}\\n`)',
      "    }",
      "  }",
      "  process.exit(0)",
      "}",
      'if (args.includes("cat-file") && args.some((arg) => arg.startsWith("--batch-check=")) && process.env.GITOMIC_FAKE_BATCH_CHECK !== undefined) {',
      "  process.stdout.write(process.env.GITOMIC_FAKE_BATCH_CHECK)",
      "  process.exit(0)",
      "}",
      // The kept reader (42107) answers object reads with an empty commit until EOF.
      'if (args.includes("cat-file") && args.includes("--batch")) {',
      '  let pending = ""',
      '  process.stdin.on("data", (chunk) => {',
      "    pending += chunk",
      '    for (let at = pending.indexOf("\\n"); at >= 0; at = pending.indexOf("\\n")) {',
      "      pending = pending.slice(at + 1)",
      "      process.stdout.write(`${process.env.GITOMIC_FAKE_HEAD} commit 0\\n\\n`)",
      "    }",
      "  })",
      '  process.stdin.on("end", () => process.exit(0))',
      "  return",
      "}",
      // The kept ref writer (42107): start, prepare and commit answered as git answers them, and each configured
      // refusal below ends the process at a prepare with git's exit code, as a refused prepare does.
      'if (args.includes("update-ref") && args.includes("--stdin")) {',
      "  const refusal = () => {",
      "    if (process.env.GITOMIC_UPDATE_REF_ERRORS) {",
      "      const errors = JSON.parse(process.env.GITOMIC_UPDATE_REF_ERRORS)",
      "      const mark = process.env.GITOMIC_UPDATE_REF_ERRORS_MARK",
      '      const seen = existsSync(mark) ? Number(readFileSync(mark, "utf8")) : 0',
      "      writeFileSync(mark, String(seen + 1))",
      "      return seen < errors.length ? { text: errors[seen], code: 128 } : undefined",
      "    }",
      "    if (process.env.GITOMIC_UPDATE_REF_ERROR) return { text: process.env.GITOMIC_UPDATE_REF_ERROR, code: 128 }",
      '    if (process.env.GITOMIC_FAIL_UPDATE_REF === "true") return { text: "fatal: simulated persistent update-ref failure\\n", code: 1 }',
      "    return undefined",
      "  }",
      '  let pending = ""',
      '  process.stdin.on("data", (chunk) => {',
      "    pending += chunk",
      '    for (let at = pending.indexOf("\\n"); at >= 0; at = pending.indexOf("\\n")) {',
      "      const line = pending.slice(0, at)",
      "      pending = pending.slice(at + 1)",
      '      if (line === "start" || line === "commit") process.stdout.write(`${line}: ok\\n`)',
      '      if (line !== "prepare") continue',
      "      const refused = refusal()",
      '      if (refused === undefined) { process.stdout.write("prepare: ok\\n"); continue }',
      "      process.stderr.write(refused.text)",
      "      process.exit(refused.code)",
      "    }",
      "  })",
      '  process.stdin.on("end", () => process.exit(0))',
      "  return",
      "}",
      'if (args[0] === "--version") {',
      '  process.stdout.write(`git version ${process.env.GITOMIC_FAKE_GIT_VERSION ?? "2.39.0"}\\n`)',
      "  process.exit(0)",
      "}",
      'if (args.includes("--git-common-dir")) {',
      "  process.stdout.write(`${process.env.GITOMIC_FAKE_GITDIR}\\n`)",
      "  process.exit(0)",
      "}",
      'if (args.includes("ls-remote") && process.env.GITOMIC_FAKE_LS_REMOTE !== undefined) {',
      "  process.stdout.write(process.env.GITOMIC_FAKE_LS_REMOTE)",
      "  process.exit(0)",
      "}",
      'if (args.includes("push") && process.env.GITOMIC_FAKE_PUSH_REPORT !== undefined) {',
      "  setTimeout(() => { process.stdout.write(process.env.GITOMIC_FAKE_PUSH_REPORT); process.exit(0) }, 1500)",
      "  return",
      "}",
      'if (args.includes("push") && process.env.GITOMIC_HANG_PUSH === "true") {',
      "  setInterval(() => {}, 1000)",
      "  return",
      "}",
      'const updateRef = args.indexOf("update-ref")',
      // One stderr text per successive update-ref call, then success: what git says while a rival holds a ref lock
      // and then once the rival's own update has landed (hh 28492). The marker file counts the calls across processes.
      "if (updateRef >= 0 && process.env.GITOMIC_UPDATE_REF_ERRORS) {",
      "  const errors = JSON.parse(process.env.GITOMIC_UPDATE_REF_ERRORS)",
      "  const mark = process.env.GITOMIC_UPDATE_REF_ERRORS_MARK",
      '  const seen = existsSync(mark) ? Number(readFileSync(mark, "utf8")) : 0',
      "  writeFileSync(mark, String(seen + 1))",
      "  if (seen < errors.length) {",
      "    process.stderr.write(errors[seen])",
      "    process.exit(128)",
      "  }",
      "  process.exit(0)",
      "}",
      "if (updateRef >= 0 && process.env.GITOMIC_UPDATE_REF_ERROR) {",
      "  process.stderr.write(process.env.GITOMIC_UPDATE_REF_ERROR)",
      "  process.exit(128)",
      "}",
      'if (updateRef >= 0 && process.env.GITOMIC_FAIL_UPDATE_REF === "true") {',
      '  process.stderr.write("fatal: simulated persistent update-ref failure\\n")',
      "  process.exit(1)",
      "}",
      'if (args.includes("for-each-ref") && process.env.GITOMIC_FAKE_LOCAL_REFS !== undefined) {',
      "  process.stdout.write(process.env.GITOMIC_FAKE_LOCAL_REFS)",
      "  process.exit(0)",
      "}",
      'if (args.includes("for-each-ref") && process.env.GITOMIC_FAKE_HEAD !== undefined) {',
      "  const ref = args.at(-1)",
      '  if (ref === "refs/heads/main" || ref.startsWith("refs/gitomic/fetch/")) {',
      "    process.stdout.write(`${process.env.GITOMIC_FAKE_HEAD} ${ref}\\n`)",
      "  }",
      "  process.exit(0)",
      "}",
      // An unset `extensions.refStorage`, as git answers it: no output, exit 1 (the files backend).
      'if (args.includes("config") && args.includes("--get") && args.includes("extensions.refStorage")) {',
      "  process.exit(1)",
      "}",
      "process.stderr.write(`unexpected fake git arguments: ${JSON.stringify(args)}\\n`)",
      "process.exit(2)",
      "",
    ].join("\n"),
    "utf8",
  )
  await chmod(wrapper, 0o755)
  return {
    bin,
    log,
    cleanup: async () => await rm(directory, { recursive: true, force: true }),
  }
}

describe("shell backend failure boundaries", { concurrent: false }, () => {
  // @failure Large optional selections exhaust memory or mix tips observed before/after a remote move (#33403).
  // @level l1
  // @consumer km daemon production-size item acquisition through the public shell backend
  // Existing missing-ref tests use one name and cannot cross a batch or move between listing and fetch.
  test.each([
    ["stable", [{ listed: "1", fetched: "1" }], "1"],
    [
      "moves once",
      [
        { listed: "1", fetched: "2" },
        { listed: "2", fetched: "2" },
      ],
      "2",
    ],
    [
      "moves twice",
      [
        { listed: "1", fetched: "2" },
        { listed: "2", fetched: "3" },
      ],
      "error",
    ],
    [
      "vanishes once",
      [
        { listed: "1", fetched: null },
        { listed: "2", fetched: "2" },
      ],
      "2",
    ],
    [
      "vanishes twice",
      [
        { listed: "1", fetched: null },
        { listed: "2", fetched: null },
      ],
      "absent",
    ],
  ] as const)(
    "bounds named optional fetches and verifies one observation when a ref %s (#33403)",
    async (_kind, observations, outcome) => {
      const wrapper = await createGitWrapper()
      const names = Array.from({ length: 1025 }, (_, n) => `refs/km/items/i${n}`)
      const moving = names.at(-1)!
      try {
        const backend = createShellBackend({
          gitExecutable: join(wrapper.bin, "git"),
          baseEnv: {
            PATH: process.env.PATH,
            GITOMIC_COMMAND_LOG: wrapper.log,
            GITOMIC_FAKE_GITDIR: "/gitomic-named-fetch-shape.git",
            GITOMIC_FAKE_REF_NAMES: JSON.stringify(names),
            GITOMIC_FAKE_REF_MARK: `${wrapper.log}.observations`,
            GITOMIC_FAKE_LOCAL_REFS: "",
            GITOMIC_FAKE_REF_OBSERVATIONS: JSON.stringify(
              observations.map((row) => ({
                listed: row.listed.repeat(40),
                fetched: row.fetched?.repeat(40) ?? null,
              })),
            ),
          },
        })
        const fetched = backend.fetchRefs!("ignored", [...names, "refs/km/items/absent"], "origin", { absent: "omit" })
        if (outcome === "error" || outcome === "absent") {
          const failure = await fetched.then(
            () => undefined,
            (error: unknown) => error,
          )
          expect(failure).toBeInstanceOf(Error)
          expect((failure as Error).message).toContain(moving)
          expect((failure as Error).message).toContain("2".repeat(40))
          expect((failure as Error).message).toContain(outcome === "absent" ? "absent" : "3".repeat(40))
        } else {
          expect(await fetched).toEqual(
            new Map(names.sort().map((ref) => [ref, (ref === moving ? outcome : "1").repeat(40)])),
          )
        }
        const commands = (await readFile(wrapper.log, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string[])
        const fetches = commands.filter((args) => args.includes("fetch"))
        expect(commands.filter((args) => args.includes("ls-remote"))).toHaveLength(observations.length)
        // Movement occurs in the second batch: the retry must also re-fetch the first batch.
        expect(fetches).toHaveLength(observations.length * 2)
        expect(fetches.filter((args) => args.includes("--stdin"))).toHaveLength(observations.length)
        for (const args of fetches) {
          const specs = args.filter((arg) => arg.startsWith("+"))
          expect(specs.length).toBeLessThanOrEqual(1024)
          expect(specs.every((spec) => !spec.includes("*") && !spec.includes("refs/km/items/absent"))).toBe(true)
        }
      } finally {
        await wrapper.cleanup()
      }
    },
  )

  test("fails open when Git is too old for the durability contract", async () => {
    const wrapper = await createGitWrapper()
    const restore = replaceEnvironment({
      GITOMIC_FAKE_GIT_VERSION: "2.35.9",
      LC_ALL: "C",
      PATH: `${wrapper.bin}${delimiter}${process.env.PATH ?? ""}`,
    })
    try {
      await expect(createShellBackend().head("ignored", "refs/heads/main")).rejects.toThrow(
        "Git 2.36 or newer is required",
      )
    } finally {
      restore()
      await wrapper.cleanup()
    }
  })

  /** @failure Every backend asks Git its version again (hh 47867), or a cut-off or refused check counts as passed. */
  test("one passed version check serves every backend that finds the same Git", async () => {
    const [wrapper, other] = [await createGitWrapper(), await createGitWrapper()]
    const headFrom = (bin: string, version: string, options: Parameters<typeof createShellBackend>[0] = {}) =>
      createShellBackend({
        ...options,
        baseEnv: {
          ...process.env,
          GITOMIC_FAKE_GITDIR: "/tmp/gitomic-fake.git",
          GITOMIC_FAKE_GIT_VERSION: version,
          GITOMIC_FAKE_HEAD: "1".repeat(40),
          PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        },
      }).head("ignored", "refs/heads/main")
    try {
      await expect(headFrom(wrapper.bin, "2.39.0", { absoluteDeadlineMs: 1 }), "cut off").rejects.toThrow()
      await expect(headFrom(wrapper.bin, "2.35.9"), "asked again").rejects.toThrow("Git 2.36 or newer")
      await headFrom(wrapper.bin, "2.36.0")
      await headFrom(wrapper.bin, "2.35.9")
      await expect(headFrom(other.bin, "2.35.9"), "another Git").rejects.toThrow("Git 2.36 or newer")
    } finally {
      await wrapper.cleanup()
      await other.cleanup()
    }
  })

  test("accepts the standard Git for Windows version suffix", async () => {
    const wrapper = await createGitWrapper()
    const expected = "1".repeat(40)
    const restore = replaceEnvironment({
      GITOMIC_FAKE_GITDIR: "/tmp/gitomic-fake.git",
      GITOMIC_FAKE_GIT_VERSION: "2.45.2.windows.1",
      GITOMIC_FAKE_HEAD: expected,
      LC_ALL: "C",
      PATH: `${wrapper.bin}${delimiter}${process.env.PATH ?? ""}`,
    })
    try {
      await expect(createShellBackend().head("ignored", "refs/heads/main")).resolves.toBe(expected)
    } finally {
      restore()
      await wrapper.cleanup()
    }
  })

  /** @failure Git sync flags alone leave newly written object and ref directory entries outside the acknowledged syncs. */
  test("syncs object and ref directories as well as configuring durable Git writes", async () => {
    const fixture = await createBareRepo()
    const synced: string[] = []
    let failSyncAt: string | undefined
    const originalOpen = fs.promises.open.bind(fs.promises)
    const openSpy = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const handle = await originalOpen(...args)
      const sync = handle.sync.bind(handle)
      vi.spyOn(handle, "sync").mockImplementation(async () => {
        if (String(args[0]) === failSyncAt) throw new Error(`cannot sync directory ${failSyncAt}`)
        await sync()
        synced.push(String(args[0]))
      })
      return handle
    })
    try {
      const trace = join(fixture.repo, "write-durability-trace.json")
      // Traced from the store's first Git process: the kept processes (42107) start once and serve both writes.
      const traced = createShellBackend({ baseEnv: { ...process.env, GIT_TRACE2_EVENT: trace } })
      const store = await open({ repo: fixture.repo, ref: "main", writer: "durable-writer", backend: traced })
      await store.transact(async (map) => map.set("obsolete", "remove me"), "seed deletion")
      const base = await store.head()
      synced.length = 0

      await store.transact(async (map) => {
        map.set("first", "durable")
        map.set("second", "durable")
        map.set("one/two/third", "durable")
        map.delete("obsolete")
      }, "durable write")

      const events = (await readFile(trace, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as TraceEvent)
      const starts = (command: string) =>
        events.filter((event) => event.event === "start" && event.argv?.includes(command))
      for (const command of ["hash-object", "mktree", "update-ref"]) {
        expect(starts(command).length, `${command} did not run`).toBeGreaterThan(0)
        for (const event of starts(command)) {
          expect(event.argv).toContain("core.fsync=loose-object,reference")
          expect(event.argv).toContain("core.fsyncMethod=fsync")
        }
      }
      // One kept process per command for both writes: the reader, the blob and the commit writer, the tree
      // writer, and the ref writer, which runs each publish as one `--stdin` transaction.
      expect(starts("cat-file")).toHaveLength(1)
      expect(starts("hash-object")).toHaveLength(2)
      expect(starts("mktree")).toHaveLength(1)
      expect(starts("update-ref")).toHaveLength(1)
      expect(starts("update-ref")[0]?.argv).toContain("--stdin")
      // No whole-tree index (27155), no commit-tree for an unsigned commit, and no history walk to find what a
      // write made: the objects synced are the ones it wrote.
      expect(starts("read-tree")).toHaveLength(0)
      expect(starts("commit-tree")).toHaveLength(0)
      expect(starts("rev-list")).toHaveLength(0)
      if (process.platform !== "linux") return
      const committed = await store.head()
      const objects = (
        await git(fixture.repo, "rev-list", "--objects", "--no-object-names", committed, `^${base}`)
      ).split("\n")
      for (const oid of objects) expect(synced).toContain(join(fixture.repo, "objects", oid.slice(0, 2)))
      expect(synced).toContain(join(fixture.repo, "objects"))
      expect(synced).toContain(join(fixture.repo, "refs", "heads"))
      expect(synced).toContain(join(fixture.repo, "refs"))
      expect(synced).toContain(fixture.repo)
      expect(synced.indexOf(join(fixture.repo, "objects"))).toBeLessThan(
        synced.indexOf(join(fixture.repo, "refs", "heads")),
      )

      synced.length = 0
      const refs = ["refs/km/retained/heads/main", "refs/km/writes/2026-09-30", "refs/km/landed/writes/2026-09-30"]
      await createShellBackend().publish!(
        fixture.repo,
        refs.map((ref) => ({ ref, expect: "0".repeat(40), oid: committed })),
      )
      for (const ref of refs) {
        let directory = dirname(join(fixture.repo, ref))
        while (directory !== fixture.repo) {
          expect(synced).toContain(directory)
          directory = dirname(directory)
        }
      }
      expect(synced).toContain(fixture.repo)
      failSyncAt = join(fixture.repo, "refs", "km", "writes")
      await expect(
        createShellBackend().publish!(fixture.repo, [
          { ref: "refs/km/writes/2026-10-01", expect: "0".repeat(40), oid: committed },
        ]),
      ).rejects.toThrow("cannot sync directory")
      failSyncAt = undefined

      // Repeated retention must succeed after Git has packed and pruned the
      // loose ref directories. The original durability cases leave refs loose.
      await git(fixture.repo, "pack-refs", "--all", "--prune")
      const backendForPacked = createShellBackend()
      const retained = refs.map((ref) => ({ ref, expect: "0".repeat(40), oid: committed }))
      await expect(backendForPacked.publish!(fixture.repo, retained)).resolves.toEqual({
        outcomes: refs.map((ref) => ({ ref, outcome: "unchanged" })),
      })
      await expect(backendForPacked.compareAndSwap(fixture.repo, refs[0]!, committed, committed)).resolves.toBe(
        "swapped",
      )
      synced.length = 0
      const freshRef = "refs/km/fresh/nested/retained"
      await expect(
        backendForPacked.publish!(fixture.repo, [
          ...retained,
          { ref: freshRef, expect: "0".repeat(40), oid: committed },
        ]),
      ).resolves.toEqual({
        outcomes: [...refs.map((ref) => ({ ref, outcome: "unchanged" })), { ref: freshRef, outcome: "updated" }],
      })
      expect(synced).toContain(join(fixture.repo, "refs", "km", "fresh", "nested"))
      for (const ref of [...refs, freshRef]) expect(await git(fixture.repo, "rev-parse", ref)).toBe(committed)

      synced.length = 0
      const cacheDir = join(fixture.repo, "kept-cache", "nested")
      using kept = await openRemoteRepository(fixture.repo, { cacheDir, seed: fixture.repo })
      expect(synced).toContain(kept.repo)
      expect(synced).toContain(cacheDir)
      expect(synced).toContain(dirname(cacheDir))
      expect(synced).toContain(fixture.repo)

      synced.length = 0
      const remoteRef = "refs/km/remote/cache/probe"
      const backend = createShellBackend()
      await expect(
        backend.compareAndSwapRemote!(kept.repo, remoteRef, committed, "0".repeat(40), "origin"),
      ).resolves.toEqual({ landed: true, kept: "swapped" })
      expect(synced).toContain(join(kept.repo, "refs", "km", "remote", "cache"))
      expect(synced).toContain(kept.repo)

      synced.length = 0
      expect(await backend.fetchRemote!(kept.repo, remoteRef, "origin")).toBe(committed)
      expect(synced).toContain(join(kept.repo, "refs"))
      expect(synced).toContain(kept.repo)
      expect(await git(kept.repo, "for-each-ref", "refs/gitomic/fetch/")).toBe("")
    } finally {
      openSpy.mockRestore()
      await fixture.cleanup()
    }
  })

  test.runIf(supportsReftable)("transacts in a reftable repository without a ref-storage special case", async () => {
    const fixture = await createBareRepo({ refFormat: "reftable" })
    try {
      const store = await open({ repo: fixture.repo, ref: "main", writer: "reftable-writer" })

      const committed = await store.transact(async (map) => map.set("value", "reftable"), "write reftable state")

      expect(await store.head()).toBe(committed.oid)
      expect(await store.at().get("value")).toBe("reftable")
      expect(await git(fixture.repo, "for-each-ref", "refs/gitomic")).toBe("")
    } finally {
      await fixture.cleanup()
    }
  })

  // Each write reports whether it reused the candidate's tree or built one (39597); the trees are written on one kept
  // `mktree` (42107), so its process count no longer says how many trees were built.
  test.each([
    { edit: "unchanged", reused: [false, true] },
    { edit: "materialized again", reused: [false, false, true] },
    { edit: "after materialization", reused: [false, false] },
  ])("lands the effective candidate tree without rebuilding it when $edit", async ({ edit, reused }) => {
    const fixture = await createBareRepo()
    try {
      const reports: gitomic.WriteCommitStats[] = []
      const backend = createShellBackend({ onWriteCommit: (stats) => reports.push(stats) })
      const store = await open({ repo: fixture.repo, ref: "main", backend })
      let candidate: string | undefined
      const landed = await store.transact(async (map) => map.set("docs/a.md", "original\n"), "Land the proposed tree", {
        candidate: async (context) => {
          candidate = await context.materialize()
          if (edit !== "unchanged") context.map.set("docs/a.md", "derived\n")
          if (edit === "materialized again") candidate = await context.materialize()
          return { report: [] }
        },
      })
      expect(candidate).toBeDefined()
      expect(landed.oid).not.toBe(candidate)
      expect(await store.at(landed.oid).get("docs/a.md")).toBe(edit === "unchanged" ? "original\n" : "derived\n")
      const tree = (oid: string) => git(fixture.repo, "show", "-s", "--format=%T", oid)
      if (edit === "after materialization") expect(await tree(landed.oid)).not.toBe(await tree(candidate!))
      else expect(await tree(landed.oid)).toBe(await tree(candidate!))
      expect(reports.map((report) => report.reuse)).toEqual(reused)
    } finally {
      await fixture.cleanup()
    }
  })

  // @failure The production reuse claim and a tree build's child count cannot be read from a live daemon: the
  // counter is absent from the write's report, or it counts something other than the write's own git children.
  // @level l1
  // @consumer km daemon write telemetry (39597)
  test("reports each write's git children and whether its candidate tree was reused", async () => {
    const fixture = await createBareRepo()
    try {
      const reports: gitomic.WriteCommitStats[] = []
      const backend = createShellBackend({ onWriteCommit: (stats) => reports.push(stats) })
      const store = await open({ repo: fixture.repo, ref: "main", backend })
      await store.transact(async (map) => map.set("docs/a.md", "original\n"), "Seed the tree")
      expect(reports).toHaveLength(1)
      const seed = reports[0]!
      expect(seed.reuse).toBe(false)
      expect(seed.children).toBeGreaterThan(1)

      reports.length = 0
      await store.transact(async (map) => map.set("docs/b.md", "derived\n"), "Land the proposed tree", {
        candidate: async (context) => {
          await context.materialize()
          return { report: [] }
        },
      })
      expect(reports).toHaveLength(2)
      expect(reports[0]!.reuse).toBe(false)
      expect(reports[1]).toMatchObject({ reuse: true })
      // The kept processes the seed started serve both later writes: neither starts a Git process (42107).
      expect(reports[0]!.children).toBe(0)
      expect(reports[1]!.children).toBe(0)
    } finally {
      await fixture.cleanup()
    }
  })

  test.runIf(supportsObjectFormat)("supports SHA-256 object ids in the shell backend", async () => {
    const fixture = await createBareRepo({ objectFormat: "sha256" })
    try {
      const store = await open({ repo: fixture.repo, ref: "main", writer: "sha256-shell" })

      const written = await store.transact(async (map) => map.set("value", "sha256"), "write SHA-256 state")
      expect(written.oid).toMatch(/^[0-9a-f]{64}$/)
      expect(await store.at().get("value")).toBe("sha256")

      const removed = await store.transact(async (map) => map.delete("value"), "delete SHA-256 state")
      expect(removed.oid).toMatch(/^[0-9a-f]{64}$/)
      expect(await store.at().has("value")).toBe(false)
    } finally {
      await fixture.cleanup()
    }
  })

  test.each(["sha1", "sha256"] as const)(
    "snapshot oids match native %s Git for text and binary bytes",
    async (objectFormat) => {
      const fixture = await createBareRepo({ objectFormat })
      try {
        // Native Git supplies the independent identity oracle, including bytes
        // that Snapshot.get cannot decode. The mem-only oid tests cannot prove it.
        const textOid = await gitWithInput(fixture.repo, "native text\n", "hash-object", "-w", "--stdin")
        const binaryOid = await gitWithInput(
          fixture.repo,
          Uint8Array.of(0xff, 0xfe, 0x00, 0x80),
          "hash-object",
          "-w",
          "--stdin",
        )
        // 26450: a caller preparing visible bytes needs the repository's format, not a HEAD/blob read.
        // Snapshot/transaction coverage alone never requests this public cached property or hash export.
        const trace = join(fixture.repo, "object-format-trace.json")
        const backend = createShellBackend({ baseEnv: { ...process.env, GIT_TRACE2_EVENT: trace } })
        expect(await Promise.all([backend.objectFormat(fixture.repo), backend.objectFormat(fixture.repo)])).toEqual([
          objectFormat,
          objectFormat,
        ])
        expect(await backend.objectFormat(fixture.repo)).toBe(objectFormat)
        const starts = (await readFile(trace, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as TraceEvent)
          .filter((event) => event.event === "start")
        expect(starts.filter((event) => event.argv?.includes("--show-object-format=storage"))).toHaveLength(1)
        expect(
          starts.filter((event) => event.argv?.some((arg) => ["HEAD", "cat-file", "show", "ls-tree"].includes(arg))),
        ).toHaveLength(0)
        expect(objectOid("blob", Buffer.from("native text\n"), objectFormat)).toBe(textOid)
        expect(objectOid("blob", Buffer.from([0xff, 0xfe, 0x00, 0x80]), objectFormat)).toBe(binaryOid)
        const tree = await gitWithInput(
          fixture.repo,
          `100644 blob ${textOid}\ttext\n100644 blob ${binaryOid}\tbinary\n`,
          "mktree",
        )
        const commit = await git(fixture.repo, "commit-tree", tree, "-p", fixture.initial, "-m", "native blobs")
        const store = await open({ repo: fixture.repo, ref: "main", writer: "native-oids" })
        const snapshot = store.at(commit)

        expect.soft(await snapshot.oid("text")).toBe(textOid)
        expect.soft(await snapshot.oid("binary")).toBe(binaryOid)
        await expect(snapshot.get("binary")).rejects.toThrow("valid UTF-8")
        expect(await snapshot.oid("missing")).toBeUndefined()
      } finally {
        await fixture.cleanup()
      }
    },
  )

  test.each(["sha1", "sha256"] as const)("apply accepts native %s anchors for put, mv and rm", async (objectFormat) => {
    const fixture = await createBareRepo({ objectFormat })
    try {
      const store = await open({ repo: fixture.repo, ref: "main", writer: "native-apply" })
      const written = await store.transact(async (map) => map.set("value", "before\n"), "seed native anchor")
      const beforeOid = await git(fixture.repo, "rev-parse", `${written.oid}:value`)
      // The attempted head selects the hash, never the expectation's format.
      await expect(
        apply(
          store,
          written.oid,
          [{ kind: "put", path: "value", content: "wrong\n", expect: "0".repeat(objectFormat === "sha256" ? 40 : 64) }],
          "refuse wrong-format anchor",
        ),
      ).rejects.toMatchObject({ code: "edit-does-not-apply", actual: beforeOid, head: written.oid })
      expect(await store.head()).toBe(written.oid)
      // A native anchor must work independently of Snapshot.oid; matching
      // read-side and write-side mistakes must not make this control green.
      const replaced = await apply(
        store,
        written.oid,
        [{ kind: "put", path: "value", content: "after\n", expect: beforeOid }],
        "replace native anchor",
      )
      expect(await store.at(replaced.oid).get("value")).toBe("after\n")
      const afterOid = await git(fixture.repo, "rev-parse", `${replaced.oid}:value`)
      const moved = await apply(
        store,
        replaced.oid,
        [{ kind: "mv", from: "value", to: "moved", expect: afterOid }],
        "move native anchor",
      )
      expect(await git(fixture.repo, "rev-parse", `${moved.oid}:moved`)).toBe(afterOid)
      expect(await store.at(moved.oid).has("value")).toBe(false)
      const removed = await apply(
        store,
        moved.oid,
        [{ kind: "rm", path: "moved", expect: afterOid }],
        "remove native anchor",
      )
      expect(await store.at(removed.oid).has("moved")).toBe(false)
    } finally {
      await fixture.cleanup()
    }
  })

  test.each([
    { name: "shell", createBackend: createShellBackend },
    { name: "iso", createBackend: createIsoBackend },
  ])("$name reads ordinary/root metadata and walks the first parent of a real merge", async ({ createBackend }) => {
    const fixture = await createBareRepo()
    try {
      const tree = await git(fixture.repo, "rev-parse", `${fixture.initial}^{tree}`)
      const message = "ordinary subject\n\nfull body with ünicode\n\n"
      // Distinct clocks make using author time instead of committer time fail.
      const first = await gitWithInput(
        fixture.repo,
        `tree ${tree}\nparent ${fixture.initial}\nauthor Author <author@example.invalid> 946684801 +0000\ncommitter Committer <committer@example.invalid> 946684900 +0000\n\n${message}`,
        "hash-object",
        "-t",
        "commit",
        "-w",
        "--stdin",
      )
      const side = await git(fixture.repo, "commit-tree", tree, "-p", fixture.initial, "-m", "side")
      const merge = await git(fixture.repo, "commit-tree", tree, "-p", first, "-p", side, "-m", "merge")
      const backend = createBackend()
      const reader = await openReader({ repo: fixture.repo, backend })
      const history = await reader.log({ from: merge })
      expect(history.map(({ oid }) => oid)).toEqual([merge, first, fixture.initial])
      expect(history[1]).toEqual({
        oid: first,
        parent: fixture.initial,
        parents: [fixture.initial],
        trailers: [],
        message,
        writer: null,
        instance: null,
        seq: null,
        provenance: null,
        author: { name: "Author", email: "author@example.invalid" },
        committer: { name: "Committer", email: "committer@example.invalid" },
        timestamp: 946_684_900,
      })
      expect(history[2]).toEqual({
        oid: fixture.initial,
        parent: null,
        parents: [],
        trailers: [],
        message: "initial\n",
        writer: null,
        instance: null,
        seq: null,
        provenance: null,
        author: { name: "gitomic", email: "gitomic@localhost" },
        committer: { name: "gitomic", email: "gitomic@localhost" },
        timestamp: 946_684_800,
      })
      const partialMessage = "partial\n\nGitomic-Writer: ordinary-writer\n"
      const partial = await gitWithInput(fixture.repo, partialMessage, "commit-tree", tree, "-p", first)
      expect(await backend.readCommit(fixture.repo, partial)).toMatchObject({
        message: partialMessage,
        writer: "ordinary-writer",
        instance: null,
        seq: null,
        provenance: null,
        author: { name: "gitomic", email: "gitomic@localhost" },
        committer: { name: "gitomic", email: "gitomic@localhost" },
      })
      const provenanceMessage =
        "provenance\n\nGitomic-Actor: original-actor\nGitomic-Actor-Session: 0198b5e8-cdd2-7a63-8a81-2fdc8144e6a4\nGitomic-Actor-Generation: 7\nGitomic-Actor-Run: run-0198b5e8\n"
      const provenanceCommit = await gitWithInput(fixture.repo, provenanceMessage, "commit-tree", tree, "-p", first)
      await expect(backend.readCommit(fixture.repo, provenanceCommit)).resolves.toMatchObject({
        provenance: {
          actor: "original-actor",
          session: "0198b5e8-cdd2-7a63-8a81-2fdc8144e6a4",
          generation: 7,
          run: "run-0198b5e8",
        },
      })
      // Missing fields are null; recognized present values must not be silently lost.
      for (const trailer of [
        "Gitomic-Seq: nope",
        "Gitomic-Seq: -1",
        "Gitomic-Seq: 9007199254740992",
        "Gitomic-Instance: ",
        "Gitomic-Writer: a\nGitomic-Writer: b",
        "Gitomic-Actor: original-actor",
        "Gitomic-Actor: original-actor\nGitomic-Actor-Session: session\nGitomic-Actor-Generation: -1",
        "Gitomic-Actor: original-actor\nGitomic-Actor-Session: session\nGitomic-Actor-Generation: nope",
        "Gitomic-Actor: original-actor\nGitomic-Actor-Session: session\nGitomic-Actor-Generation: 9007199254740992",
        "Gitomic-Actor: original-actor\nGitomic-Actor-Session: session\nGitomic-Actor-Generation: 1\nGitomic-Actor: another-actor",
        "Gitomic-Actor: original-actor\nGitomic-Actor-Session: session\nGitomic-Actor-Generation: 1\nGitomic-Actor-Run: \u0001",
      ]) {
        const malformed = await gitWithInput(
          fixture.repo,
          `bad metadata\n\n${trailer}\n`,
          "commit-tree",
          tree,
          "-p",
          first,
        )
        await expect(backend.readCommit(fixture.repo, malformed)).rejects.toThrow("Gitomic-")
      }
      await expect(backend.readCommit(fixture.repo, "f".repeat(40))).rejects.toThrow()
      await expect(backend.readCommit(fixture.repo, tree)).rejects.toThrow()
    } finally {
      await fixture.cleanup()
    }
  })

  test("finds an acknowledged transaction with one bounded history process", async () => {
    const fixture = await createBareRepo()
    const previousTrace = process.env.GIT_TRACE2_EVENT
    try {
      const shell = createShellBackend()
      const instances: string[] = []
      const backend: GitomicBackend = {
        ...shell,
        writeCommit: async (repo, input) => {
          instances.push(input.instance)
          return await shell.writeCommit(repo, input)
        },
      }
      const store = await open({ repo: fixture.repo, ref: "main", writer: "worker-a", backend })
      const first = await store.transact(async (map) => map.set("first", "1"), "first")
      await store.transact(async (map) => map.set("second", "2"), "second")
      const trace = join(fixture.repo, "find-transaction-trace.json")
      process.env.GIT_TRACE2_EVENT = trace

      const found = await createShellBackend().findTransaction(
        fixture.repo,
        await store.head(),
        fixture.initial,
        instances[0] as string,
        0,
      )

      expect(found).toBe(first.oid)
      const events = (await readFile(trace, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as TraceEvent)
      const starts = events.filter((event) => event.event === "start")
      const revLists = starts.filter((event) => event.argv?.includes("rev-list"))
      const messageShows = starts.filter(
        (event) => event.argv?.includes("show") && event.argv.some((argument) => argument.includes("%B")),
      )
      expect(revLists).toHaveLength(1)
      expect(revLists[0]?.argv).toContain(`--max-count=${TRANSACTION_SEARCH_LIMIT + 1}`)
      expect(revLists[0]?.argv?.some((argument) => argument.startsWith("--format="))).toBe(true)
      expect(messageShows).toHaveLength(0)
    } finally {
      if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT
      else process.env.GIT_TRACE2_EVENT = previousTrace
      await fixture.cleanup()
    }
  })

  test("fails loudly when a receipt search runs past its horizon without reaching its base", async () => {
    const fixture = await createBareRepo()
    try {
      await appendEmptyHistory(fixture.repo, fixture.initial, TRANSACTION_SEARCH_LIMIT + 1)
      const backend = createShellBackend()
      const tip = await backend.head(fixture.repo, "refs/heads/main")

      await expect(backend.findTransaction(fixture.repo, tip, fixture.initial, "missing-instance", 1)).rejects.toThrow(
        `exceeded ${TRANSACTION_SEARCH_LIMIT} first-parent commits`,
      )
    } finally {
      await fixture.cleanup()
    }
  }, 30_000)

  test("reads only the commits after its base, however deep the history is", async () => {
    const fixture = await createBareRepo()
    try {
      await appendEmptyHistory(fixture.repo, fixture.initial, TRANSACTION_SEARCH_LIMIT + 1)
      const backend = createShellBackend()
      const tip = await backend.head(fixture.repo, "refs/heads/main")

      await expect(backend.findTransaction(fixture.repo, tip, tip, "missing-instance", 1)).resolves.toBeUndefined()
    } finally {
      await fixture.cleanup()
    }
  }, 30_000)

  /** @failure Invalid local command deadlines silently produce unbounded Git subprocesses.
   * @level l0
   * @consumer createShellBackend localTimeoutMs for the retained WINDOW owner (27385).
   * Existing SIGTERM policy/remote timeout tests do not validate the local default.
   */
  test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, "3000", null])(
    "rejects an invalid local command timeout %j at construction",
    (localTimeoutMs) => {
      expect(() => Reflect.apply(createShellBackend, undefined, [{ localTimeoutMs }])).toThrow(/localTimeoutMs/u)
    },
  )

  /** @failure A per-command limit refreshes a retained WINDOW's original deadline.
   * @level l2
   * @consumer The approved absoluteDeadlineMs ceiling (27385, CTO deffc362).
   * Existing local limits do not refuse a later command before spawn or cap an explicit remote limit.
   */
  test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, "3000", null])(
    "rejects an invalid absolute deadline %j at construction",
    (absoluteDeadlineMs) => {
      expect(() => Reflect.apply(createShellBackend, undefined, [{ absoluteDeadlineMs }])).toThrow(
        /absoluteDeadlineMs/u,
      )
    },
  )

  test("refuses an expired absolute deadline before the first native spawn", async () => {
    const wrapper = await createGitWrapper()
    try {
      const backend: GitomicBackend = Reflect.apply(createShellBackend, undefined, [
        {
          gitExecutable: join(wrapper.bin, "git"),
          baseEnv: { PATH: process.env.PATH, GITOMIC_GIT_ENV_LOG: wrapper.log },
          absoluteDeadlineMs: Math.max(1, performance.now() - 1),
        },
      ])
      await expect(backend.listRefs!("ignored", "refs/heads/")).rejects.toMatchObject({
        name: "AbsoluteDeadlineExpired",
        message: expect.stringMatching(/deadline=.*now=.*command=/u),
      })
      expect(fs.existsSync(wrapper.log)).toBe(false)
    } finally {
      await wrapper.cleanup()
    }
  })

  test("surfaces a later fetch deadline refusal unchanged without retry or diagnosis", async () => {
    const wrapper = await createGitWrapper()
    const absoluteDeadlineMs = performance.now() + 10_000
    try {
      const backend: GitomicBackend = Reflect.apply(createShellBackend, undefined, [
        {
          gitExecutable: join(wrapper.bin, "git"),
          baseEnv: {
            PATH: process.env.PATH,
            GITOMIC_GIT_ENV_LOG: wrapper.log,
            GITOMIC_FAKE_GITDIR: "/tmp/gitomic-absolute-deadline.git",
            GITOMIC_FAKE_LOCAL_REFS: `${"1".repeat(40)} refs/heads/main\n`,
            GITOMIC_FAKE_FETCH_ERROR: "fatal: bad object refs/km/lost",
          },
          absoluteDeadlineMs,
        },
      ])
      await backend.listRefs!("ignored", "refs/heads/")
      const before = await readFile(wrapper.log, "utf8")
      const clock = vi.spyOn(performance, "now").mockReturnValue(absoluteDeadlineMs)
      try {
        await expect(backend.fetchRefs!("ignored", ["refs/heads/main"], "origin")).rejects.toMatchObject({
          name: "AbsoluteDeadlineExpired",
          message: expect.stringMatching(/deadline=.*now=.*command=.*fetch/u),
        })
        expect(await readFile(wrapper.log, "utf8")).toBe(before)
      } finally {
        clock.mockRestore()
      }
    } finally {
      await wrapper.cleanup()
    }
  })

  /** @failure A scratch ref the release cannot delete stays unnamed, and its refusal replaces the fetch's own error.
   * @level l2
   * @consumer The fetch scratch namespace (hh 45811); no other row drives a refused release after a failed fetch.
   */
  test("names the scratch ref it could not release, and keeps the fetch error", async () => {
    const wrapper = await createGitWrapper()
    const baseEnv = {
      PATH: process.env.PATH,
      GITOMIC_FAKE_GITDIR: "/tmp/gitomic-scratch-release.git",
      GITOMIC_FAKE_HEAD: "2".repeat(40),
      GITOMIC_FAKE_FETCH_ERROR: "fatal: the fetch died\n",
      GITOMIC_FAIL_UPDATE_REF: "true",
    }
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    try {
      const backend = createShellBackend({ gitExecutable: join(wrapper.bin, "git"), baseEnv })
      await expect(backend.fetchRemote!("ignored", "refs/heads/main", "origin")).rejects.toThrow(/the fetch died/u)
      const said = stderr.mock.calls.map(([chunk]) => String(chunk)).join("")
      expect(said).toMatch(/in \S+: cannot release temporary fetch ref refs\/gitomic\/fetch\/[0-9a-f-]{36}/u)
      expect(said).toMatch(/simulated persistent update-ref failure/u)
    } finally {
      stderr.mockRestore()
      await wrapper.cleanup()
    }
  })

  /** @failure A later internal resolver command starts after the original deadline or retries its cached refusal.
   * @level l2
   * @consumer WINDOW absoluteDeadlineMs; the expired-first-spawn and later-public-fetch cases never cross an internal await.
   * Native version completes; its journal advances the parent's test clock before native resolution can spawn.
   */
  test("refuses a late internal command and preserves the cached resolver refusal", async () => {
    const wrapper = await createGitWrapper()
    const absoluteDeadlineMs = performance.now() + 10_000
    const originalNow = performance.now.bind(performance)
    const clock = vi
      .spyOn(performance, "now")
      .mockImplementation(() => (fs.existsSync(wrapper.log) ? absoluteDeadlineMs : originalNow()))
    try {
      const backend = createShellBackend({
        gitExecutable: join(wrapper.bin, "git"),
        baseEnv: {
          PATH: process.env.PATH,
          GITOMIC_COMMAND_LOG: wrapper.log,
          GITOMIC_FAKE_GITDIR: "/tmp/gitomic-late-internal.git",
          GITOMIC_FAKE_LOCAL_REFS: `${"1".repeat(40)} refs/heads/main\n`,
        },
        absoluteDeadlineMs,
      })
      const capture = () =>
        backend.listRefs!("ignored", "refs/heads/").then(
          () => undefined,
          (error: unknown) => error,
        )
      const first = await capture()
      expect(first).toMatchObject({
        name: "AbsoluteDeadlineExpired",
        message: expect.stringMatching(/command=.*--git-common-dir/u),
      })
      expect(await capture()).toBe(first)
      expect(
        (await readFile(wrapper.log, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toEqual([["--version"]])
    } finally {
      clock.mockRestore()
      await wrapper.cleanup()
    }
  })

  /** @failure Missing-object diagnosis wraps an absolute refusal after the initial native fetch fails.
   * @level l2
   * @consumer WINDOW absoluteDeadlineMs; rejecting fetch before spawn never reaches the diagnosis catch.
   */
  test("preserves an absolute deadline refusal reached inside fetch diagnosis", async () => {
    const wrapper = await createGitWrapper()
    const fetched = `${wrapper.log}.fetch`
    const absoluteDeadlineMs = performance.now() + 10_000
    const originalNow = performance.now.bind(performance)
    const clock = vi
      .spyOn(performance, "now")
      .mockImplementation(() => (fs.existsSync(fetched) ? absoluteDeadlineMs : originalNow()))
    try {
      const backend = createShellBackend({
        gitExecutable: join(wrapper.bin, "git"),
        baseEnv: {
          PATH: process.env.PATH,
          GITOMIC_COMMAND_LOG: wrapper.log,
          GITOMIC_FETCH_LOG: fetched,
          GITOMIC_FAKE_GITDIR: "/tmp/gitomic-absolute-diagnosis.git",
          GITOMIC_FAKE_LOCAL_REFS: `${"1".repeat(40)} refs/km/lost\n`,
          GITOMIC_FAKE_FETCH_ERROR: "fatal: bad object refs/km/lost",
        },
        absoluteDeadlineMs,
      })
      await expect(backend.fetchRefs!("ignored", ["refs/heads/main"], "origin")).rejects.toMatchObject({
        name: "AbsoluteDeadlineExpired",
        message: expect.stringMatching(/command=.*for-each-ref/u),
      })
      const commands = (await readFile(wrapper.log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[])
      expect(commands.filter((args) => args.includes("fetch"))).toHaveLength(1)
      expect(commands.at(-1)).toContain("fetch")
      expect(
        commands.some(
          (args) => args.includes("for-each-ref") || args.includes("cat-file") || args.includes("ls-remote"),
        ),
      ).toBe(false)
    } finally {
      clock.mockRestore()
      await wrapper.cleanup()
    }
  })

  test.skipIf(process.platform !== "linux").each(["refs", "fetch"])(
    "caps a TERM-resistant %s command with the original absolute deadline",
    async (stage) => {
      const wrapper = await createGitWrapper()
      try {
        const backend: GitomicBackend = Reflect.apply(createShellBackend, undefined, [
          {
            gitExecutable: join(wrapper.bin, "git"),
            baseEnv: {
              PATH: process.env.PATH,
              GITOMIC_FAKE_GITDIR: "/tmp/gitomic-absolute-deadline.git",
              GITOMIC_FAKE_LOCAL_REFS: `${"1".repeat(40)} refs/heads/main\n`,
              GITOMIC_DELAY_STAGE: stage,
              GITOMIC_DELAY_LOG: wrapper.log,
            },
            localTimeoutMs: 10_000,
            remoteTimeoutMs: 10_000,
            absoluteDeadlineMs: performance.now() + 3500,
          },
        ])
        const started = performance.now()
        const outcome = await (
          stage === "refs"
            ? backend.listRefs!("ignored", "refs/heads/")
            : backend.fetchRefs!("ignored", ["refs/heads/main"], "origin")
        ).then(
          () => undefined,
          (error: unknown) => error,
        )
        expect(outcome).toBeInstanceOf(gitomic.GitTimeout)
        expect(performance.now() - started).toBeLessThan(4500)
        const events = (await readFile(wrapper.log, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as LocalCommandEvent)
        expect(events).toHaveLength(1)
        expect(events[0]?.stage).toBe(stage)
      } finally {
        await wrapper.cleanup()
      }
    },
    12_000,
  )

  /** @failure Local version, repository resolution and ref reads outlive the WINDOW child budget.
   * @level l2
   * @consumer createShellBackend localTimeoutMs (27385); existing remote-write coverage cannot reach these reads.
   * Real selected executable ignores TERM and exits naturally at8s; the existing runner must stop its group first.
   * `held` is fetchedTip's held-tip check (hh 33504): its batchCheck limit must not outlive a shorter localTimeoutMs.
   */
  test.skipIf(process.platform !== "linux").each(["version", "resolve", "refs", "held"])(
    "bounds a TERM-resistant local %s command before its natural exit",
    async (stage) => {
      const wrapper = await createGitWrapper()
      const expected = "1".repeat(40)
      try {
        const backend = createShellBackend({
          gitExecutable: join(wrapper.bin, "git"),
          baseEnv: {
            PATH: process.env.PATH,
            GITOMIC_FAKE_GITDIR: "/tmp/gitomic-local-deadline.git",
            GITOMIC_FAKE_LOCAL_REFS: `${expected} ${stage === "held" ? fetchedNamespace("origin") : "refs/"}heads/main\n`,
            GITOMIC_FAKE_BATCH_CHECK: `${expected} commit\n`,
            GITOMIC_DELAY_STAGE: stage,
            GITOMIC_DELAY_LOG: wrapper.log,
          },
          localTimeoutMs: 1000,
        })
        const started = performance.now()
        const read: Promise<ReadonlyMap<string, unknown>> =
          stage === "held"
            ? backend
                .fetchedTip("ignored", "refs/heads/main", "origin")
                .then((oid) => new Map([["refs/heads/main", oid]]))
            : backend.listRefs!("ignored", "refs/heads/")
        const outcome = await read.then(
          (value) => ({ status: "fulfilled" as const, value }),
          (error: unknown) => ({ status: "rejected" as const, error }),
        )
        const elapsedMs = performance.now() - started
        const events = (await readFile(wrapper.log, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as LocalCommandEvent)
        expect(events).toHaveLength(1)
        const event = events[0]
        if (event === undefined) throw new Error(`missing native command journal event for ${stage}`)
        expect(event.stage).toBe(stage)
        const pid = event.pid
        expect(Number.isSafeInteger(pid) && pid > 0).toBe(true)
        let state: string
        try {
          state = (await readFile(`/proc/${pid}/stat`, "utf8")).split(") ")[1]?.split(" ")[0] ?? "malformed"
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
          state = "absent"
        }
        expect(["absent", "Z"]).toContain(state)
        const evidence = `stage=${stage} events=${JSON.stringify(events)} elapsedMs=${elapsedMs} outcome=${outcome.status}`
        if (outcome.status === "fulfilled") {
          expect(outcome.value, evidence).toEqual(new Map([["refs/heads/main", expected]]))
          throw new Error(`${evidence}; local deadline did not stop the native command before natural completion`)
        }
        expect(outcome.error, evidence).toBeInstanceOf(Error)
        expect((outcome.error as Error).message, evidence).toMatch(/1000 ms limit/u)
        expect(elapsedMs, evidence).toBeLessThan(5000)
      } finally {
        await wrapper.cleanup()
      }
    },
    12000,
  )

  /** @failure A missing-object fetch hides an unbounded30s diagnosis, or leaks the WINDOW deadline into later PREP reads.
   * @level l2
   * @consumer Backend-internal diagnostic timeout clamp (27385, CTO9c14b2ed).
   * Existing ordinary local/remote timeout rows never enter the missing-object diagnostic invoke seam.
   */
  test.skipIf(process.platform !== "linux")(
    "caps internal fetch diagnostics with opt-in then restores omitted policy",
    async () => {
      const wrapper = await createGitWrapper()
      const lost = "1".repeat(40)
      const ref = "refs/km/lost"
      const baseEnv = {
        PATH: process.env.PATH,
        GITOMIC_FAKE_GITDIR: "/tmp/gitomic-diagnostic-deadline.git",
        GITOMIC_FAKE_LOCAL_REFS: `${lost} ${ref}\n`,
        GITOMIC_FAKE_FETCH_ERROR: `fatal: bad object ${ref}\nerror: origin did not send all necessary objects\n`,
        GITOMIC_FAKE_BATCH_CHECK: `${lost} missing\n`,
        GITOMIC_FAKE_LS_REMOTE: "",
        GITOMIC_DELAY_STAGE: "refs",
        GITOMIC_DELAY_LOG: wrapper.log,
      }
      const capture = async (backend: GitomicBackend) => {
        const started = performance.now()
        const outcome = await backend.fetchRefs!("ignored", ["refs/heads/main"], "origin").then(
          (value) => ({ status: "fulfilled" as const, value }),
          (error: unknown) => ({ status: "rejected" as const, error }),
        )
        return { outcome, elapsedMs: performance.now() - started }
      }
      try {
        // Omission runs AFTER opt-in in the same process; ambient runtime leakage
        // would time out this row too. Keep both outcomes before RED assertions.
        const bounded = await capture(
          createShellBackend({
            gitExecutable: join(wrapper.bin, "git"),
            baseEnv,
            localTimeoutMs: 1000,
          }),
        )
        const omitted = await capture(createShellBackend({ gitExecutable: join(wrapper.bin, "git"), baseEnv }))
        const events = (await readFile(wrapper.log, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as LocalCommandEvent)
        const evidence = `events=${JSON.stringify(events)} boundedMs=${bounded.elapsedMs} omittedMs=${omitted.elapsedMs}`
        expect(
          events.map(({ stage }) => stage),
          evidence,
        ).toEqual(["refs", "refs"])
        for (const { pid } of events) {
          expect(Number.isSafeInteger(pid) && pid > 0, evidence).toBe(true)
          let state: string
          try {
            state = (await readFile(`/proc/${pid}/stat`, "utf8")).split(") ")[1]?.split(" ")[0] ?? "malformed"
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
            state = "absent"
          }
          expect(["absent", "Z"], evidence).toContain(state)
        }
        if (bounded.outcome.status !== "rejected" || !(bounded.outcome.error instanceof AggregateError)) {
          throw new Error(`${evidence}; opt-in did not preserve original fetch failure plus bounded diagnosis timeout`)
        }
        const aggregate = bounded.outcome.error
        expect(aggregate.errors, evidence).toHaveLength(2)
        expect(aggregate.errors[0], evidence).toBeInstanceOf(Error)
        expect(aggregate.cause, evidence).toBe(aggregate.errors[0])
        expect((aggregate.errors[0] as Error).message, evidence).toContain(`bad object ${ref}`)
        expect(aggregate.message, evidence).toMatch(/dangling-ref diagnosis failed.*1000 ms limit/u)
        expect(bounded.elapsedMs, evidence).toBeLessThan(5000)
        if (omitted.outcome.status !== "rejected" || !(omitted.outcome.error instanceof Error)) {
          throw new Error(`${evidence}; omitted diagnostic did not complete with the original missing-object cure`)
        }
        expect(omitted.outcome.error, evidence).not.toBeInstanceOf(AggregateError)
        expect(omitted.outcome.error.message, evidence).toContain(
          `${ref} local=${lost} origin=absent object missing locally`,
        )
        expect(omitted.outcome.error.message, evidence).toContain(`git update-ref -d ${ref} ${lost}`)
        expect(omitted.outcome.error.cause, evidence).toBeInstanceOf(Error)
        expect((omitted.outcome.error.cause as Error).message, evidence).toContain(`bad object ${ref}`)
        expect(omitted.elapsedMs, evidence).toBeGreaterThan(5000)
        expect(omitted.elapsedMs, evidence).toBeLessThan(30000)
      } finally {
        await wrapper.cleanup()
      }
    },
    30000,
  )

  /** @failure Concurrent PREP and WINDOW backends share a deadline, or mutation after construction changes WINDOW policy.
   * @level l2
   * @consumer Snapshotted localTimeoutMs and absoluteDeadlineMs in the existing shell runtime (27385).
   * The existing concurrent-executable row does not vary timeout policy or delay actual reads.
   */
  test.skipIf(process.platform !== "linux").each(["local", "absolute"])(
    "snapshots and isolates %s deadlines across concurrent runtimes",
    async (policy) => {
      const wrapper = await createGitWrapper()
      const first = "1".repeat(40),
        second = "2".repeat(40)
      const baseEnv = {
        PATH: process.env.PATH,
        GITOMIC_FAKE_GITDIR: "/tmp/gitomic-concurrent-deadline.git",
        GITOMIC_DELAY_STAGE: "refs",
        GITOMIC_DELAY_LOG: wrapper.log,
      }
      const mutableOptions: gitomic.ShellBackendOptions = {
        gitExecutable: join(wrapper.bin, "git"),
        baseEnv: { ...baseEnv, GITOMIC_FAKE_LOCAL_REFS: `${first} refs/heads/main\n` },
        localTimeoutMs: policy === "local" ? 1000 : 10_000,
        ...(policy === "absolute" ? { absoluteDeadlineMs: performance.now() + 3500 } : {}),
      }
      const bounded = createShellBackend(mutableOptions)
      mutableOptions.localTimeoutMs = 10000
      mutableOptions.absoluteDeadlineMs = performance.now() + 10_000
      const omitted = createShellBackend({
        gitExecutable: join(wrapper.bin, "git"),
        baseEnv: { ...baseEnv, GITOMIC_FAKE_LOCAL_REFS: `${second} refs/heads/main\n` },
      })
      const capture = async (backend: GitomicBackend) => {
        const started = performance.now()
        const outcome = await backend.listRefs!("ignored", "refs/heads/").then(
          (value) => ({ status: "fulfilled" as const, value }),
          (error: unknown) => ({ status: "rejected" as const, error }),
        )
        return { outcome, elapsedMs: performance.now() - started }
      }
      try {
        const [window, prep] = await Promise.all([capture(bounded), capture(omitted)])
        const events = (await readFile(wrapper.log, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as LocalCommandEvent)
        const evidence = `events=${JSON.stringify(events)} windowMs=${window.elapsedMs} prepMs=${prep.elapsedMs}`
        expect(
          events.map(({ stage }) => stage),
          evidence,
        ).toEqual(["refs", "refs"])
        if (window.outcome.status !== "rejected" || !(window.outcome.error instanceof Error)) {
          throw new Error(`${evidence}; WINDOW lost its snapshotted ${policy} deadline`)
        }
        if (policy === "local") expect(window.outcome.error.message, evidence).toMatch(/1000 ms limit/u)
        else expect(window.outcome.error, evidence).toBeInstanceOf(gitomic.GitTimeout)
        expect(window.elapsedMs, evidence).toBeLessThan(5000)
        if (prep.outcome.status !== "fulfilled") throw new Error(`${evidence}; WINDOW policy leaked into PREP`)
        expect(prep.outcome.value, evidence).toEqual(new Map([["refs/heads/main", second]]))
        expect(prep.elapsedMs, evidence).toBeGreaterThan(5000)
      } finally {
        await wrapper.cleanup()
      }
    },
    20000,
  )

  // @failure Direct history consumers retain the full decoded Git batch through small identity/author fields.
  // @level l1
  // @consumer event-chain callers of the public shell backend, bypassing openReader's own identity copies
  // Existing value-equality tests cannot observe backing storage. Reuse the reader suite's Bun lifetime witness.
  test("history identities and small metadata release discarded message backing storage", async () => {
    const fixture = await createBareRepo()
    try {
      const tree = await git(fixture.repo, "rev-parse", `${fixture.initial}^{tree}`)
      const tip = await gitWithInput(
        fixture.repo,
        "large discarded message\n\n" + "x".repeat(16 * 1024 * 1024) + "\n",
        "commit-tree",
        tree,
        "-p",
        fixture.initial,
      )
      const { stdout, stderr } = await promisify(execFile)(
        "bun",
        [
          "-e",
          `
            import { heapStats } from "bun:jsc";
            import { createShellBackend } from ${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)};
            const backend = createShellBackend();
            Bun.gc(true);
            const baseline = heapStats().extraMemorySize;
            globalThis.retained = (await backend.readHistory(process.argv[1], [process.argv[2]], { limit: 1 }))
              .map(({ oid, parent, parents, author, committer }) => ({ oid, parent, parents, author, committer }));
            await new Promise(resolve => setTimeout(resolve, 0));
            Bun.gc(true);
            console.log(JSON.stringify({ metadata: globalThis.retained, retainedBytes: heapStats().extraMemorySize - baseline }));
          `,
          fixture.repo,
          tip,
        ],
        { encoding: "utf8", timeout: 10_000 },
      )
      expect(stderr).toBe("")
      const result = JSON.parse(stdout) as {
        metadata: Array<{ oid: string; parent: string | null; parents: string[]; author: unknown; committer: unknown }>
        retainedBytes: number
      }
      expect(result.metadata).toEqual([
        {
          oid: tip,
          parent: fixture.initial,
          parents: [fixture.initial],
          author: { name: "gitomic", email: "gitomic@localhost" },
          committer: { name: "gitomic", email: "gitomic@localhost" },
        },
      ])
      // Runtime noise may exceed the small metadata, but not the discarded 16 MiB message backing storage.
      expect(result.retainedBytes).toBeLessThan(4 * 1024 * 1024)
    } finally {
      await fixture.cleanup()
    }
  })

  // #26689: runtime callers must not silently receive forwarding for an invalid host policy.
  test.each(["", "ignore", null, 0, false])("rejects an invalid SIGTERM policy %j at construction", (sigterm) => {
    expect(() => Reflect.apply(createShellBackend, undefined, [{ sigterm }])).toThrow(
      'sigterm must be "forward" or "drain"',
    )
  })

  // A caller that misspells the lifetime must not silently get standalone groups it asked to opt out of.
  test.each(["", "detached", null, 0, true])("rejects an invalid lifetime %j at construction", (lifetime) => {
    expect(() => Reflect.apply(createShellBackend, undefined, [{ lifetime }])).toThrow(
      'lifetime must be "standalone" or "inherit"',
    )
  })

  test("refuses sigterm drain with an inherited lifetime: there is no group to drain", () => {
    expect(() => createShellBackend({ lifetime: "inherit", sigterm: "drain" })).toThrow(
      /inherited lifetime holds no process group/,
    )
    expect(() => createShellBackend({ lifetime: "inherit" })).not.toThrow()
    expect(() => createShellBackend({ lifetime: "inherit", sigterm: "forward" })).not.toThrow()
    expect(() => createShellBackend({ lifetime: "standalone", sigterm: "drain" })).not.toThrow()
  })

  test("pins every Git subprocess to the C locale", async () => {
    const wrapper = await createGitWrapper()
    const expected = "1".repeat(40)
    const restore = replaceEnvironment({
      GITOMIC_FAKE_GITDIR: "/tmp/gitomic-fake.git",
      GITOMIC_FAKE_HEAD: expected,
      GITOMIC_GIT_ENV_LOG: wrapper.log,
      LC_ALL: "gitomic-test-locale",
      PATH: `${wrapper.bin}${delimiter}${process.env.PATH ?? ""}`,
    })
    try {
      expect(await createShellBackend().head("ignored", "refs/heads/main")).toBe(expected)
      const locales = (await readFile(wrapper.log, "utf8")).trim().split("\n")
      expect(new Set(locales)).toEqual(new Set(["C"]))
    } finally {
      restore()
      await wrapper.cleanup()
    }
  })

  test("uses a snapshotted exact backend environment and applies its pins last", async () => {
    const wrapper = await createGitWrapper()
    const expected = "1".repeat(40)
    const restore = replaceEnvironment({ GIT_DIR: "/ambient/poison" })
    const baseEnv: NodeJS.ProcessEnv = {
      GITOMIC_FAKE_GITDIR: "/tmp/gitomic-fake.git",
      GITOMIC_FAKE_HEAD: expected,
      GITOMIC_GIT_FULL_ENV_LOG: wrapper.log,
      GIT_TERMINAL_PROMPT: "1",
      LC_ALL: "caller-locale",
      PATH: `${wrapper.bin}${delimiter}${process.env.PATH ?? ""}`,
    }
    const backend = createShellBackend({ baseEnv })
    baseEnv.GIT_DIR = "/mutated/after-construction"
    baseEnv.LC_ALL = "mutated-locale"
    try {
      await expect(backend.head("ignored", "refs/heads/main")).resolves.toBe(expected)
      const environments = (await readFile(wrapper.log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, string>)
      expect(environments.length).toBeGreaterThan(0)
      expect(environments).toEqual(environments.map(() => ({ GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" })))
    } finally {
      restore()
      await wrapper.cleanup()
    }
  })

  // @failure Complete history reads flush per record, while a global buffering change delays streaming readers (28856).
  // Existing executable coverage never observed per-command buffering or its inherited environment scope.
  test("uses one selected executable and buffers only complete history reads", async () => {
    const pair = await createRemoteRepos()
    const directory = await mkdtemp(join(tmpdir(), "gitomic-selected-git-"))
    const selected = join(directory, "selected-git")
    const calls = join(directory, "calls.jsonl")
    const native = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim()
    expect(native).not.toBe("")
    await symlink(process.execPath, join(directory, "node"))
    await writeFile(
      selected,
      [
        "#!/usr/bin/env node",
        'const { appendFileSync } = require("node:fs")',
        'const { spawnSync } = require("node:child_process")',
        `appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args: process.argv.slice(2), flush: process.env.GIT_FLUSH }) + "\\n")`,
        `const result = spawnSync(${JSON.stringify(native)}, process.argv.slice(2), { stdio: "inherit" })`,
        "if (result.error) throw result.error",
        "process.exit(result.status ?? 1)",
      ].join("\n"),
      { mode: 0o755 },
    )
    try {
      const backend = createShellBackend({
        gitExecutable: "selected-git",
        baseEnv: { PATH: directory, GIT_FLUSH: "1" },
      })
      expect(await backend.head(pair.left, "refs/heads/main")).toBe(pair.initial)
      expect((await backend.readHistory!(pair.left, [pair.initial], { limit: 1 }))[0]).toEqual(
        await backend.readCommit(pair.left, pair.initial),
      )
      const streamed = []
      for await (const edge of backend.readHistoryEdges!(pair.left, [pair.initial])) streamed.push(edge)
      expect(streamed).toContainEqual({ kind: "commit", oid: pair.initial })
      expect((await backend.listRefs!(pair.left, "refs/heads/", "origin")).get("refs/heads/main")).toBe(pair.initial)
      await expect(
        backend.publish!(pair.left, [{ ref: "refs/yrd/selected-git-test", expect: "0".repeat(40), oid: pair.initial }]),
      ).resolves.toBeDefined()
      const observed = (await readFile(calls, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[]; flush: string })
      const complete = observed.filter(({ args }) => args.some((arg) => arg.includes("%ct%x00%an")))
      expect(complete).toHaveLength(1)
      expect(complete[0]?.flush).toBe("0")
      const other = observed.filter((row) => !complete.includes(row))
      expect(other.find(({ args }) => args.includes("--format=%H%x00%P%x00"))?.flush).toBe("1")
      expect(new Set(other.map(({ flush }) => flush))).toEqual(new Set(["1"]))
      const argv = observed.map(({ args }) => args)
      expect(argv.some((args) => args.includes("--version"))).toBe(true)
      expect(argv.some((args) => args.includes("--git-common-dir"))).toBe(true)
      expect(argv.some((args) => args.includes("update-ref"))).toBe(true)
    } finally {
      await rm(directory, { recursive: true, force: true })
      await pair.cleanup()
    }
  })

  test("names an unusable selected executable at the first Git command", async () => {
    const backend = createShellBackend({
      gitExecutable: "missing-gitomic-executable",
      baseEnv: { PATH: "/nonexistent" },
    })
    await expect(backend.objectFormat("ignored")).rejects.toThrow("missing-gitomic-executable")
    await expect(
      createShellBackend({ gitExecutable: "missing-gitomic-executable", baseEnv: { PATH: "/nonexistent" } }).head(
        "ignored",
        "refs/heads/main",
      ),
    ).rejects.toThrow("missing-gitomic-executable")
  })

  test("keeps selected executables separate across concurrent backends", async () => {
    const first = await createGitWrapper()
    const second = await createGitWrapper()
    try {
      await Promise.all([
        rename(join(first.bin, "git"), join(first.bin, "selected-one")),
        rename(join(second.bin, "git"), join(second.bin, "selected-two")),
        symlink(process.execPath, join(first.bin, "node")),
        symlink(process.execPath, join(second.bin, "node")),
      ])
      const one = createShellBackend({
        gitExecutable: "selected-one",
        baseEnv: { PATH: first.bin, GITOMIC_FAKE_GITDIR: "/tmp/one.git", GITOMIC_FAKE_HEAD: "1".repeat(40) },
      })
      const two = createShellBackend({
        gitExecutable: "selected-two",
        baseEnv: { PATH: second.bin, GITOMIC_FAKE_GITDIR: "/tmp/two.git", GITOMIC_FAKE_HEAD: "2".repeat(40) },
      })
      await expect(
        Promise.all([one.head("ignored", "refs/heads/main"), two.head("ignored", "refs/heads/main")]),
      ).resolves.toEqual(["1".repeat(40), "2".repeat(40)])
    } finally {
      await first.cleanup()
      await second.cleanup()
    }
  })

  test.each([
    ["malformed", "broken refs/heads/main\n", /malformed id/u],
    [
      "duplicate",
      `${"1".repeat(40)}\trefs/heads/main\n${"2".repeat(40)}\trefs/heads/main\n`,
      /duplicate ref refs\/heads\/main/u,
    ],
  ])("refuses a %s remote ref listing", async (_kind, listing, expected) => {
    const wrapper = await createGitWrapper()
    try {
      const backend = createShellBackend({
        baseEnv: {
          GITOMIC_FAKE_GITDIR: "/tmp/gitomic-fake.git",
          GITOMIC_FAKE_LS_REMOTE: listing,
          PATH: `${wrapper.bin}${delimiter}${process.env.PATH ?? ""}`,
        },
      })
      await expect(backend.listRefs?.("ignored", "refs/heads/", "origin")).rejects.toThrow(expected)
    } finally {
      await wrapper.cleanup()
    }
  })

  /** @failure A local default overrides an explicit remote limit, or a timed-out write loses unknown outcome/lease custody.
   * @level l2
   * @consumer Explicit remoteTimeoutMs and localTimeoutMs shell callers (27385).
   * The existing timed-out-write row supplied no local default and never exceeded one successfully.
   */
  test("keeps explicit remote deadlines and reports a timed-out write as unknown with every lease", async () => {
    const wrapper = await createGitWrapper()
    const ref = "refs/yrd/main/task/one"
    const expected = "1".repeat(40)
    const next = "2".repeat(40)
    try {
      const baseEnv = {
        GITOMIC_FAKE_GITDIR: "/tmp/gitomic-fake.git",
        PATH: `${wrapper.bin}${delimiter}${process.env.PATH ?? ""}`,
      }
      const longer = createShellBackend({
        baseEnv: { ...baseEnv, GITOMIC_FAKE_PUSH_REPORT: `To origin\n+\t${next}:${ref}\tforced update\nDone\n` },
        localTimeoutMs: 1000,
        remoteTimeoutMs: 5000,
      })
      await expect(longer.publish!("ignored", [{ ref, expect: expected, oid: next }], "origin")).resolves.toEqual({
        outcomes: [{ ref, outcome: "updated" }],
      })
      const shorter = createShellBackend({
        baseEnv: { ...baseEnv, GITOMIC_HANG_PUSH: "true" },
        localTimeoutMs: 1000,
        remoteTimeoutMs: 10,
      })
      const failure = await shorter.publish!("ignored", [{ ref, expect: expected, oid: next }], "origin").then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(failure).toBeInstanceOf(Error)
      if (!(failure instanceof Error)) throw new Error("timed-out remote write unexpectedly succeeded")
      expect(failure.message).toContain(`remote write outcome is unknown for ${ref} expected ${expected}`)
      // Typed, so a caller can tell an uncertain push from a failure that proves nothing moved.
      expect(failure).toBeInstanceOf(gitomic.RemoteWriteOutcomeUnknown)
      if (!(failure instanceof gitomic.RemoteWriteOutcomeUnknown)) throw new Error("uncertain push lost its type")
      expect(failure.updates).toEqual([{ ref, expect: expected }])
      expect(failure.cause).toBeInstanceOf(gitomic.GitTimeout)
      if (!(failure.cause instanceof gitomic.GitTimeout)) throw new Error("remote write lost timeout cause")
      expect(failure.cause.message).toContain("10 ms limit")
    } finally {
      await wrapper.cleanup()
    }
  })

  test("owns the dangling-ref scan and turns Git's C-locale fetch pair into the established cure", async () => {
    const pair = await createRemoteRepos()
    try {
      const tree = await git(pair.left, "rev-parse", `${pair.initial}^{tree}`)
      const lost = await git(pair.left, "commit-tree", tree, "-p", pair.initial, "-m", "lost record")
      const ref = "refs/yrd/main/task/lost@abc"
      await git(pair.left, "update-ref", ref, lost)
      await git(pair.left, "pack-refs", "--all")
      await rm(join(pair.left, "objects", lost.slice(0, 2), lost.slice(2)))
      expect(await danglingRefs(pair.left)).toEqual([{ ref, oid: lost }])

      const advanced = await git(pair.remote, "commit-tree", tree, "-p", pair.initial, "-m", "remote advanced")
      await git(pair.remote, "update-ref", "refs/heads/main", advanced)
      const backend = createShellBackend()
      const error = await backend.fetchRefs?.(pair.left, "refs/heads/main", "origin").then(
        () => undefined,
        (failure: unknown) => failure,
      )
      expect(error).toBeInstanceOf(Error)
      if (!(error instanceof Error)) throw new Error("dangling fetch unexpectedly succeeded")
      expect(error.message).toContain(`${ref} local=${lost} origin=absent object missing locally`)
      expect(error.message).toContain(`git update-ref -d ${ref} ${lost}`)
      const cause = error.cause instanceof Error ? error.cause.message : ""
      for (const text of ["bad object refs/", "did not send all necessary objects"]) {
        expect(cause).toContain(text)
        expect(isMissingObjectFetchError(text)).toBe(true)
      }
    } finally {
      await pair.cleanup()
    }
  })

  /**
   * @failure Two fetches racing for one fetched-namespace ref made the loser throw, abandoning a queue round; git
   * 2.55's batched fetch words the same loss differently, and Yrd's two concurrent queue readers threw on it (25843).
   */
  test.each([
    [
      "a locked ref",
      `error: cannot lock ref 'refs/gitomic/fetched/origin/heads/main': is at ${"3".repeat(40)} but expected ${"4".repeat(40)}`,
    ],
    [
      "git 2.55's batched fetch, a rival moved it",
      "error: fetching ref refs/gitomic/fetched/origin/heads/main failed: incorrect old value provided",
    ],
    [
      "git 2.55's batched fetch, a rival created it",
      "error: fetching ref refs/gitomic/fetched/origin/heads/main failed: reference already exists",
    ],
    [
      "git 2.55's batched fetch, a rival deleted it",
      "error: fetching ref refs/gitomic/fetched/origin/heads/main failed: reference does not exist",
    ],
  ])(
    "retries a fetch that lost a fetched-ref race reported as %s and returns the remote tip",
    async (_form, line) => {
      const pair = await createRemoteRepos()
      const directory = await mkdtemp(join(tmpdir(), "gitomic-fetch-race-"))
      const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()
      const bin = join(directory, "bin")
      const fetches = join(directory, "fetches.log")
      await mkdir(bin)
      await writeFile(
        join(bin, "git"),
        [
          "#!/usr/bin/env node",
          'const { appendFileSync, existsSync } = require("node:fs")',
          'const { spawnSync } = require("node:child_process")',
          "const args = process.argv.slice(2)",
          'if (args.includes("fetch") && !existsSync(process.env.GITOMIC_RACE_LOG)) {',
          '  appendFileSync(process.env.GITOMIC_RACE_LOG, "lost\\n")',
          "  process.stderr.write(`${process.env.GITOMIC_RACE_LINE}\\n`)",
          "  process.exit(1)",
          "}",
          'if (args.includes("fetch")) appendFileSync(process.env.GITOMIC_RACE_LOG, "fetched\\n")',
          'const result = spawnSync(process.env.GITOMIC_REAL_GIT, args, { stdio: "inherit" })',
          "process.exit(result.status ?? 1)",
        ].join("\n"),
      )
      await chmod(join(bin, "git"), 0o755)
      const restore = replaceEnvironment({
        GITOMIC_RACE_LOG: fetches,
        GITOMIC_RACE_LINE: line,
        GITOMIC_REAL_GIT: realGit,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      })
      const timers = vi.spyOn(globalThis, "setTimeout")
      try {
        const tips = await createShellBackend().fetchRefs?.(pair.left, ["refs/heads/main"], "origin")
        expect(tips).toEqual(new Map([["refs/heads/main", pair.initial]]))
        expect((await readFile(fetches, "utf8")).trim().split("\n")).toEqual(["lost", "fetched"])
        // A moved ref is already settled, so its retry does not wait.
        expect(
          timers.mock.calls.filter(([, delay]) => typeof delay === "number" && delay >= 25 && delay < 100),
        ).toEqual([])
      } finally {
        timers.mockRestore()
        restore()
        await rm(directory, { recursive: true, force: true })
        await pair.cleanup()
      }
    },
    30_000,
  )

  /** @failure A fetch that kept losing the lock race retried at once and then threw git's bare lock error, hiding that it had retried. */
  test("waits between attempts while a rival holds the fetched-ref lock, and says how often it lost", async () => {
    const pair = await createRemoteRepos()
    const directory = await mkdtemp(join(tmpdir(), "gitomic-fetch-held-"))
    const bin = join(directory, "bin")
    const fetches = join(directory, "fetches.log")
    await mkdir(bin)
    await writeFile(
      join(bin, "git"),
      [
        "#!/usr/bin/env node",
        'const { appendFileSync } = require("node:fs")',
        'const { spawnSync } = require("node:child_process")',
        "const args = process.argv.slice(2)",
        'if (args.includes("fetch")) {',
        '  appendFileSync(process.env.GITOMIC_RACE_LOG, "held\\n")',
        "  const ref = process.env.GITOMIC_RACE_REF",
        "  process.stderr.write(`error: cannot lock ref '${ref}': Unable to create '/repo/.git/${ref}.lock': File exists.\\n`)",
        "  process.exit(1)",
        "}",
        'const result = spawnSync(process.env.GITOMIC_REAL_GIT, args, { stdio: "inherit" })',
        "process.exit(result.status ?? 1)",
      ].join("\n"),
    )
    await chmod(join(bin, "git"), 0o755)
    const restore = replaceEnvironment({
      GITOMIC_RACE_LOG: fetches,
      GITOMIC_RACE_REF: "refs/gitomic/fetched/origin/heads/main",
      GITOMIC_REAL_GIT: spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim(),
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    })
    const timers = vi.spyOn(globalThis, "setTimeout")
    try {
      const error = await createShellBackend()
        .fetchRefs?.(pair.left, ["refs/heads/main"], "origin")
        .then(
          () => undefined,
          (thrown: unknown) => thrown,
        )
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toMatch(
        /lost the race for its fetched refs to another fetch in .* 3 times in a row/,
      )
      expect((error as Error).message).toContain("File exists")
      expect((error as Error).cause).toBeInstanceOf(Error)
      expect(((error as Error).cause as Error).message).toContain(
        "cannot lock ref 'refs/gitomic/fetched/origin/heads/main'",
      )
      expect((await readFile(fetches, "utf8")).trim().split("\n")).toHaveLength(3)
      const pauses = timers.mock.calls.filter(([, delay]) => typeof delay === "number" && delay >= 25 && delay < 100)
      expect(pauses).toHaveLength(2)
    } finally {
      timers.mockRestore()
      restore()
      await rm(directory, { recursive: true, force: true })
      await pair.cleanup()
    }
  }, 30_000)

  /** @failure Five hand-written readings of git's "cannot lock ref" text drifted apart in anchoring and accepted forms. */
  test("reads each cannot-lock-ref line git writes into its reporter, ref and reason", () => {
    const a = "a".repeat(40)
    const b = "b".repeat(40)
    const lines = [
      `fatal: cannot lock ref 'refs/heads/main': is at ${a} but expected ${b}`,
      "fatal: prepare: cannot lock ref 'refs/heads/main': Unable to create '/r/.git/refs/heads/main.lock': File exists.",
      "",
      "Another git process seems to be running in this repository.",
      "remote: error: cannot lock ref 'refs/heads/next': reference already exists",
      `git fetch failed (1): error: cannot lock ref 'refs/gitomic/fetched/origin/heads/main': reference is missing but expected ${a}`,
      `fatal: update_ref failed for ref 'refs/heads/x': cannot lock ref 'refs/heads/x': is at ${b} but expected ${a}`,
      "fatal: Unable to create '/r/.git/index.lock': File exists.",
      // git 2.55's batched fetch words a per-ref transaction failure itself (builtin/fetch.c,
      // "fetching ref %s failed: %s"); three of its six reasons are another writer's move (25850).
      "error: fetching ref refs/gitomic/fetched/origin/heads/a failed: incorrect old value provided",
      "git fetch failed (1): error: fetching ref refs/gitomic/fetched/origin/heads/b failed: reference already exists",
      "error: fetching ref refs/gitomic/fetched/origin/heads/c failed: reference does not exist",
      // Not a lease or a lock: no form, so its callers throw as they always did.
      "error: fetching ref refs/gitomic/fetched/origin/heads/d failed: refname conflict",
    ]
    expect(parseRefLockFailures(lines.join("\n"))).toEqual([
      { reporter: "fatal: ", ref: "refs/heads/main", form: "moved", at: a, expected: b },
      { reporter: "fatal: prepare: ", ref: "refs/heads/main", form: "held" },
      { reporter: "remote: error: ", ref: "refs/heads/next", form: "exists" },
      {
        reporter: "git fetch failed (1): error: ",
        ref: "refs/gitomic/fetched/origin/heads/main",
        form: "missing",
        expected: a,
      },
      {
        reporter: "fatal: update_ref failed for ref 'refs/heads/x': ",
        ref: "refs/heads/x",
        form: "moved",
        at: b,
        expected: a,
      },
      { reporter: "error: ", ref: "refs/gitomic/fetched/origin/heads/a", form: "moved" },
      { reporter: "git fetch failed (1): error: ", ref: "refs/gitomic/fetched/origin/heads/b", form: "exists" },
      { reporter: "error: ", ref: "refs/gitomic/fetched/origin/heads/c", form: "missing" },
    ])
    expect(parseRefLockFailures("fatal: Unable to create '/r/.git/index.lock': File exists.")).toEqual([])
    expect(parseRefLockFailures("")).toEqual([])
  })

  test("checks raw and peeled names in one ordered batch and refuses malformed answers", async () => {
    const raw = "1".repeat(40)
    const peeled = "2".repeat(40)
    const absent = "3".repeat(40)
    const names = [raw, `${raw}^{commit}`, absent]
    const calls: Array<{ args: readonly string[]; input: string | Buffer | undefined }> = []
    const run = async (args: readonly string[], options?: { input?: string | Buffer }) => {
      calls.push({ args, input: options?.input })
      return {
        stdout: Buffer.from(`${raw} tag\n${peeled} commit\n${absent} missing\n`),
        stderr: Buffer.alloc(0),
        code: 0,
      }
    }
    expect(await batchCheck("/tmp/gitomic-batch", names, { run })).toEqual([
      { input: raw, oid: raw, type: "tag" },
      { input: `${raw}^{commit}`, oid: peeled, type: "commit" },
      { input: absent, missing: true },
    ])
    expect(calls).toEqual([
      {
        args: ["-C", "/tmp/gitomic-batch", "cat-file", "--batch-check=%(objectname) %(objecttype)", "--buffer"],
        input: `${names.join("\n")}\n`,
      },
    ])

    await expect(
      batchCheck("/tmp/gitomic-batch", names, {
        run: async () => ({ stdout: Buffer.from(`${raw} tag\n`), stderr: Buffer.alloc(0), code: 0 }),
      }),
    ).rejects.toThrow(/answered 1 lines for 3 names/u)
    await expect(
      batchCheck("/tmp/gitomic-batch", [raw], {
        run: async () => ({ stdout: Buffer.from(`${raw} potato\n`), stderr: Buffer.alloc(0), code: 0 }),
      }),
    ).rejects.toThrow(/malformed answer/u)

    const oldError = await danglingRefs("/tmp/gitomic-batch", {
      run: async (args) => ({
        stdout: Buffer.from(
          args.includes("for-each-ref") ? `${raw} refs/heads/one\n${peeled} refs/heads/two\n` : `${raw} commit\n`,
        ),
        stderr: Buffer.alloc(0),
        code: 0,
      }),
    }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(oldError).toBeInstanceOf(Error)
    expect((oldError as Error).message).toBe(
      "git cat-file --batch-check answered 1 lines for 2 refs in /tmp/gitomic-batch",
    )

    const emptyError = await danglingRefs("/tmp/gitomic-batch", {
      run: async (args) => ({
        stdout: Buffer.from(args.includes("for-each-ref") ? `${raw} refs/heads/one\n${peeled} refs/heads/two\n` : ""),
        stderr: Buffer.alloc(0),
        code: 0,
      }),
    }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(emptyError).toBeInstanceOf(Error)
    expect((emptyError as Error).message).toBe(
      "git cat-file --batch-check answered 0 lines for 2 refs in /tmp/gitomic-batch",
    )
  })

  test("does not misclassify a non-CAS update-ref error after a concurrent move", async () => {
    const wrapper = await createGitWrapper()
    const expected = "1".repeat(40)
    const next = "2".repeat(40)
    const winner = "3".repeat(40)
    const restore = replaceEnvironment({
      GITOMIC_FAIL_UPDATE_REF: "true",
      GITOMIC_FAKE_GITDIR: "/tmp/gitomic-fake.git",
      GITOMIC_FAKE_HEAD: winner,
      LC_ALL: "C",
      PATH: `${wrapper.bin}${delimiter}${process.env.PATH ?? ""}`,
    })
    try {
      const backend = createShellBackend()
      await expect(backend.compareAndSwap("ignored", "refs/heads/main", next, expected)).rejects.toThrow(
        "simulated persistent update-ref failure",
      )
      expect(await backend.head("ignored", "refs/heads/main")).toBe(winner)
    } finally {
      restore()
      await wrapper.cleanup()
    }
  })

  test("replays when another update-ref process temporarily owns the ref lock", async () => {
    const wrapper = await createGitWrapper()
    const expected = "1".repeat(40)
    const next = "2".repeat(40)
    const restore = replaceEnvironment({
      GITOMIC_FAKE_GITDIR: "/tmp/gitomic-fake.git",
      GITOMIC_UPDATE_REF_ERROR:
        "fatal: prepare: cannot lock ref 'refs/heads/main': Unable to create '/tmp/gitomic-fake.git/refs/heads/main.lock': File exists.\n",
      LC_ALL: "C",
      PATH: `${wrapper.bin}${delimiter}${process.env.PATH ?? ""}`,
    })
    try {
      await expect(createShellBackend().compareAndSwap("ignored", "refs/heads/main", next, expected)).resolves.toBe(
        "locked",
      )
    } finally {
      restore()
      await wrapper.cleanup()
    }
  })

  /**
   * @failure A local publish whose create met a ref lock another writer held for a moment threw "is at locked, not
   *          absent" at once, so a rival that created the same ref at the same oid failed the whole publish: km's start
   *          fold lost its item refs to the publisher's first pass that way on every cold kept copy (hh 28492).
   */
  describe("a held ref lock on a local publish", { concurrent: false }, () => {
    const ref = "refs/km/items/01M3BFMHWVFZJ41FY03E4AS0JP"
    const zero = "0".repeat(40)
    const next = "2".repeat(40)
    const held = `fatal: prepare: cannot lock ref '${ref}': Unable to create '/tmp/gitomic-fake.git/${ref}.lock': File exists.\n`
    const exists = `fatal: prepare: cannot lock ref '${ref}': reference already exists\n`

    async function publishCreate(
      env: Record<string, string>,
      options: gitomic.ShellBackendOptions = {},
      // The clock gitomic's deadline checks read, as a function of the update-ref spawns so far: a row that names
      // which pause outlives the deadline then never depends on how long the host took to spawn the wrapper.
      clock?: (updateRefs: number) => number,
    ) {
      const wrapper = await createGitWrapper()
      const directory = await mkdtemp(join(tmpdir(), "gitomic-held-lock-"))
      const commands = join(directory, "commands.log")
      const updateRefCalls = () =>
        (fs.existsSync(commands) ? fs.readFileSync(commands, "utf8") : "")
          .split("\n")
          .filter((line) => line.includes('"update-ref"')).length
      const restore = replaceEnvironment({
        GITOMIC_FAKE_GITDIR: "/tmp/gitomic-fake.git",
        GITOMIC_COMMAND_LOG: commands,
        GITOMIC_UPDATE_REF_ERRORS_MARK: join(directory, "update-ref-calls"),
        LC_ALL: "C",
        PATH: `${wrapper.bin}${delimiter}${process.env.PATH ?? ""}`,
        ...env,
      })
      const timers = vi.spyOn(globalThis, "setTimeout")
      const now =
        clock === undefined ? undefined : vi.spyOn(performance, "now").mockImplementation(() => clock(updateRefCalls()))
      try {
        const outcome = await createShellBackend(options).publish!("ignored", [{ ref, expect: zero, oid: next }]).then(
          (result) => ({ result, error: undefined }),
          (error: unknown) => ({ result: undefined, error }),
        )
        const updateRefs = updateRefCalls()
        // The kept processes (42107) arm their own idle and stop timers: only the schedule's pauses are the wait.
        const pauses = timers.mock.calls
          .map(([, delay]) => delay)
          .filter((delay): delay is number => typeof delay === "number" && [50, 150, 450, 1350].includes(delay))
        return { ...outcome, updateRefs, pauses }
      } finally {
        now?.mockRestore()
        timers.mockRestore()
        restore()
        await rm(directory, { recursive: true, force: true })
        await wrapper.cleanup()
      }
    }

    test("adopts the ref a rival created at the same oid while it held the lock: unchanged, never locked", async () => {
      const { result, error, updateRefs, pauses } = await publishCreate({
        GITOMIC_UPDATE_REF_ERRORS: JSON.stringify([held, exists]),
        GITOMIC_FAKE_LOCAL_REFS: `${next} ${ref}\n`,
      })
      expect(error).toBeUndefined()
      expect(result).toEqual({ outcomes: [{ ref, outcome: "unchanged" }] })
      expect(updateRefs).toBe(3)
      expect(pauses).toEqual([50])
    })

    test("names the oid a rival left on the ref, never the lock, when it differs", async () => {
      const other = "3".repeat(40)
      const { result, error } = await publishCreate({
        GITOMIC_UPDATE_REF_ERRORS: JSON.stringify([held, exists]),
        GITOMIC_FAKE_LOCAL_REFS: `${other} ${ref}\n`,
      })
      expect(result).toBeUndefined()
      expect(error).toBeInstanceOf(Conflict)
      expect((error as Error).message).toContain(`${ref} is at ${other}, not absent`)
      expect((error as Error).message).not.toContain("locked")
    })

    test("names the lock only after waiting it out, while it stays held and the ref stays absent", async () => {
      const { result, error, pauses } = await publishCreate({
        GITOMIC_UPDATE_REF_ERROR: held,
        GITOMIC_FAKE_LOCAL_REFS: "",
      })
      expect(result).toBeUndefined()
      expect(error).toBeInstanceOf(Conflict)
      expect((error as Error).message).toContain(`${ref} is at locked, not absent`)
      expect(pauses).toEqual([50, 150, 450, 1350])
    })

    test("stops at the caller's absolute deadline rather than taking a pause that would outlive it", async () => {
      // run() reserves GROUP_STOP_GRACE_MS (2 s) before the deadline; 700 ms remain for the publish itself. The clock
      // moves 100 ms per update-ref spawn and not otherwise, so after three spawns 400 ms remain: the first two
      // pauses (50, 150) fit and the 450 ms pause does not, whatever the host's spawn time.
      const start = performance.now()
      const { result, error, updateRefs, pauses } = await publishCreate(
        { GITOMIC_UPDATE_REF_ERROR: held, GITOMIC_FAKE_LOCAL_REFS: "" },
        { absoluteDeadlineMs: start + 2_000 + 700 },
        (spawns) => start + 100 * spawns,
      )
      expect(result).toBeUndefined()
      expect((error as Error).name).toBe("AbsoluteDeadlineExpired")
      expect(updateRefs).toBe(3)
      // Under a deadline every spawn also arms its own kill timer; only the schedule's pauses are the wait.
      expect(pauses.filter((delay) => [50, 150, 450, 1350].includes(delay))).toEqual([50, 150])
    })

    /**
     * @failure The first schedule (50, 150, 450 ms) was sized from nothing: the live rival — the publisher's first pass
     *          adopting every item ref a cold kept copy lacks in ONE update-ref — held its first ref lock for up to
     *          624 ms over 3,096 refs on a copy of the live STATE origin (2026-10-12); before any wait, a lock held
     *          that long was named "locked" at once, and real git adds its own 100 ms lock wait to every attempt.
     */
    test("waits out a real lock a rival holds for 1.5× the measured live adoption, then adopts the ref it left", async () => {
      const { repo, initial, cleanup } = await createBareRepo({ refFormat: "files" })
      try {
        // The rival mid-update: git's own lock file, already holding the oid it will commit.
        await mkdir(join(repo, "refs/km/items"), { recursive: true })
        await writeFile(join(repo, `${ref}.lock`), `${initial}\n`)
        const release = new Promise<void>((resolve) => {
          // raw-lifecycle-ok: the test awaits the publish this rival races, so the timer cannot outlive it.
          setTimeout(() => void rename(join(repo, `${ref}.lock`), join(repo, ref)).then(resolve), 950)
        })
        const result = await createShellBackend().publish!(repo, [{ ref, expect: zero, oid: initial }])
        await release
        expect(result).toEqual({ outcomes: [{ ref, outcome: "unchanged" }] })
        expect(await git(repo, "rev-parse", ref)).toBe(initial)
      } finally {
        await cleanup()
      }
    }, 30_000)
  })

  /** @failure A rival that moved the ref after the remote advertised it made an atomic publish "unknown", so a CAS loop stopped instead of replaying. */
  test("an atomic remote publish that loses its lease inside receive-pack is a Conflict on that ref", async () => {
    const pair = await createRemoteRepos()
    try {
      const tree = await git(pair.remote, "rev-parse", `${pair.initial}^{tree}`)
      const rival = await git(pair.remote, "commit-tree", tree, "-p", pair.initial, "-m", "rival")
      const mine = await git(pair.left, "commit-tree", tree, "-p", pair.initial, "-m", "mine")
      // The rival lands after the push read the remote's tips and before receive-pack
      // takes its ref locks: the lease is checked there, and the whole atomic push fails.
      const hook = join(pair.remote, "hooks", "pre-receive")
      await writeFile(
        hook,
        [
          "#!/bin/sh",
          "unset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES",
          `git update-ref refs/heads/main ${rival} ${pair.initial}`,
        ].join("\n"),
      )
      await chmod(hook, 0o755)

      const refused = createShellBackend().publish!(
        pair.left,
        [{ ref: "refs/heads/main", expect: pair.initial, oid: mine }],
        "origin",
      )
      await expect(refused).rejects.toBeInstanceOf(Conflict)
      await expect(refused).rejects.toMatchObject({ refs: ["refs/heads/main"] })
      await expect(refused).rejects.toThrow(`refs/heads/main is at ${rival}`)
      expect(await git(pair.remote, "rev-parse", "refs/heads/main")).toBe(rival)
    } finally {
      await pair.cleanup()
    }
  }, 30_000)

  /** @failure 25708: GitHub put the ref's lost lease in porcelain stdout, leaving stderr with only a generic push failure. */
  test("classifies GitHub's porcelain cannot-lock-ref only after the remote confirms its actual oid", async () => {
    const pair = await createRemoteRepos()
    const directory = await mkdtemp(join(tmpdir(), "gitomic-porcelain-lease-"))
    const bin = join(directory, "bin")
    await mkdir(bin)
    const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()
    const ref = "refs/heads/main"
    const tree = await git(pair.remote, "rev-parse", `${pair.initial}^{tree}`)
    const rival = await git(pair.remote, "commit-tree", tree, "-p", pair.initial, "-m", "rival")
    const mine = await git(pair.left, "commit-tree", tree, "-p", pair.initial, "-m", "mine")
    await git(pair.remote, "update-ref", ref, rival, pair.initial)
    await writeFile(
      join(bin, "git"),
      [
        "#!/usr/bin/env node",
        'const { spawnSync } = require("node:child_process")',
        "const args = process.argv.slice(2)",
        'if (args.includes("push")) {',
        "  process.stdout.write(`To https://github.com/beorn/hh-dev.git\\n!\\t${process.env.GITOMIC_MINE}:${process.env.GITOMIC_REF}\\t[remote rejected] (cannot lock ref '${process.env.GITOMIC_REF}': is at ${process.env.GITOMIC_RIVAL} but expected ${process.env.GITOMIC_EXPECT})\\nDone\\n`)",
        "  process.stderr.write(\"error: failed to push some refs to 'https://github.com/beorn/hh-dev.git'\\n\")",
        "  process.exit(1)",
        "}",
        'const result = spawnSync(process.env.GITOMIC_REAL_GIT, args, { stdio: "inherit" })',
        "process.exit(result.status ?? 1)",
      ].join("\n"),
    )
    await chmod(join(bin, "git"), 0o755)
    const restore = replaceEnvironment({
      GITOMIC_EXPECT: pair.initial,
      GITOMIC_MINE: mine,
      GITOMIC_REAL_GIT: realGit,
      GITOMIC_REF: ref,
      GITOMIC_RIVAL: rival,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    })
    try {
      const refused = createShellBackend().publish!(pair.left, [{ ref, expect: pair.initial, oid: mine }], "origin")
      await expect(refused).rejects.toBeInstanceOf(Conflict)
      await expect(refused).rejects.toMatchObject({ refs: [ref] })
      await expect(refused).rejects.toThrow(`${ref} is at ${rival}`)
      process.env.GITOMIC_RIVAL = pair.initial
      const unproven = createShellBackend().publish!(pair.left, [{ ref, expect: pair.initial, oid: mine }], "origin")
      await expect(unproven).rejects.not.toBeInstanceOf(Conflict)
      await expect(unproven).rejects.toThrow(`a fresh remote read found ${rival}`)
    } finally {
      restore()
      await rm(directory, { recursive: true, force: true })
      await pair.cleanup()
    }
  }, 30_000)

  /** @failure A lost-lease reading that ignored a row's other reason would call a hook refusal contention and replay into it. */
  test("an atomic publish with any non-lease rejection stays an error, even when receive-pack names a lost lease", async () => {
    const pair = await createRemoteRepos()
    const directory = await mkdtemp(join(tmpdir(), "gitomic-atomic-mixed-"))
    const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()
    const bin = join(directory, "bin")
    await mkdir(bin)
    await writeFile(
      join(bin, "git"),
      [
        "#!/usr/bin/env node",
        'const { spawnSync } = require("node:child_process")',
        "const args = process.argv.slice(2)",
        'if (args.includes("push")) {',
        '  process.stdout.write(`To origin\n!\t${"1".repeat(40)}:refs/heads/main\t[remote rejected] (atomic transaction failed)\n!\t${"1".repeat(40)}:refs/heads/side\t[remote rejected] (pre-receive hook declined)\nDone\n`)',
        '  process.stderr.write(`remote: error: cannot lock ref \'refs/heads/main\': is at ${"3".repeat(40)} but expected ${"4".repeat(40)}\\n`)',
        "  process.exit(1)",
        "}",
        'const result = spawnSync(process.env.GITOMIC_REAL_GIT, args, { stdio: "inherit" })',
        "process.exit(result.status ?? 1)",
      ].join("\n"),
    )
    await chmod(join(bin, "git"), 0o755)
    const restore = replaceEnvironment({
      GITOMIC_REAL_GIT: realGit,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    })
    try {
      const refused = createShellBackend().publish!(
        pair.left,
        [
          { ref: "refs/heads/main", expect: pair.initial, oid: "1".repeat(40) },
          { ref: "refs/heads/side", expect: "0".repeat(40), oid: "1".repeat(40) },
        ],
        "origin",
      )
      await expect(refused).rejects.toThrow("pre-receive hook declined")
      await expect(refused).rejects.not.toBeInstanceOf(Conflict)
    } finally {
      restore()
      await rm(directory, { recursive: true, force: true })
      await pair.cleanup()
    }
  }, 30_000)

  test("classifies both client-side and server-side lease losses as CAS contention", () => {
    expect(isRemoteCompareAndSwapRejection("!\trefs/heads/main:refs/heads/main\t[rejected] (stale info)\nDone\n")).toBe(
      true,
    )
    expect(
      isRemoteCompareAndSwapRejection(
        "!\tabc123:refs/heads/main\t[remote rejected] (incorrect old value provided)\nDone\n",
      ),
    ).toBe(true)
    expect(
      isRemoteCompareAndSwapRejection("!\tabc123:refs/heads/main\t[remote rejected] (policy denied)\nDone\n"),
    ).toBe(false)
  })
})

// @failure Raw proof reads lose binary commit bytes or accept malformed/missing object framing.
// @level l1
// @consumer STATE historical rewrite proof through Gitomic's native commit-only reader
// Existing structured readers decode metadata; they do not expose exact commit bytes or bounded batches.
test("raw commit batches preserve native bytes and refuse invalid framing", async () => {
  const { repo, initial, cleanup } = await createBareRepo()
  try {
    const tree = (await git(repo, "rev-parse", `${initial}^{tree}`)).trim()
    const raw = Buffer.concat([
      Buffer.from(
        `tree ${tree}\nparent ${initial}\nparent ${initial}\nauthor A <a@a> 1 +0000\ncommitter C <c@c> 2 +0000\n\n`,
      ),
      Buffer.from([0xff, 0, 0x80, 10]),
    ])
    const stored = await gitomic.runGit(["-C", repo, "hash-object", "-t", "commit", "-w", "--literally", "--stdin"], {
      input: raw,
    })
    expect(stored.code).toBe(0)
    const oid = stored.stdout.toString().trim()
    const found = await gitomic.readRawCommits(repo, [oid, oid], { maxBytes: 1024, timeoutMs: 5000 })
    expect(found.size).toBe(1)
    expect(found.get(oid)).toEqual(raw)
    const frame = Buffer.concat([Buffer.from(`${oid} commit 3\n`), Buffer.from([0xff, 0, 0x80]), Buffer.from("\n")])
    const invalid = [
      Buffer.from(`${oid} missing\n`),
      Buffer.from(`${initial} commit 3\nabc\n`),
      Buffer.from(`${oid} blob 3\nabc\n`),
      Buffer.from(`${oid} commit 4\nabc\n`),
      Buffer.from(`${oid} commit 3\nab`),
      Buffer.concat([frame, Buffer.from("extra")]),
    ]
    for (const stdout of invalid) {
      await expect(
        gitomic.readRawCommits(repo, [oid], {
          maxBytes: 1024,
          timeoutMs: 5000,
          run: async (args) => ({
            code: 0,
            stderr: Buffer.alloc(0),
            stdout: args.some((arg) => arg.startsWith("--batch-check")) ? Buffer.from(`${oid} commit 3\n`) : stdout,
          }),
        }),
      ).rejects.toThrow(oid)
    }
    const corruptedMetadata = Buffer.from(`${oid} commit 3\n`)
    corruptedMetadata[0] = corruptedMetadata[0]! | 0x80
    await expect(
      gitomic.readRawCommits(repo, [oid], {
        maxBytes: 1024,
        timeoutMs: 5000,
        run: async (args) => ({
          code: 0,
          stderr: Buffer.alloc(0),
          stdout: args.some((arg) => arg.startsWith("--batch-check")) ? corruptedMetadata : frame,
        }),
      }),
    ).rejects.toThrow(oid)
    await expect(gitomic.readRawCommits(repo, [oid], { maxBytes: raw.length - 1, timeoutMs: 5000 })).rejects.toThrow(
      /maxBytes/,
    )
    for (const maxBytes of [0, -1, 1.5, Number.NaN]) {
      await expect(gitomic.readRawCommits(repo, [], { maxBytes, timeoutMs: 5000 })).rejects.toThrow(
        "maxBytes must be a positive integer",
      )
    }
  } finally {
    await cleanup()
  }
})

// @failure Bounded native output grows without limit or returns before the emitting process completes.
// @level l1
// @consumer bounded raw commit transport, using the existing public native runner
// Existing timeout tests cover deadlines, not byte-triggered termination.
test("native output byte limit stops the emitter and preserves unlimited callers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gitomic-output-"))
  const pidFile = join(dir, "pid")
  try {
    await expect(
      gitomic.runCommand(
        process.execPath,
        [
          "-e",
          `require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>process.stdout.write(Buffer.alloc(4096)),1)`,
        ],
        { maxBytes: 1024, timeoutMs: 5000 },
      ),
    ).rejects.toThrow(/exceeded maxBytes 1024/)
    const pid = Number(await readFile(pidFile, "utf8"))
    expect(() => process.kill(pid, 0)).toThrow()
    await expect(
      gitomic.runCommand(process.execPath, ["-e", "process.stderr.write(Buffer.alloc(4096))"], { maxBytes: 1024 }),
    ).rejects.toThrow(/exceeded maxBytes 1024/)
    const free = await gitomic.runCommand(process.execPath, ["-e", "process.stdout.write(Buffer.alloc(4096))"], {
      timeoutMs: 5000,
    })
    expect(free.code).toBe(0)
    expect(free.stdout.length).toBe(4096)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// @failure Many or large commits exceed native batch bounds or lose objects while splitting a raw-byte request.
// @level l1
// @consumer public raw commit reader; the default-runner fidelity case above cannot exercise chunk boundaries cheaply
// Existing raw-byte parity tests cover one distinct commit, not cumulative or per-native limits.
test("raw commit batch bounds split large and many objects without changing exact bytes", async () => {
  const oids = Array.from({ length: 65_537 }, (_, i) => (i + 1).toString(16).padStart(40, "0"))
  const payloads = new Map(oids.map((oid, i) => [oid, Buffer.alloc(i < 2 ? 5 * 1024 * 1024 : 3, i % 256)]))
  const maxBytes = [...payloads.values()].reduce((n, b) => n + b.length, 0)
  const preflights: number[] = []
  const run: NonNullable<gitomic.ReadRawCommitsOptions["run"]> = async (args, options) => {
    const requested = options?.input?.toString().trim().split("\n") ?? []
    expect(requested.length).toBeLessThanOrEqual(65_536)
    if (args.some((arg) => arg.startsWith("--batch-check"))) preflights.push(requested.length)
    expect(options?.timeoutMs).toBe(5000)
    expect(options?.maxBytes).toBe(8 * 1024 * 1024)
    const stdout = Buffer.concat(
      requested.map((oid) => {
        const bytes = payloads.get(oid)
        if (bytes === undefined) throw Error(`unexpected test object ${oid}`)
        return args.some((arg) => arg.startsWith("--batch-check"))
          ? Buffer.from(`${oid} commit ${bytes.length}\n`)
          : Buffer.concat([Buffer.from(`${oid} commit ${bytes.length}\n`), bytes, Buffer.from("\n")])
      }),
    )
    if (stdout.length > 8 * 1024 * 1024) throw Error("native transport output bound exceeded")
    return { code: 0, stderr: Buffer.alloc(0), stdout }
  }
  const found = await gitomic.readRawCommits("/tmp/raw-commit-bound-fixture", [...oids, oids[0]!], {
    run,
    maxBytes,
    timeoutMs: 5000,
  })
  expect(found.size).toBe(65_537)
  // A population of this size is planned in two preflights, not one per 500 OIDs (28925).
  expect(preflights).toEqual([65_536, 1])
  for (const [oid, bytes] of payloads) expect(found.get(oid)?.equals(bytes)).toBe(true)
  await expect(
    gitomic.readRawCommits("/tmp/raw-commit-bound-fixture", oids, { run, maxBytes: maxBytes - 1, timeoutMs: 5000 }),
  ).rejects.toThrow(/exceeded maxBytes/)
})
