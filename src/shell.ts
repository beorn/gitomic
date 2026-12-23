import { AsyncLocalStorage } from "node:async_hooks"
import childProcess, { type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { setImmediate } from "node:timers"

import { fullJitter, type RandomUnit } from "@bearly/pacing"

import { syncDirectory } from "./durable.ts"
import {
  Conflict,
  GitProcessEnded,
  GitSignaled,
  GitTimeout,
  HistoryEdgesTeardown,
  PublicationRejected,
  RemoteWriteOutcomeUnknown,
  TreePathCollision,
} from "./errors.ts"
import {
  historyEdgeParentBytes,
  historyEdgeRecordStartBytes,
  historyEdgesByteOverflow,
  historyEdgesRecordOverflow,
  normalizeHistoryEdgeByteCap,
  historySkip,
  normalizeHistoryEdgeRecordCap,
} from "./history-edges.ts"
import { journalLeaseRejection, type LeaseRejectionUpdate } from "./lease-journal.ts"
import { rejectLegacyProvenance, validateRefNames } from "./options.ts"
import {
  assertRefUpdates,
  candidateTreeAttempts,
  commitContent,
  commitIdents,
  commitMeta,
  commitParents,
  commitTimestamp,
  formatCommitMessage,
  GENESIS_MESSAGE,
  GITOMIC_IDENT,
  INITIAL_TIMESTAMP,
  identProblem,
  isZeroOid,
  leaseConflict,
  parseCommit,
  refUnderPrefix,
  TRANSACTION_SEARCH_LIMIT,
  transactionLookupExceeded,
  transactionMatches,
  validateOid,
} from "./git-object.ts"
import { assertGitPrefixMatched, assertTreePath, normalizePath, normalizePrefix } from "./path.ts"
import { assertTreeEntryMode, sortTreeChanges } from "./types.ts"
import type {
  BlobValue,
  CommitInput,
  CommitMeta,
  GitomicBackend,
  HistoryEdgeEvent,
  Ident,
  Oid,
  PublishResult,
  RefSwap,
  RefUpdate,
  TreeChange,
  TreeEntry,
  TreeListing,
} from "./types.js"
import { decodeBlob, decodeUtf8 } from "./utf8.ts"

/** The complete output of one native Git command. */
export type GitResult = {
  stdout: Buffer
  stderr: Buffer
  code: number
}

type GitOptions = {
  /** Exact environment base for a shell-backend command. Omit to inherit process.env. */
  baseEnv?: NodeJS.ProcessEnv | undefined
  env?: NodeJS.ProcessEnv
  input?: string | Buffer
  /** Stop the command, and every process it started, after this many milliseconds. */
  timeoutMs?: number
  /** Bound combined stdout/stderr bytes; overflow stops the command group before rejecting. */
  maxBytes?: number
  /** Called once the child process has started (its `spawn` event), before it has run; for timing only (27155). */
  onSpawn?: () => void
}

/** Options for {@link runGit}. */
export type RunGitOptions = Omit<GitOptions, "baseEnv">

/** One local ref whose named object is absent from the repository. */
export type DanglingRef = Readonly<{ ref: string; oid: string }>

/** A function-local command seam for {@link danglingRefs}. */
export type DanglingRefsOptions = Readonly<{
  run?: (args: readonly string[], options?: RunGitOptions) => Promise<GitResult>
}>

/** One answer to a name supplied to {@link batchCheck}. */
export type BatchCheckResult =
  | Readonly<{ input: string; oid: string; type: "blob" | "tree" | "commit" | "tag" }>
  | Readonly<{ input: string; missing: true }>

/** A function-local command seam and deadline for {@link batchCheck}. */
export type BatchCheckOptions = Readonly<{
  run?: (args: readonly string[], options?: RunGitOptions) => Promise<GitResult>
  timeoutMs?: number
}>

/** Options for {@link createShellBackend}. */
export type ShellBackendOptions = {
  /** Opt into standard Git commit signing through the configured signer, under this required deadline. Unsigned by default. */
  signing?: { timeoutMs: number }
  /**
   * Default positive finite per-command limit for native Git commands without an explicit deadline. Snapshotted at
   * construction; omitted by default. A request to a kept process (42107) is limited from when it is written to the
   * process, after the requests ahead of it there; `absoluteDeadlineMs` bounds the wait as well.
   */
  localTimeoutMs?: number
  /**
   * Positive finite performance.now() deadline in this process; caps every non-streaming command, reserving group
   * teardown. A kept request whose deadline passed while it waited is refused before it is written.
   */
  absoluteDeadlineMs?: number
  /** Git executable used for every shell-backend command. A bare name resolves through `baseEnv`'s PATH. Defaults to `git`. */
  gitExecutable?: string
  /**
   * Exact base environment for every command this backend spawns. Unlike
   * `runGit(..., { env })`, omitted keys do not fall through to process.env.
   * Gitomic snapshots defined entries at construction and applies its prompt
   * and locale pins last.
   */
  baseEnv?: Readonly<NodeJS.ProcessEnv>
  /**
   * Limit, in milliseconds, for each fetch from and push to a remote. A command
   * past it rejects with `GitTimeout`. Defaults to 20 000.
   */
  remoteTimeoutMs?: number
  /** Forward host SIGTERM immediately, or let bounded commands drain to their own deadlines. Standalone lifetime only. */
  sigterm?: "forward" | "drain"
  /**
   * Who owns the processes this backend spawns.
   *
   * "standalone" (default): a bounded command (POSIX) and the history stream each lead their own process group;
   * Gitomic holds that group, forwards host SIGINT, SIGTERM and SIGHUP to it, and stops the GROUP on a deadline,
   * on output overflow and on an early return, so the helpers Git starts (ssh, index-pack, rev-list) go with it.
   *
   * "inherit": every child is created in the CALLER's process group. Gitomic holds no group and forwards no
   * signal; a deadline, an overflow or an early return stops the DIRECT child only (SIGTERM, then SIGKILL after
   * the grace). Helpers Git starts may outlive that child: the caller's own supervisor owns the group, reaps them
   * and proves their absence with its own process-group census. This is POSIX process-group membership, not a
   * security boundary: a descendant that deliberately calls setsid or setpgid leaves the group and is outside the
   * promise, and the bare exported helpers (runGit, runCommand, batchCheck called outside a backend operation)
   * have no backend and stay standalone.
   */
  lifetime?: "standalone" | "inherit"
  /**
   * Report what one `writeCommit` cost in Git child processes, and whether its candidate tree was reused instead of
   * rebuilt (39597). Called once per `writeCommit` call, after it settles, on success and failure alike; a throw from
   * the callback propagates through the write it observed, so the callback must not throw.
   */
  onWriteCommit?: (stats: WriteCommitStats) => void
  /**
   * Milliseconds a kept Git process may sit idle before it is closed. One `cat-file --batch`, `hash-object
   * --stdin-paths` (blobs and commits), `mktree --batch` and `update-ref --stdin` is kept open per repository, started
   * on first use, so a transaction starts no process once they are warm. Every backend this host process makes with
   * the same Git executable, lifetime, SIGTERM handling, idle close and environment (`baseEnv`, else the host's
   * environment when the backend was made) shares that one set. An idle one never keeps the host alive: when the
   * host exits, Git ends on stdin's EOF. Defaults to 30 000.
   */
  keptIdleMs?: number
}

/** What one `writeCommit` spawned, as {@link ShellBackendOptions.onWriteCommit} reports it. */
export type WriteCommitStats = Readonly<{
  /** Git child processes the write started: the kept processes (42107) the first time a write needs them, and
   * `commit-tree -S` for a signed commit. Zero once they run. */
  children: number
  /** True when the candidate tree a previous call built was reused byte-for-byte instead of rebuilt (38805). */
  reuse: boolean
}>

/** The default limit for one fetch or push to a remote. */
export const DEFAULT_REMOTE_TIMEOUT_MS = 20_000
const DANGLING_REF_SCAN_TIMEOUT_MS = 30_000
/** How long a stopped process group gets between SIGTERM and SIGKILL. */
const GROUP_STOP_GRACE_MS = 2_000

const DURABLE_GIT_CONFIG = ["-c", "core.fsync=loose-object,reference", "-c", "core.fsyncMethod=fsync"] as const
/** Who owns a shell-backend child; see {@link ShellBackendOptions.lifetime}. */
type Lifetime = "standalone" | "inherit"
const shellRuntime = new AsyncLocalStorage<{
  executable: string
  sigterm: "forward" | "drain"
  lifetime: Lifetime
  localTimeoutMs: number | undefined
  absoluteDeadlineMs: number | undefined
  /**
   * 39597 (@cto 2026-11-30): spawns under the enclosing `writeCommit`, so one counter proves the candidate-tree reuse
   * is taken in production and sizes what a tree build still costs. Set only while that call runs; every other
   * operation leaves it undefined and pays nothing.
   */
  census?: { children: number }
  /** The backend's kept Git processes (42107); absent outside a backend operation. */
  kept?: KeptProcesses
}>()
const selectedGit = (): string => shellRuntime.getStore()?.executable ?? "git"

export function createShellBackend(options: ShellBackendOptions = {}): GitomicBackend {
  return createShellRuntime(options).backend
}

export function createShellRuntime(options: ShellBackendOptions = {}): {
  backend: GitomicBackend
  /**
   * End the kept Git processes of this backend's configuration, which every backend made with the same options
   * shares (see `keptIdleMs`), once the requests already sent to them are answered; a later request starts them again.
   */
  close(): Promise<void>
  resolveGitDir(repo: string): Promise<string>
  refStorage(repo: string): Promise<"files" | "native">
  objectFormat(repo: string): Promise<"sha1" | "sha256">
} {
  const executable = options.gitExecutable ?? "git"
  if (executable.trim() === "") throw new TypeError("gitExecutable must name a Git executable")
  const sigterm = options.sigterm === undefined ? "forward" : options.sigterm
  if (sigterm !== "forward" && sigterm !== "drain") throw new TypeError('sigterm must be "forward" or "drain"')
  const lifetime: Lifetime = options.lifetime === undefined ? "standalone" : options.lifetime
  if (lifetime !== "standalone" && lifetime !== "inherit") {
    throw new TypeError('lifetime must be "standalone" or "inherit"')
  }
  // An inherited lifetime holds no group, so there is nothing for a deferred SIGTERM to drain.
  if (lifetime === "inherit" && sigterm === "drain") {
    throw new TypeError('sigterm "drain" needs the standalone lifetime: an inherited lifetime holds no process group')
  }
  const remoteTimeoutMs = normalizeTimeoutMs(options.remoteTimeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS, "remoteTimeoutMs")
  const signing =
    options.signing === undefined
      ? undefined
      : { timeoutMs: normalizeTimeoutMs(options.signing.timeoutMs, "signing.timeoutMs") }
  const localTimeoutMs =
    options.localTimeoutMs === undefined ? undefined : normalizeTimeoutMs(options.localTimeoutMs, "localTimeoutMs")
  const absoluteDeadlineMs =
    options.absoluteDeadlineMs === undefined
      ? undefined
      : normalizeTimeoutMs(options.absoluteDeadlineMs, "absoluteDeadlineMs")
  const baseEnv = snapshotEnvironment(options.baseEnv)
  const resolveGitDir = createGitDirResolver(baseEnv)
  const refStorages = new Map<string, Promise<"files" | "native">>()
  const objectFormats = new Map<string, Promise<"sha1" | "sha256">>()
  // Kept processes run with the environment this backend was made with, and every backend made with the same one and
  // the same Git executable, lifetime, SIGTERM handling and idle close shares them (42107): one set per repository.
  const kept = new KeptProcesses({
    executable,
    lifetime,
    sigterm,
    baseEnv: baseEnv ?? definedEnvironment(process.env),
    idleMs: normalizeTimeoutMs(options.keptIdleMs ?? DEFAULT_KEPT_IDLE_MS, "keptIdleMs"),
  })
  const genesisByGitDir = new Map<string, Promise<Oid>>()
  const candidateTrees = new WeakMap<object, { gitdir: string; input: CommitInput; tree: CommitTree }>()
  const refStorage = async (repo: string): Promise<"files" | "native"> =>
    resolveRefStorage(await resolveGitDir(repo), refStorages, baseEnv)
  const syncRefs = async (repo: string, updates: readonly RefUpdate[]): Promise<void> => {
    if (process.platform !== "linux" || (await refStorage(repo)) !== "files") return
    const directories = new Map<string, boolean>()
    for (const { ref, oid, expect } of updates) {
      if (oid === expect) continue // A successful no-op CAS writes no directory entry.
      let directory = dirname(join(repo, ref))
      for (;;) {
        directories.set(directory, (directories.get(directory) ?? true) && oid === null)
        if (directory === repo) break
        directory = dirname(directory)
      }
    }
    // Leaves before their parents: names must be durable before their ancestors.
    for (const [directory, mayBeDeleted] of [...directories].sort(([a], [b]) => b.length - a.length)) {
      try {
        await syncDirectory(fs.promises, directory)
      } catch (error) {
        if (mayBeDeleted && (error as NodeJS.ErrnoException).code === "ENOENT") continue
        throw error
      }
    }
  }
  const objectFormat = async (repo: string): Promise<"sha1" | "sha256"> => {
    const gitdir = await resolveGitDir(repo)
    let format = objectFormats.get(gitdir)
    if (format === undefined) {
      format = git(gitdir, ["rev-parse", "--show-object-format=storage"], { baseEnv }).then((output) => {
        const value = text(output)
        if (value !== "sha1" && value !== "sha256") {
          throw new Error(`unsupported Git object format: ${JSON.stringify(value)}`)
        }
        return value
      })
      objectFormats.set(gitdir, format)
    }
    try {
      return await format
    } catch (error) {
      objectFormats.delete(gitdir)
      throw error
    }
  }
  const backend: GitomicBackend = {
    objectFormat,
    head: async (repo, ref) => head(await resolveGitDir(repo), ref, baseEnv),
    readCommit: async (repo, oid) => {
      validateOid(oid)
      return parseCommit(oid, (await catObject(await resolveGitDir(repo), oid, "commit")).body)
    },
    readTree: async (repo, commit, prefix) => readTree(await resolveGitDir(repo), commit, prefix),
    readTreeExact: async (repo, commit, path) => readTreeExact(await resolveGitDir(repo), commit, path),
    readTreeDiff: async (repo, from, to) => readTreeDiff(await resolveGitDir(repo), from, to, baseEnv),
    readBlobs: async (repo, oids) => readBlobs(await resolveGitDir(repo), oids),
    // A completed commit is unreferenced until the compare-and-swap below adopts
    // it. Gitomic writes NO ref to protect that window: Git's default gc grace
    // (`gc.pruneExpire = 2.weeks.ago`) already covers a gap that is milliseconds
    // wide, and a hidden reachability ref is a durable trace the caller did not
    // ask for.
    //
    // RESIDUAL RISK — deliberately accepted, and stated in docs/reference.md so it does
    // not become an invisible assumption: a repository configured with an
    // aggressive `gc.pruneExpire`, or anyone running `git gc --prune=now` /
    // `git prune --expire=now` CONCURRENTLY with a transaction, can reclaim the
    // commit inside that window. The publish then fails loudly on the missing
    // object instead of moving the ref (see the pruned-mid-flight test in
    // tests/concurrency.test.ts). To close the hole rather than accept it, a
    // reachability ref belongs here — and the reference claim must change with it.
    writeCommit: async (repo, input) => {
      // 39597 (@cto 2026-11-30): the write's own git-child census, reported once per call through
      // `onWriteCommit`. It is the production proof that the candidate-tree reuse below is taken, and the number
      // that sizes what a tree build still costs, so the next design starts from a measurement.
      const census = options.onWriteCommit === undefined ? undefined : { children: 0 }
      let reused = false
      const write = async (): Promise<Oid> => {
        const gitdir = await resolveGitDir(repo)
        const attempt = candidateTreeAttempts.get(input)
        const previous = attempt === undefined ? undefined : candidateTrees.get(attempt)
        const buildInput: CommitInput =
          attempt === undefined
            ? input
            : {
                ...input,
                changes: new Map(
                  [...input.changes].map(([path, value]) => [
                    path,
                    value instanceof Uint8Array ? Uint8Array.from(value) : value,
                  ]),
                ),
                ...(input.modeSources === undefined ? {} : { modeSources: new Map(input.modeSources) }),
              }
        const reuse =
          previous?.gitdir === gitdir && sameTreeInputs(previous.input, buildInput) ? previous.tree : undefined
        reused = reuse !== undefined
        const { oid, trees, blobs, tree } = await writeCommit(gitdir, buildInput, baseEnv, signing, reuse)
        await syncCommitDirectories(gitdir, { commit: oid, trees, blobs })
        if (attempt !== undefined && tree !== undefined) {
          candidateTrees.set(attempt, { gitdir, input: buildInput, tree })
        }
        return oid
      }
      const runtime = shellRuntime.getStore()
      try {
        return await (census === undefined || runtime === undefined
          ? write()
          : shellRuntime.run({ ...runtime, census }, write))
      } finally {
        // A refused or failed write still spawned its children; the count is what it cost either way.
        if (census !== undefined) options.onWriteCommit?.({ children: census.children, reuse: reused })
      }
    },
    compareAndSwap: async (repo, ref, next, expected) => {
      const gitdir = await resolveGitDir(repo)
      const result = await compareAndSwap(gitdir, ref, next, expected)
      if (result === "swapped") await syncRefs(gitdir, [{ ref, oid: next, expect: expected }])
      return result
    },
    findTransaction: async (repo, tip, base, instance, seq) =>
      findTransaction(await resolveGitDir(repo), tip, base, instance, seq, baseEnv),
    isAncestor: async (repo, ancestor, descendant) =>
      isAncestor(await resolveGitDir(repo), ancestor, descendant, baseEnv),
    fetchRemote: async (repo, ref, remote) =>
      fetchRemote(await resolveGitDir(repo), ref, remote, remoteTimeoutMs, syncRefs, baseEnv),
    listRefs: async (repo, selection, remote) => {
      const selected = typeof selection === "string" ? selection : validateRefNames(selection)
      if (typeof selected !== "string" && remote !== undefined) {
        throw new TypeError("listRefs exact ref names are local only; omit remote")
      }
      if (typeof selected !== "string" && selected.size === 0) return new Map()
      return listRefs(await resolveGitDir(repo), selected, remote, remoteTimeoutMs, baseEnv)
    },
    readHistory: async (repo, tips, historyOptions) =>
      readHistory(await resolveGitDir(repo), tips, historyOptions, baseEnv),
    readCommits: async (repo, oids, commitsOptions) =>
      readCommits(await resolveGitDir(repo), oids, commitsOptions, baseEnv),
    countHistory: async (repo, tip) => countHistory(await resolveGitDir(repo), tip, baseEnv),
    writeGenesis: async (repo) => {
      const gitdir = await resolveGitDir(repo)
      let genesis = genesisByGitDir.get(gitdir)
      if (genesis === undefined) {
        genesis = writeGenesis(gitdir).then(async (written) => {
          await syncCommitDirectories(gitdir, written)
          return written.commit
        })
        genesisByGitDir.set(gitdir, genesis)
      }
      try {
        return await genesis
      } catch (error) {
        genesisByGitDir.delete(gitdir)
        throw error
      }
    },
    compareAndSwapRemote: async (repo, ref, next, expected, remote) => {
      const gitdir = await resolveGitDir(repo)
      const result = await compareAndSwapRemote(gitdir, ref, next, expected, remote, remoteTimeoutMs, baseEnv)
      if (result.landed && result.kept === "swapped") await syncRefs(gitdir, [{ ref, oid: next, expect: expected }])
      return result
    },
    publish: async (repo, updates, remote) => {
      const gitdir = await resolveGitDir(repo)
      const checked = assertRefUpdates(updates)
      if (remote !== undefined) return publishRemote(gitdir, checked, remote, remoteTimeoutMs, baseEnv)
      const result = await publishLocal(gitdir, checked, baseEnv)
      // An idempotent publish may only verify an already packed ref. Sync only
      // names this transaction changed; their directory failures remain errors.
      const changed = new Set(result.outcomes.filter(({ outcome }) => outcome !== "unchanged").map(({ ref }) => ref))
      await syncRefs(
        gitdir,
        checked.filter(({ ref }) => changed.has(ref)),
      )
      return result
    },
    fetchRefs: async (repo, refs, remote, options) =>
      fetchRefs(
        await resolveGitDir(repo),
        refs,
        remote,
        remoteTimeoutMs,
        baseEnv,
        options?.absent ?? "throw",
        false,
        options?.listed,
      ),
    fetchedTip: async (repo, ref, remote) =>
      (await heldTips(await resolveGitDir(repo), [ref], remote, baseEnv)).get(ref),
  }
  // Each backend owns its executable even when two backends run concurrently.
  // Keeping the selection in the async call chain lets the Git plumbing below
  // use one runner without adding an executable argument to every operation.
  const inRuntime = <T>(work: () => Promise<T>): Promise<T> =>
    shellRuntime.run({ executable, sigterm, lifetime, localTimeoutMs, absoluteDeadlineMs, kept }, work)
  const selectedBackend = Object.fromEntries(
    Object.entries(backend).map(([name, operation]) => {
      const invoke = (operation as (...args: unknown[]) => Promise<unknown>).bind(backend)
      return [name, (...args: unknown[]) => inRuntime(() => invoke(...args))]
    }),
    // The wrapped bag is structurally heterogeneous now that one member streams:
    // every other member returns a Promise, `readHistoryEdges` returns an
    // AsyncIterable. Widen through `unknown` for the deliberate re-type; the
    // runtime shape is asserted by the backend conformance tests.
  ) as unknown as GitomicBackend
  // `readHistoryEdges` is the one STREAMING operation: it returns an AsyncIterable
  // synchronously, so the Promise wrapper above would break its contract. It is
  // attached unwrapped, carrying the selected executable explicitly and resolving
  // the git dir inside that runtime at iteration time.
  selectedBackend.readHistoryEdges = (repo, tips, edgesOptions) =>
    readHistoryEdges(
      (target) => inRuntime(() => resolveGitDir(target)),
      executable,
      lifetime,
      repo,
      tips,
      edgesOptions,
      baseEnv,
    )
  return {
    backend: selectedBackend,
    close: () => kept.close(),
    resolveGitDir: (repo) => inRuntime(() => resolveGitDir(repo)),
    refStorage: (repo) => inRuntime(() => refStorage(repo)),
    objectFormat: (repo) => inRuntime(() => objectFormat(repo)),
  }
}

async function optionalRef(repo: string, ref: string, baseEnv?: NodeJS.ProcessEnv): Promise<Oid | undefined> {
  // A name's own value. Whether its objects are held ("fetch or not") is heldTips' question, never this one.
  const result = await run(selectedGit(), gitArgs(repo, ["rev-parse", "--verify", "--quiet", ref]), { baseEnv })
  if (result.code === 1 && result.stdout.length === 0) return undefined
  if (result.code !== 0) {
    const detail = result.stderr.toString("utf8").trim()
    throw new Error(`cannot inspect ref ${ref}${detail ? `: ${detail}` : ""}`)
  }
  return validateOid(text(result.stdout), `ref ${ref} points to an invalid Git object id`)
}

/**
 * Run one native Git command and collect its output. The one bounded runner in
 * Gitomic: with `timeoutMs`, the command leads its own process group, and past
 * the limit the whole group gets SIGTERM, then SIGKILL after a grace period, and
 * the call rejects with {@link GitTimeout}. A command that exits inside the limit
 * resolves by the limit even when a helper it started still holds its output.
 * A non-zero exit resolves with its code; the caller decides what that means.
 */
export async function runGit(args: readonly string[], options: RunGitOptions = {}): Promise<GitResult> {
  return run("git", args, options)
}

/**
 * Resolve the author `git commit` would record in the caller's repository and environment.
 * Missing or unusable identities return a diagnostic; process failures reject.
 * `env` overrides the inherited environment, as with {@link runGit}.
 */
export async function resolveGitAuthor(
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ author: Ident } | { problem: string }> {
  const result = await runGit(
    [...(options.cwd === undefined ? [] : ["-C", options.cwd]), "var", "GIT_AUTHOR_IDENT"],
    options.env === undefined ? {} : { env: options.env },
  )
  const line = result.stdout.toString("utf8").trim()
  const match = /^(.+?) <([^<>]*)> \d+ [+-]\d{4}$/u.exec(line)
  if (result.code !== 0 || match === null) {
    const detail = result.stderr.toString("utf8").trim().split("\n").at(-1) ?? ""
    return {
      problem: `no author identity (git var GIT_AUTHOR_IDENT exit ${result.code}${detail ? `: ${detail}` : ""})`,
    }
  }
  const author = { name: match[1] ?? "", email: match[2] ?? "" }
  const problem = identProblem(author)
  return problem === undefined ? { author } : { problem: `git var GIT_AUTHOR_IDENT ${problem}` }
}

/**
 * Run one command that is not Git through the same bounded runner: with `timeoutMs` it leads its own process group,
 * and past the limit the group is stopped and the call rejects with {@link GitTimeout}. For a repository's declared
 * candidate commands, which must never hang a writer.
 */
export async function runCommand(
  command: string,
  args: readonly string[],
  options: RunGitOptions = {},
): Promise<GitResult> {
  return run(command, args, options)
}

/** Git's stable C-locale texts for a fetch stopped by a locally dangling ref. */
export function isMissingObjectFetchError(detail: string): boolean {
  return /\bbad object refs\/|did not send all necessary objects/u.test(detail)
}

class BatchCheckCountError extends Error {
  readonly answered: number
  readonly requested: number
  constructor(answered: number, requested: number, repository: string) {
    super(`git cat-file --batch-check answered ${answered} lines for ${requested} names in ${repository}`)
    this.answered = answered
    this.requested = requested
  }
}

/** Check object names in order with one Git process; missing or malformed answers never disappear. */
export async function batchCheck(
  repository: string,
  names: readonly string[],
  options: BatchCheckOptions = {},
): Promise<readonly BatchCheckResult[]> {
  if (names.length === 0) return []
  for (const name of names) {
    if (name.length === 0 || name.includes("\n") || name.includes("\r")) {
      throw new TypeError(
        `git cat-file --batch-check received an invalid name in ${repository}: ${JSON.stringify(name)}`,
      )
    }
  }
  // The runner collects the full result, so Git can buffer writes across answers.
  const args = ["-C", resolve(repository), "cat-file", "--batch-check=%(objectname) %(objecttype)", "--buffer"]
  const checked = await (options.run ?? runGit)(args, {
    input: `${names.join("\n")}\n`,
    timeoutMs: options.timeoutMs ?? DANGLING_REF_SCAN_TIMEOUT_MS,
  })
  if (checked.code !== 0) throw commandFailure(repository, args, checked)
  const output = checked.stdout.toString("utf8")
  if (output !== "" && !output.endsWith("\n")) {
    throw new Error(`git cat-file --batch-check returned an unterminated answer in ${repository}`)
  }
  const answers = output === "" ? [] : output.slice(0, -1).split("\n")
  if (answers.length !== names.length) throw new BatchCheckCountError(answers.length, names.length, repository)
  return answers.map((answer, index) => {
    const input = names[index]
    if (input === undefined) throw new BatchCheckCountError(answers.length, names.length, repository)
    if (answer === `${input} missing`) return { input, missing: true }
    const present = /^([0-9a-f]{40}|[0-9a-f]{64}) (blob|tree|commit|tag)$/u.exec(answer)
    if (present?.[1] && present[2]) {
      return { input, oid: present[1], type: present[2] as "blob" | "tree" | "commit" | "tag" }
    }
    throw new Error(
      `git cat-file --batch-check returned a malformed answer in ${repository}: ${JSON.stringify(answer)}`,
    )
  })
}

/**
 * Every local ref whose named object is missing, from one explicit-format ref
 * listing and one ordered cat-file batch. A failed scan throws and never reads
 * as an empty result.
 */
export async function danglingRefs(
  repository: string,
  options: DanglingRefsOptions = {},
): Promise<readonly DanglingRef[]> {
  const invoke = options.run ?? runGit
  const at = ["-C", resolve(repository)] as const
  const listArgs = [...at, "for-each-ref", "--format=%(objectname) %(refname)"]
  const listed = await invoke(listArgs, { timeoutMs: DANGLING_REF_SCAN_TIMEOUT_MS })
  if (listed.code !== 0) throw commandFailure(repository, listArgs, listed)
  const refs = listed.stdout
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const space = line.indexOf(" ")
      if (space <= 0 || space === line.length - 1) {
        throw new Error(`git for-each-ref returned a malformed row in ${repository}: ${JSON.stringify(line)}`)
      }
      return {
        oid: validateOid(line.slice(0, space), "git for-each-ref returned a malformed id"),
        ref: line.slice(space + 1),
      }
    })
  if (refs.length === 0) return []
  let answers: readonly BatchCheckResult[]
  try {
    answers = await batchCheck(
      repository,
      refs.map(({ oid }) => oid),
      { run: invoke, timeoutMs: DANGLING_REF_SCAN_TIMEOUT_MS },
    )
  } catch (error) {
    if (error instanceof BatchCheckCountError) {
      throw new Error(
        `git cat-file --batch-check answered ${error.answered} lines for ${refs.length} refs in ${repository}`,
      )
    }
    throw error
  }
  return refs.filter((_, index) => {
    const answer = answers[index]
    if (answer === undefined) throw new BatchCheckCountError(answers.length, refs.length, repository)
    return "missing" in answer
  })
}

function commandFailure(repository: string, args: readonly string[], result: GitResult): Error {
  const detail = result.stderr.toString("utf8").trim() || result.stdout.toString("utf8").trim()
  const shown = args[0] === "-C" ? args.slice(2) : args
  return new Error(`git ${shown.join(" ")} failed (${result.code}) in ${repository}${detail ? `: ${detail}` : ""}`)
}

class AbsoluteDeadlineExpired extends Error {
  constructor(deadline: number, now: number, command: string, args: readonly string[]) {
    super(
      `absolute Git deadline expired before spawn: deadline=${deadline} now=${now} command=${command} ${args.join(" ")}`,
    )
    this.name = "AbsoluteDeadlineExpired"
  }
}

/**
 * What the caller's absolute deadline still allows, with group teardown reserved, or `undefined` without one. A spawn
 * or a wait that needs `needMs` and cannot have it throws {@link AbsoluteDeadlineExpired} naming the command it was for.
 */
function remainingBeforeAbsoluteDeadline(
  command: string,
  args: readonly string[],
  needMs = 0,
  runtime = shellRuntime.getStore(),
): number | undefined {
  if (runtime?.absoluteDeadlineMs === undefined) return undefined
  const now = performance.now()
  const remaining = runtime.absoluteDeadlineMs - now - GROUP_STOP_GRACE_MS
  if (remaining <= needMs) throw new AbsoluteDeadlineExpired(runtime.absoluteDeadlineMs, now, command, args)
  return remaining
}

async function run(command: string, args: readonly string[], options: GitOptions = {}): Promise<GitResult> {
  const runtime = shellRuntime.getStore()
  const selectedTimeoutMs = options.timeoutMs === undefined ? runtime?.localTimeoutMs : options.timeoutMs
  let timeoutMs = selectedTimeoutMs === undefined ? undefined : normalizeTimeoutMs(selectedTimeoutMs, "timeoutMs")
  const remaining = remainingBeforeAbsoluteDeadline(command, args)
  if (remaining !== undefined) timeoutMs = timeoutMs === undefined ? remaining : Math.min(timeoutMs, remaining)
  // oxlint-disable-next-line promise/param-names -- resolveResult cannot shadow the imported path.resolve.
  return new Promise((resolveResult, reject) => {
    const maxBytes = options.maxBytes === undefined ? undefined : normalizeHistoryEdgeByteCap(options.maxBytes)
    const bounded = (timeoutMs !== undefined || maxBytes !== undefined) && process.platform !== "win32"
    // A bounded standalone command leads its own process group, so the limit reaches
    // the helpers Git starts (ssh, index-pack) and not only Git itself.
    const { child, group, release } = spawnOwned(
      command,
      args,
      { ...(options.baseEnv ?? process.env), ...options.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      runtime?.lifetime ?? "standalone",
      bounded,
      runtime?.sigterm ?? "forward",
    )
    const census = runtime?.census
    if (census !== undefined) child.once("spawn", () => (census.children += 1))
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let settled = false
    let timedOut = false
    let outputOverflow: Error | undefined
    let outputBytes = 0
    let exitCode: number | null | undefined
    let exitSignal: NodeJS.Signals | null = null
    let limit: ReturnType<typeof setTimeout> | undefined
    let escalation: ReturnType<typeof setTimeout> | undefined
    // The command's result and the group's custody settle together, except when a stop FAILED: the command then
    // rejects at once, but a standalone group that may still be alive stays held (and host signals forwarded to it)
    // until the child's real close, as the history stream does. Release happens exactly once either way.
    let holdUntilClose = false
    const settle = (finish: () => void, custody: "release" | "hold" = "release"): void => {
      if (settled) return
      settled = true
      clearTimeout(limit)
      clearTimeout(escalation)
      if (custody === "hold") holdUntilClose = true
      else release()
      finish()
    }
    // A child that failed to start (EMFILE, ENOENT) reports it with an "error" event and may have no pipes at all.
    // Listen first and touch no pipe it lacks: a later "error" with no listener takes the whole host down (@cto
    // 6c9330ac). A stop signal `kill` could not deliver arrives here too, possibly more than once, so the listener
    // stays on; `settle` is idempotent. A failure after the spawn leaves a standalone group possibly alive, so
    // custody is kept until the real close (before the spawn there is no hold to keep).
    child.on("error", (error) => settle(() => reject(error), "hold"))
    if ([child.stdin, child.stdout, child.stderr].some((pipe: unknown) => pipe === null || pipe === undefined)) {
      settle(() => reject(new Error(`${describeGitCommand(command, args)} could not start: it has no stdio pipes`)))
      return
    }
    if (options.onSpawn !== undefined) child.once("spawn", options.onSpawn)
    const settleOutcome = (code: number | null, signal: NodeJS.Signals | null): void => {
      settle(() => {
        const capturedStderr = Buffer.concat(stderr)
        if (outputOverflow !== undefined) {
          reject(outputOverflow)
        } else if (signal !== null) {
          reject(new GitSignaled(describeGitCommand(command, args), signal, capturedStderr.toString("utf8")))
        } else if (code === null) {
          reject(new Error(`${describeGitCommand(command, args)} ended without an exit code or signal`))
        } else {
          resolveResult({ stdout: Buffer.concat(stdout), stderr: capturedStderr, code })
        }
      })
    }
    // Stops what is left of a bounded command's group and stops reading pipes a
    // helper that left the group could otherwise hold open indefinitely.
    // A stop that fails for a reason other than "already gone" settles the command through its failure path:
    // thrown from a timer or a pipe callback it would otherwise escape as an uncaught error and leave the
    // command pending forever.
    const stop = (signal: NodeJS.Signals): void => {
      try {
        stopProcess(child, signal, group)
      } catch (error) {
        settle(() => reject(error), "hold")
      }
    }
    const abandonHelpers = (): void => {
      stop("SIGKILL")
      child.stdout.destroy()
      child.stderr.destroy()
    }
    if (timeoutMs !== undefined) {
      limit = setTimeout(() => {
        const exited = exitCode
        if (exited !== undefined) {
          // The command finished inside its limit; only a helper it started
          // still holds the output pipes, so the command's own result stands.
          abandonHelpers()
          settleOutcome(exited, exitSignal)
          return
        }
        timedOut = true
        // Arm the escalation BEFORE the first stop: a stop that fails settles the command synchronously, and
        // `settle` must find the timer to clear it, or a SIGKILL fires later at a pid the OS may have reused.
        escalation = setTimeout(() => stop("SIGKILL"), GROUP_STOP_GRACE_MS)
        stop("SIGTERM")
      }, timeoutMs)
    }
    const collect = (chunks: Buffer[], chunk: Buffer): void => {
      if (outputOverflow !== undefined) return
      outputBytes += chunk.length
      if (maxBytes !== undefined && outputBytes > maxBytes) {
        outputOverflow = new Error(
          `${describeGitCommand(command, args)} exceeded maxBytes ${maxBytes} after ${outputBytes} bytes`,
        )
        // Arm the escalation BEFORE the first stop: a stop that fails settles the command synchronously, and
        // `settle` must find the timer to clear it, or a SIGKILL fires later at a pid the OS may have reused.
        escalation = setTimeout(() => stop("SIGKILL"), GROUP_STOP_GRACE_MS)
        stop("SIGTERM")
        return
      }
      chunks.push(chunk)
    }
    child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk))
    child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk))
    // A stopped command settles when its own process exits, not when its pipes close.
    child.once("exit", (code, signal) => {
      exitCode = code
      exitSignal = signal
      if (outputOverflow !== undefined) {
        abandonHelpers()
        settle(() => reject(outputOverflow))
        return
      }
      if (!timedOut) return
      abandonHelpers()
      settle(() =>
        reject(
          new GitTimeout(describeGitCommand(command, args), timeoutMs ?? 0, { stopped: group ? "group" : "child" }),
        ),
      )
    })
    child.once("close", (code, signal) => {
      // The real close is the one proof a group kept past a failed stop is gone: release it here, exactly once.
      if (holdUntilClose) release()
      if (timedOut) return
      settleOutcome(code, signal)
    })
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      // A command stopped at its limit closes stdin under a pending write; the
      // limit is then the reported outcome. A command that exits (or closes
      // stdin) without reading all of its input breaks the pipe: its exit code
      // is the result, never the EPIPE. Any other stdin failure is the result.
      if (timedOut || outputOverflow !== undefined || error.code === "EPIPE") return
      settle(() => reject(error))
    })
    child.stdin.end(options.input)
  })
}

/** How long a kept Git process may sit idle before it is closed; see {@link ShellBackendOptions.keptIdleMs}. */
const DEFAULT_KEPT_IDLE_MS = 30_000
/** The tail of stderr one kept request keeps for its error: where Git's fatal line is. */
const KEPT_STDERR_CHARS = 16_384
/**
 * Requests one kept process serves before it is replaced. `update-ref --stdin` keeps every commit it parsed for a
 * transaction (Git's save_commit_buffer), about 500 bytes each, so a process serving a fleet without end would grow by
 * megabytes an hour; one fresh start every few thousand requests costs nothing measurable.
 */
const KEPT_REQUESTS_PER_PROCESS = 4_096

/**
 * The plumbing a shell backend keeps open, one process per repository each (42107, @cto d10922b1): every read and
 * write a transaction makes runs on these, so a commit starts no process once they are warm. Measured on a
 * 115,500-commit store under host load 85: a commit that started about 22 processes took p50 628 ms; the same
 * commit on kept processes, 40 ms.
 */
const KEPT_COMMANDS = {
  /** Refs, commits, trees and blobs by name: `<name>\n` in; `<oid> <type> <size>\n<bytes>\n` or `<name> missing\n` out. */
  read: ["cat-file", "--batch"],
  /** Blob files, one path per line, written and synced under `core.fsync`; one id per line out. */
  blobs: [...DURABLE_GIT_CONFIG, "hash-object", "-w", "--stdin-paths", "--no-filters"],
  /** Files holding an unsigned commit's exact bytes; Git checks each with fsck before writing it. */
  commits: [...DURABLE_GIT_CONFIG, "hash-object", "-t", "commit", "-w", "--stdin-paths", "--no-filters"],
  /** Trees as NUL-terminated `ls-tree` records, each tree ended by an empty one; one id per tree out, at once. */
  trees: [...DURABLE_GIT_CONFIG, "mktree", "-z", "--batch"],
  /** Ref transactions: `start`, updates, `prepare`, `commit`. Git ends the process when one is refused. */
  refs: [...DURABLE_GIT_CONFIG, "update-ref", "--stdin"],
} as const
type KeptCommand = keyof typeof KEPT_COMMANDS

/** One request's answer, read from the process it was written to: whole lines and counted bytes. */
type KeptAnswer = {
  /** The next line, without its newline; throws {@link GitSignaled} or {@link GitProcessEnded} once it ended. */
  line(): Promise<Buffer>
  /** The next `count` bytes. Throws {@link GitSignaled} or {@link GitProcessEnded} once it ended short of them. */
  bytes(count: number): Promise<Buffer>
}

type KeptSettings = {
  readonly executable: string
  readonly lifetime: Lifetime
  readonly sigterm: "forward" | "drain"
  /** What a kept process runs with: the backend's baseEnv, or the host's environment when the backend was made. */
  readonly baseEnv: NodeJS.ProcessEnv
  readonly idleMs: number
}

type ShellRuntimeState = NonNullable<ReturnType<typeof shellRuntime.getStore>>

/** What a kept request writes: the bytes, or a function that gives them when the request's turn begins. */
type KeptInput = string | Buffer | (() => string | Buffer)

/** One started kept process and what it has said; a request reads only from the process it was written to. */
class KeptProcess {
  readonly #chunks: Buffer[] = []
  #hold: ReturnType<typeof setInterval> | undefined
  #size = 0
  #wake: (() => void) | undefined
  #closed: () => void = noRelease
  #exited: () => void = noRelease
  readonly child: ChildProcessWithoutNullStreams
  readonly group: boolean
  /** Settles when the process has ended and its pipes are drained (or it never started). */
  readonly closed = new Promise<void>((resolve) => {
    this.#closed = resolve
  })
  /** Settles when the process itself has ended (or never started); a helper may still hold its pipes. */
  readonly exited = new Promise<void>((resolve) => {
    this.#exited = resolve
  })
  /** What it wrote to stderr since the current request began. */
  stderr = ""
  /** Requests written to it so far; at {@link KEPT_REQUESTS_PER_PROCESS} it is replaced. */
  served = 0
  /**
   * Where an "error" on the live process goes: a stop signal `kill` could not deliver (Node reports EPERM that way on
   * the direct-child route). The request or close in hand takes it; with none in hand it is reported, never dropped.
   */
  onError: (error: Error) => void = warnKeptProcess
  /** How it ended, once it has; a start failure carries its cause. */
  ended: { readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly cause?: unknown } | undefined

  constructor(child: ChildProcessWithoutNullStreams, group: boolean) {
    this.child = child
    this.group = group
    // A child that failed to start, or a stop signal `kill` could not deliver, reports here; a later "error" with no
    // listener would take the whole host down, so the listener stays on.
    child.on("error", (cause) => {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) this.onError(cause)
      else this.#end(null, null, cause)
    })
    child.stdout.on("data", (chunk: Buffer) => {
      this.#chunks.push(chunk)
      this.#size += chunk.length
      this.#notify()
    })
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-KEPT_STDERR_CHARS)
    })
    // A write into a process that has just ended breaks the pipe: the end is what the request reports, not the EPIPE.
    child.stdin.on("error", noRelease)
    child.once("exit", () => this.#exited())
    child.once("close", (code: number | null, signal: NodeJS.Signals | null) => this.#end(code, signal))
  }

  #end(code: number | null, signal: NodeJS.Signals | null, cause?: unknown): void {
    this.ended ??= { code, signal, ...(cause === undefined ? {} : { cause }) }
    this.#exited()
    this.#closed()
    this.#notify()
  }

  #notify(): void {
    const wake = this.#wake
    this.#wake = undefined
    wake?.()
  }

  #more(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.#wake = resolve
    })
  }

  #newline(): number {
    let offset = 0
    for (const chunk of this.#chunks) {
      const at = chunk.indexOf(0x0a)
      if (at >= 0) return offset + at
      offset += chunk.length
    }
    return -1
  }

  #take(count: number): Buffer {
    const parts: Buffer[] = []
    let needed = count
    while (needed > 0) {
      const chunk = this.#chunks[0] as Buffer
      if (chunk.length <= needed) {
        parts.push(chunk)
        this.#chunks.shift()
        needed -= chunk.length
      } else {
        parts.push(chunk.subarray(0, needed))
        this.#chunks[0] = chunk.subarray(needed)
        needed = 0
      }
    }
    this.#size -= count
    return parts.length === 1 ? (parts[0] as Buffer) : Buffer.concat(parts, count)
  }

  answer(command: string): KeptAnswer {
    const ended = (): GitSignaled | GitProcessEnded => {
      const { code, signal, cause } = this.ended as NonNullable<KeptProcess["ended"]>
      const options = cause === undefined ? undefined : { cause }
      // A signal ends a kept process as it ends a one-shot one: hosts match GitSignaled to tell their own stop
      // (SIGTERM, SIGINT) from a failure, so the kept path must not name it differently.
      if (signal !== null) return new GitSignaled(command, signal, this.stderr, options)
      return new GitProcessEnded(command, code, this.stderr, options)
    }
    return {
      line: async () => {
        for (;;) {
          const at = this.#newline()
          if (at >= 0) {
            const line = this.#take(at)
            this.#take(1)
            return line
          }
          if (this.ended !== undefined) throw ended()
          await this.#more()
        }
      },
      bytes: async (count) => {
        while (this.#size < count) {
          if (this.ended !== undefined) throw ended()
          await this.#more()
        }
        return this.#take(count)
      },
    }
  }

  /**
   * Keep the host alive while a request is in it, with a timer of its own: the pipes are never ref'd again once let
   * go, because Bun 1.4 keeps a pipe that was ref'd and then unref'd holding the host for good (Node does not).
   */
  hold(): void {
    this.#hold ??= setInterval(noRelease, 2 ** 30)
  }

  /**
   * Stop it, its group when it leads one: SIGTERM, then SIGKILL after {@link GROUP_STOP_GRACE_MS} unless it has
   * exited. A stop that fails goes to {@link onError}.
   */
  terminate(): void {
    const signal = (name: NodeJS.Signals): void => {
      try {
        stopProcess(this.child, name, this.group)
      } catch (error) {
        this.onError(error as Error)
      }
    }
    const escalation = setTimeout(() => signal("SIGKILL"), GROUP_STOP_GRACE_MS)
    escalation.unref()
    void this.exited.then(() => clearTimeout(escalation))
    signal("SIGTERM")
  }

  /** Idle: the host may exit, and Git then ends on stdin's EOF. */
  letGo(): void {
    clearInterval(this.#hold)
    this.#hold = undefined
    this.child.unref()
    for (const pipe of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      ;(pipe as { unref?: () => void }).unref?.()
    }
  }
}

/**
 * One kept Git command on one repository (42107). Requests run one at a time, in order, each on a live process
 * started on first use. A request has the deadline a `run()` would have and is stopped the way `run()` stops one:
 * SIGTERM, SIGKILL after {@link GROUP_STOP_GRACE_MS}, and a {@link GitTimeout} once the process has exited. Under a
 * standalone lifetime the process leads its own group, because Gitomic itself stops it (a deadline, an answer it
 * could not read, the idle close), and the group is held for host signals only while a request is in it. A process
 * that ends, or whose answer could not be read whole, fails the request it was in with a named error and is replaced
 * at the next request. An idle process lets the host exit and is closed after `idleMs`.
 */
class KeptGit {
  #process: KeptProcess | undefined
  #tail: Promise<unknown> = Promise.resolve()
  /** Requests and closes queued or running; with none and no process, this command leaves the table. */
  #pending = 0
  #idle: ReturnType<typeof setTimeout> | undefined
  readonly #args: string[]
  readonly #label: string
  readonly #settings: KeptSettings
  readonly #vacant: () => void

  constructor(gitdir: string, command: KeptCommand, settings: KeptSettings, vacant: () => void) {
    this.#settings = settings
    this.#vacant = vacant
    this.#args = gitArgs(gitdir, KEPT_COMMANDS[command])
    this.#label = describeGitCommand(settings.executable, this.#args)
  }

  /** One request: `input` (or what it gives when its turn begins) is written, and `read` reads its answer. */
  request<T>(input: KeptInput, read: (answer: KeptAnswer) => Promise<T>): Promise<T> {
    const runtime = shellRuntime.getStore()
    return this.#turn(() => this.#serve(runtime, input, read))
  }

  /** End the process once the requests before this call are answered. */
  close(): Promise<void> {
    return this.#turn(() => this.#close())
  }

  /** `work` after every turn queued before it. Once no turn is left and no process runs, the command is vacant. */
  #turn<T>(work: () => Promise<T>): Promise<T> {
    this.#pending += 1
    const turn = this.#tail.then(work)
    const settled = (): void => {
      this.#pending -= 1
      if (this.#pending === 0 && this.#process === undefined) this.#vacant()
    }
    this.#tail = turn.then(settled, settled)
    return turn
  }

  #serve<T>(
    runtime: ShellRuntimeState | undefined,
    input: KeptInput,
    read: (answer: KeptAnswer) => Promise<T>,
  ): Promise<T> {
    // Taken as the turn begins, before any refusal, so a request others join is closed to them from here on.
    const bytes = typeof input === "function" ? input() : input
    const { executable, sigterm, idleMs } = this.#settings
    // The caller's deadline first: one already spent refuses the request before it touches the process.
    let timeoutMs = runtime?.localTimeoutMs
    const remaining = remainingBeforeAbsoluteDeadline(executable, this.#args, 0, runtime)
    if (remaining !== undefined) timeoutMs = timeoutMs === undefined ? remaining : Math.min(timeoutMs, remaining)
    clearTimeout(this.#idle)
    this.#idle = undefined
    const current = this.#process
    const kept = current !== undefined && current.ended === undefined ? current : this.#start(runtime)
    kept.stderr = ""
    kept.served += 1
    kept.hold()
    const pid = kept.child.pid
    const release = kept.group && pid !== undefined ? holdGroup(pid, sigterm) : noRelease
    // oxlint-disable-next-line promise/param-names -- resolveAnswer cannot shadow the imported path.resolve.
    return new Promise<T>((resolveAnswer, reject) => {
      let settled = false
      let timedOut = false
      let limit: ReturnType<typeof setTimeout> | undefined
      let escalation: ReturnType<typeof setTimeout> | undefined
      // As in `run()`: the request and the group's custody settle together, except when a stop FAILED. The request
      // then rejects at once, but a group that may still be alive stays held until the process's real close.
      const settle = (finish: () => void, custody: "release" | "hold" = "release"): void => {
        if (settled) return
        settled = true
        clearTimeout(limit)
        clearTimeout(escalation)
        kept.onError = warnKeptProcess
        if (custody === "hold") void kept.closed.then(release)
        else release()
        kept.letGo()
        if (this.#process === kept && kept.served >= KEPT_REQUESTS_PER_PROCESS) {
          // It has served its share: the next request starts a fresh process, and this one ends on its EOF.
          this.#process = undefined
          void this.#finish(kept, false).catch(warnKeptProcess)
        } else if (this.#process === kept) {
          this.#idle = setTimeout(() => void this.close().catch(warnKeptProcess), idleMs)
          this.#idle.unref()
        }
        finish()
      }
      // This process is done: the next request starts a fresh one.
      const retire = (): void => {
        if (this.#process === kept) this.#process = undefined
      }
      // A stop that fails for a reason other than "already gone" settles the request through its failure path, as
      // in `run()`: thrown from a timer, or reported later as an "error", it would otherwise leave it pending forever.
      const stopFailed = (error: unknown): void => {
        retire()
        settle(() => reject(error), "hold")
      }
      kept.onError = stopFailed
      const stop = (signal: NodeJS.Signals): void => {
        try {
          stopProcess(kept.child, signal, kept.group)
        } catch (error) {
          stopFailed(error)
        }
      }
      // Both outcomes settle the request; neither handler throws, so the chain itself needs no catch.
      void read(kept.answer(this.#label)).then(
        (value) => settle(() => resolveAnswer(value)),
        (error: unknown) => {
          retire()
          // A request stopped at its deadline reports the deadline, once the process has exited.
          if (timedOut) return
          // Still running but out of step with its answers: stopped, its group included.
          if (kept.ended === undefined) kept.terminate()
          // One that never started fails as `run()` fails: with the spawn's own error.
          const unstarted =
            error instanceof GitProcessEnded && kept.child.pid === undefined && error.cause !== undefined
          settle(() => reject(unstarted ? (error.cause as Error) : error))
        },
      )
      if (timeoutMs !== undefined) {
        limit = setTimeout(() => {
          timedOut = true
          retire()
          // Arm the escalation BEFORE the first stop: a stop that fails settles the request synchronously, and
          // `settle` must find the timer to clear it, or a SIGKILL fires later at a pid the OS may have reused.
          escalation = setTimeout(() => stop("SIGKILL"), GROUP_STOP_GRACE_MS)
          stop("SIGTERM")
          void kept.exited.then(() =>
            settle(() =>
              reject(new GitTimeout(this.#label, timeoutMs as number, { stopped: kept.group ? "group" : "child" })),
            ),
          )
        }, timeoutMs)
      }
      kept.child.stdin.write(bytes)
    })
  }

  #start(runtime: ShellRuntimeState | undefined): KeptProcess {
    const { executable, lifetime, sigterm, baseEnv } = this.#settings
    const env = { ...baseEnv, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" }
    const { child, group, release } = spawnOwned(executable, this.#args, env, lifetime, true, sigterm)
    // A kept process's group is held for host signals only while a request is in it (#serve).
    release()
    const census = runtime?.census
    if (census !== undefined) child.once("spawn", () => (census.children += 1))
    const kept = new KeptProcess(child, group)
    this.#process = kept
    watchHostExit()
    return kept
  }

  /** A Git process of this command is running now. */
  get running(): boolean {
    return this.#process !== undefined && this.#process.ended === undefined
  }

  async #close(): Promise<void> {
    clearTimeout(this.#idle)
    this.#idle = undefined
    const kept = this.#process
    this.#process = undefined
    // An explicit close is awaited: the host stays up until Git has ended.
    if (kept !== undefined) await this.#finish(kept, true)
  }

  /**
   * Git ends on stdin's EOF; one that has not within the grace is stopped, its group included, and named if it lives
   * on. `hold` keeps the host up meanwhile; a process retired in the background does not, and ends on EOF anyway.
   */
  async #finish(kept: KeptProcess, hold: boolean): Promise<void> {
    if (kept.ended !== undefined) return
    let failure: Error | undefined
    kept.onError = (error) => (failure ??= error)
    if (hold) kept.hold()
    try {
      kept.child.stdin.end()
      for (const signal of [undefined, "SIGTERM", "SIGKILL"] as const) {
        if (signal !== undefined) stopProcess(kept.child, signal, kept.group)
        if (failure !== undefined) throw failure
        if (await settlesWithin(kept.exited, GROUP_STOP_GRACE_MS)) return
      }
      throw new Error(`${this.#label} (pid ${kept.child.pid}) did not end on EOF, SIGTERM or SIGKILL`)
    } finally {
      kept.onError = warnKeptProcess
      kept.letGo()
    }
  }
}

function warnKeptProcess(error: unknown): void {
  process.emitWarning(
    `gitomic could not stop a kept Git process: ${error instanceof Error ? error.message : String(error)}`,
    { code: "GITOMIC_KEPT_PROCESS" },
  )
}

/** The kept commands, by their key in {@link keptGits}, that the operations of one {@link inKeptSession} call used. */
const keptSessions = new AsyncLocalStorage<Set<string>>()

/**
 * Run `call` as one session (42107, @cto): every kept Git process an operation inside it used is closed when it
 * settles, before its result is returned or its error rethrown, so a one-shot command leaves no Git process behind
 * it. A close that fails never replaces the call's own outcome, which already happened: it is reported as a
 * `GITOMIC_KEPT_PROCESS` warning beside the call's value or error. A long-lived host leaves its kept processes to
 * their idle close instead.
 */
export async function inKeptSession<T>(call: () => Promise<T>): Promise<T> {
  const used = new Set<string>()
  try {
    return await keptSessions.run(used, call)
  } finally {
    await closeKept([...used].flatMap((key) => keptGits.get(key) ?? []))
  }
}

/**
 * Every kept Git command of this host process, ONE per configuration, command and repository (42107, @cto: one set
 * per repository): a host that makes a backend per call still runs one set. A command leaves the table once it is
 * vacant (closed, retired or ended, with nothing queued), and the next request on it starts it afresh.
 */
const keptGits = new Map<string, KeptGit>()

let hostExitWatched = false

/** From the first kept process on, a host that ends on its own ends its kept processes first. */
function watchHostExit(): void {
  if (hostExitWatched) return
  hostExitWatched = true
  process.on("beforeExit", endKeptBeforeHostExit)
}

/**
 * The host's event loop is empty and it is about to exit: end every kept Git process still running, and wait for it.
 * Let go, Git would end on stdin's EOF once its host was gone, but as an orphan, reaped only when its new parent gets
 * round to it and a zombie in its group until then: under the "inherit" lifetime the host's own group, which a caller
 * proving that group gone reads alive (42107: cas-p99's evidence child). The closes hold the host up; once they settle
 * `beforeExit` comes again and finds nothing running. A host that calls `process.exit()` skips this, and its kept
 * processes end on EOF as before.
 */
function endKeptBeforeHostExit(): void {
  const running = [...keptGits.values()].filter((kept) => kept.running)
  if (running.length > 0) void closeKept(running)
}

/** Close each of `kept`; a close that fails is a `GITOMIC_KEPT_PROCESS` warning, never a throw. */
async function closeKept(kept: readonly KeptGit[]): Promise<void> {
  const closing = await Promise.allSettled(kept.map((one) => one.close()))
  for (const settled of closing) if (settled.status === "rejected") warnKeptProcess(settled.reason)
}

/**
 * A configuration's share of {@link keptGits}: the Git executable, lifetime, SIGTERM handling, idle close and
 * environment its processes run with. Every shell backend made with the same ones uses the same processes.
 */
class KeptProcesses {
  readonly #settings: KeptSettings
  readonly #configuration: string

  constructor(settings: KeptSettings) {
    this.#settings = settings
    // The environment enters by its digest, never as text: it can hold credentials.
    const environment = Object.entries(settings.baseEnv).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    this.#configuration = createHash("sha256")
      .update(JSON.stringify([settings.executable, settings.lifetime, settings.sigterm, settings.idleMs, environment]))
      .digest("hex")
  }

  get(gitdir: string, command: KeptCommand): KeptGit {
    const key = `${this.#configuration}\0${command}\0${gitdir}`
    keptSessions.getStore()?.add(key)
    const kept = keptGits.get(key)
    if (kept !== undefined) return kept
    const made: KeptGit = new KeptGit(gitdir, command, this.#settings, () => {
      if (keptGits.get(key) === made) keptGits.delete(key)
    })
    keptGits.set(key, made)
    return made
  }

  /** End this configuration's kept processes, once the requests already sent to them are answered. */
  async close(): Promise<void> {
    const mine = `${this.#configuration}\0`
    await Promise.all([...keptGits].flatMap(([key, kept]) => (key.startsWith(mine) ? [kept.close()] : [])))
  }
}

/** The selected backend's kept `command` on `repo`; a call outside a backend operation has none and is refused. */
function keptGit(repo: string, command: KeptCommand): KeptGit {
  const kept = shellRuntime.getStore()?.kept
  if (kept === undefined) {
    throw new Error(
      `gitomic: git ${KEPT_COMMANDS[command].filter((arg) => !arg.startsWith("core.") && arg !== "-c").join(" ")} ` +
        "runs on a shell backend's kept process, and this call is outside a backend operation",
    )
  }
  return kept.get(repo, command)
}

/** A `cat-file --batch` object: its id, type and bytes. */
type CatObject = { readonly oid: Oid; readonly type: string; readonly body: Buffer }

/** Names asked of one kept reader per request at most, unless one ask alone holds more. */
const KEPT_NAMES_PER_REQUEST = 1_024

/** A kept reader's open request: the names asked of it since its last request began, each once. */
type OpenAsk = {
  readonly names: string[]
  readonly at: Map<string, number>
  /** The limits it is served under: an ask joins it only under the same, so none waits past its own deadline. */
  readonly localTimeoutMs: number | undefined
  readonly absoluteDeadlineMs: number | undefined
  readonly answers: Promise<(CatObject | undefined)[]>
}

/**
 * A name Git resolves without a ref: an object id, alone or followed by a path in its tree. Git answers one with its
 * object, `missing` or `submodule` and never refuses it, so asks of such names can share a request. Any other name
 * (a ref, as `head` reads) is asked in a request of its own: a name Git refuses fails only the caller that asked it.
 */
const SHAREABLE_NAME = /^(?:[0-9a-f]{40}|[0-9a-f]{64})(?::|$)/

/**
 * The open request of each kept reader. Asks made while the reader is busy join it and go out together as its next
 * request (42107), so a write that looks up a thousand paths at once costs a few requests, not a thousand. It closes
 * to new asks when its turn begins, or when it holds {@link KEPT_NAMES_PER_REQUEST} names.
 */
const openAsks = new WeakMap<KeptGit, OpenAsk>()

function openAsk(reader: KeptGit, runtime: ShellRuntimeState | undefined): OpenAsk {
  const names: string[] = []
  const ask: OpenAsk = {
    names,
    at: new Map(),
    localTimeoutMs: runtime?.localTimeoutMs,
    absoluteDeadlineMs: runtime?.absoluteDeadlineMs,
    answers: reader.request(
      () => {
        if (openAsks.get(reader) === ask) openAsks.delete(reader)
        return `${names.join("\n")}\n`
      },
      (answer) => readCatObjects(answer, names),
    ),
  }
  openAsks.set(reader, ask)
  return ask
}

/** Each name's `cat-file --batch` object, or `undefined` where Git answers that it is missing. */
async function catObjects(repo: string, names: readonly string[]): Promise<(CatObject | undefined)[]> {
  if (names.length === 0) return []
  for (const name of names) {
    if (/[\n\0]/.test(name)) throw new TypeError(`a Git object name holds no newline or NUL: ${JSON.stringify(name)}`)
  }
  const reader = keptGit(repo, "read")
  if (!names.every((name) => SHAREABLE_NAME.test(name))) {
    return reader.request(`${names.join("\n")}\n`, (answer) => readCatObjects(answer, names))
  }
  const runtime = shellRuntime.getStore()
  const open = openAsks.get(reader)
  const ask =
    open !== undefined &&
    open.localTimeoutMs === runtime?.localTimeoutMs &&
    open.absoluteDeadlineMs === runtime?.absoluteDeadlineMs &&
    open.names.length + names.length <= KEPT_NAMES_PER_REQUEST
      ? open
      : openAsk(reader, runtime)
  const positions = names.map((name) => {
    let at = ask.at.get(name)
    if (at === undefined) {
      at = ask.names.length
      ask.names.push(name)
      ask.at.set(name, at)
    }
    return at
  })
  const objects = await ask.answers
  return positions.map((at) => objects[at])
}

/** The answers to `names`, in order, from one `cat-file --batch` request. */
async function readCatObjects(answer: KeptAnswer, names: readonly string[]): Promise<(CatObject | undefined)[]> {
  const objects: (CatObject | undefined)[] = []
  for (const name of names) {
    const header = (await answer.line()).toString("utf8")
    // A name Git resolves through a tree to a gitlink is answered by the gitlink's id: `submodule` from a current Git,
    // `missing` from one that looks the commit up and does not hold it. Either way no object is read there.
    if (header === `${name} missing` || /^(?:[0-9a-f]{40}|[0-9a-f]{64}) (?:missing|submodule)$/.test(header)) {
      objects.push(undefined)
      continue
    }
    const match = /^([0-9a-f]{40}|[0-9a-f]{64}) ([a-z]+) ([0-9]+)$/.exec(header)
    if (match === null) {
      throw new Error(`git cat-file --batch answered ${JSON.stringify(header)} for ${JSON.stringify(name)}`)
    }
    const size = Number(match[3])
    const body = await answer.bytes(size + 1)
    if (body[size] !== 0x0a) throw new Error(`git cat-file --batch returned a malformed object for ${name}`)
    objects.push({ oid: match[1] as Oid, type: match[2] as string, body: body.subarray(0, size) })
  }
  return objects
}

/** Each tree object's entries by raw name, parsed once however many lookups share the object (42107). */
const treeIndexes = new WeakMap<CatObject, Map<string, RawTreeEntry>>()

/** The entry named `name` (raw bytes) in the tree object `tree`, or `undefined`. */
function treeEntry(tree: CatObject, name: Buffer): RawTreeEntry | undefined {
  let index = treeIndexes.get(tree)
  if (index === undefined) {
    // latin1 maps each byte to one character, so equal keys are equal bytes.
    index = new Map(parseTree(tree.oid, tree.body).map((entry) => [entry.name.toString("latin1"), entry]))
    treeIndexes.set(tree, index)
  }
  return index.get(name.toString("latin1"))
}

/** `name` read as an object of `type`, refused by name when it is missing or another type. */
async function catObject(repo: string, name: string, type: "commit" | "tree" | "blob"): Promise<CatObject> {
  const [object] = await catObjects(repo, [name])
  if (object === undefined) throw new Error(`git cat-file --batch: object ${name} is missing from the repository`)
  if (object.type !== type) {
    throw new Error(`git cat-file --batch returned an unexpected object for ${name}: ${object.oid} ${object.type}`)
  }
  return object
}

/** One entry of a raw tree object, mode as `ls-tree` prints it (six digits) and name as raw bytes. */
type RawTreeEntry = {
  readonly mode: string
  readonly type: "tree" | "blob" | "commit"
  readonly oid: Oid
  readonly name: Buffer
}

/**
 * A tree object's entries, in the tree's own order, each read as Git reads it (tree-walk.c `decode_tree_entry`): the
 * octal mode canonicalized as `canon_mode` does, so a mode an older writer left (100664, 40000) reads as `ls-tree`
 * prints it. Object ids are as wide as the tree's own.
 */
function parseTree(oid: Oid, body: Buffer): RawTreeEntry[] {
  const width = oid.length / 2
  const entries: RawTreeEntry[] = []
  for (let at = 0; at < body.length;) {
    const space = body.indexOf(0x20, at)
    const nul = space < 0 ? -1 : body.indexOf(0, space + 1)
    if (space < 0 || nul < 0 || nul + 1 + width > body.length) {
      throw new Error(`git tree ${oid} is malformed at byte ${at}`)
    }
    if (nul === space + 1) throw new Error(`git tree ${oid} holds an empty file name at byte ${at}`)
    const mode = canonicalMode(oid, body.toString("latin1", at, space))
    const type = mode === "040000" ? "tree" : mode === "160000" ? "commit" : "blob"
    entries.push({
      mode,
      type,
      oid: body.toString("hex", nul + 1, nul + 1 + width),
      name: body.subarray(space + 1, nul),
    })
    at = nul + 1 + width
  }
  return entries
}

/**
 * Git's `parse_mode` then `canon_mode`: octal digits into a 16-bit mode, then a regular file is 100755 when its
 * owner may execute it and 100644 otherwise, a symlink 120000, a directory 040000, and anything else a gitlink.
 */
function canonicalMode(oid: Oid, raw: string): string {
  if (!/^[0-7]+$/.test(raw)) throw new Error(`git tree ${oid} holds a malformed mode ${JSON.stringify(raw)}`)
  let mode = 0
  for (const digit of raw) mode = ((mode << 3) + Number(digit)) & 0xffff
  const format = mode & 0o170000
  const canonical =
    format === 0o100000
      ? mode & 0o100
        ? 0o100755
        : 0o100644
      : format === 0o120000
        ? 0o120000
        : format === 0o040000
          ? 0o040000
          : 0o160000
  return canonical.toString(8).padStart(6, "0")
}

/** A commit's root tree and committer time, from its own bytes. */
function commitTreeAndTime(oid: Oid, body: Buffer): { tree: Oid; time: number } {
  const text = body.toString("utf8")
  const tree = /^tree ([0-9a-f]+)\n/.exec(text)?.[1]
  const headers = text.slice(0, Math.max(0, text.indexOf("\n\n")))
  const time = /^committer .* (-?\d+) [+-]\d{4}$/m.exec(headers)?.[1]
  if (tree === undefined || time === undefined) throw new Error(`invalid Git commit ${oid}: no tree or committer time`)
  return { tree: validateOid(tree, `invalid tree id in commit ${oid}`), time: Number(time) }
}

/**
 * One ref transaction on the kept `update-ref --stdin`, answered as a `run()` of it would be: code 0, or Git's exit
 * code and stderr when it refused (Git then ends the process; the next transaction starts a fresh one).
 */
async function refTransaction(repo: string, commands: readonly string[]): Promise<GitResult> {
  // One command per line: a ref name holding a line break would be read as a second command.
  for (const command of commands) {
    if (/[\n\0]/.test(command)) throw new TypeError(`a ref update holds no newline or NUL: ${JSON.stringify(command)}`)
  }
  const input = `start\n${commands.join("\n")}\nprepare\ncommit\n`
  try {
    return await keptGit(repo, "refs").request(input, async (answer) => {
      for (const step of ["start", "prepare", "commit"]) {
        const line = (await answer.line()).toString("utf8")
        if (line !== `${step}: ok`) {
          throw new Error(`git update-ref --stdin answered ${JSON.stringify(line)} to ${step}`)
        }
      }
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 }
    })
  } catch (error) {
    if (error instanceof GitProcessEnded && error.code !== null && error.code !== 0) {
      return { stdout: Buffer.alloc(0), stderr: Buffer.from(error.stderr, "utf8"), code: error.code }
    }
    throw error
  }
}

function snapshotEnvironment(source: Readonly<NodeJS.ProcessEnv> | undefined): NodeJS.ProcessEnv | undefined {
  return source === undefined ? undefined : definedEnvironment(source)
}

/** A copy of `source`'s defined entries. */
function definedEnvironment(source: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter((entry): entry is [string, string] => entry[1] !== undefined))
}

function normalizeTimeoutMs(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive number of milliseconds`)
  }
  return value
}

/** `git <subcommand>` and what it acts on, without global options such as `--git-dir` or `-c`. */
function describeGitCommand(command: string, args: readonly string[]): string {
  const rest = [...args]
  while (rest.length > 0) {
    const option = rest[0]
    if (option === undefined) throw new Error("git command argument unexpectedly missing")
    if (option === "--git-dir" || option === "-C" || option === "-c") {
      rest.splice(0, 2)
    } else if (option.startsWith("--git-dir=")) {
      rest.splice(0, 1)
    } else {
      break
    }
  }
  const [subcommand, ...operands] = rest
  const target = operands.filter((operand) => !operand.startsWith("-")).join(" ")
  return [command, subcommand, target].filter((part) => part !== undefined && part !== "").join(" ")
}

type OwnedChild = { child: ChildProcessWithoutNullStreams; group: boolean; release: () => void }

/**
 * The one place a shell-backend process is created. `standaloneGroup` is the call site's own standalone policy
 * (a bounded `run()` on POSIX; the history stream always): the child then leads a group Gitomic holds and signals.
 * An inherited lifetime never leads or holds a group, so the caller's supervisor owns every descendant.
 */
function spawnOwned(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  lifetime: Lifetime,
  standaloneGroup: boolean,
  sigterm: "forward" | "drain",
): OwnedChild {
  const group = lifetime === "standalone" && standaloneGroup
  // A bare-store command (`--git-dir <absolute store>`, see gitArgs) runs inside its store, never in the caller's
  // cwd: Git reads its cwd at startup and exits 128 when that directory was deleted, as it is for a caller closing
  // the environment it ran from (hh 37460). Inside the store Git also finds no work tree to scope the command to.
  // A store that is not a directory keeps the caller's cwd, so Git itself names the missing repository: a missing
  // spawn cwd would surface only as `spawn git ENOENT`.
  const named = args[0] === "--git-dir" && args[1] !== undefined && isAbsolute(args[1]) ? args[1] : undefined
  const store = named !== undefined && fs.statSync(named, { throwIfNoEntry: false })?.isDirectory() ? named : undefined
  const child = childProcess.spawn(command, args, {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: group,
    ...(store === undefined ? {} : { cwd: store }),
  })
  const release = group && child.pid !== undefined ? holdGroup(child.pid, sigterm) : noRelease
  return { child, group, release }
}

function stopProcess(child: ChildProcess, signal: NodeJS.Signals, group: boolean): void {
  const pid = child.pid
  if (pid === undefined) return
  try {
    if (group) process.kill(-pid, signal)
    else child.kill(signal)
  } catch (error) {
    // ESRCH: the group has already exited, which is the outcome this call wants.
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
  }
}

/**
 * Process groups this process leads right now. A group does not receive the
 * terminal's SIGINT or the SIGTERM sent to this process, so while any is held
 * signals are forwarded unless that backend defers the first SIGTERM until
 * its bounded commands settle. When this process has no other handler, the
 * signal is raised again after forwarding or draining so the default exit
 * still happens. Deadlines and subsequent termination signals remain active.
 */
const heldGroups = new Map<number, "forward" | "drain">()
const forwardedSignals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
let deferredTermination = false

function removeSignalForwarders(): void {
  for (const signal of forwardedSignals) process.removeListener(signal, forwardSignal)
}

function forwardSignal(signal: NodeJS.Signals): void {
  const firstTermination = signal === "SIGTERM" && !deferredTermination
  const exitsByDefault =
    process.listenerCount(signal) === 1 && !(firstTermination && [...heldGroups.values()].includes("drain"))
  let deferred = false
  for (const [pid, policy] of heldGroups) {
    if (firstTermination && policy === "drain") {
      deferred = true
      continue
    }
    try {
      process.kill(-pid, signal)
      // A default host exit loses its escalation timers. Finish stopping its
      // owned groups before exiting, as a timed-out command does for helpers.
      if (exitsByDefault) process.kill(-pid, "SIGKILL")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
    }
    heldGroups.delete(pid)
  }
  if (deferred) {
    deferredTermination = true
    return
  }
  removeSignalForwarders()
  heldGroups.clear()
  deferredTermination = false
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal)
}

function holdGroup(pid: number, policy: "forward" | "drain"): () => void {
  if (heldGroups.size === 0) {
    for (const signal of forwardedSignals) process.on(signal, forwardSignal)
  }
  heldGroups.set(pid, policy)
  return () => {
    heldGroups.delete(pid)
    if (heldGroups.size === 0) {
      removeSignalForwarders()
      const terminate = deferredTermination
      deferredTermination = false
      if (terminate && process.listenerCount("SIGTERM") === 0) process.kill(process.pid, "SIGTERM")
    }
  }
}

function gitArgs(repo: string, args: readonly string[]): string[] {
  return ["--git-dir", resolve(repo), ...args]
}

function durableGitArgs(repo: string, args: readonly string[]): string[] {
  return gitArgs(repo, [...DURABLE_GIT_CONFIG, ...args])
}

export function createGitDirResolver(baseEnv?: NodeJS.ProcessEnv): (repo: string) => Promise<string> {
  const cache = new Map<string, Promise<string>>()
  let supportedVersion: Promise<void> | undefined
  return (repo) => {
    const locator = resolve(repo)
    let gitdir = cache.get(locator)
    if (gitdir === undefined) {
      supportedVersion ??= requireSupportedGit(baseEnv)
      gitdir = supportedVersion
        .then(async () =>
          run(selectedGit(), ["-C", locator, "rev-parse", "--path-format=absolute", "--git-common-dir"], { baseEnv }),
        )
        .then((result) => {
          if (result.code !== 0) {
            const detail = result.stderr.toString("utf8").trim()
            throw new Error(`cannot resolve git repository at ${JSON.stringify(repo)}${detail ? `: ${detail}` : ""}`)
          }
          return text(result.stdout)
        })
      cache.set(locator, gitdir)
    }
    return gitdir
  }
}

/** Each Git that passed the version check, with the PATH that finds it: one check serves every backend of a process. */
const supportedGits = new Set<string>()

async function requireSupportedGit(baseEnv: NodeJS.ProcessEnv = process.env): Promise<void> {
  const executable = selectedGit()
  const path = Object.entries(baseEnv).find(([name]) => name.toUpperCase() === "PATH")?.[1]
  const selected = JSON.stringify([executable, path])
  if (supportedGits.has(selected)) return
  let result: GitResult
  try {
    result = await run(executable, ["--version"], { baseEnv })
  } catch (error) {
    if (error instanceof AbsoluteDeadlineExpired) throw error
    throw new Error(`Git executable ${JSON.stringify(executable)} cannot run: ${String(error)}`, { cause: error })
  }
  const output = result.stdout.toString("utf8").trim()
  const match = /^git version (\d+)\.(\d+)(?:[.\s]|$)/.exec(output)
  const major = Number(match?.[1])
  const minor = Number(match?.[2])
  if (result.code !== 0 || match === null || major < 2 || (major === 2 && minor < 36)) {
    const found = output || result.stderr.toString("utf8").trim() || "unknown version"
    throw new Error(
      `Git 2.36 or newer is required for durable object and ref writes; ${JSON.stringify(executable)} reported ${JSON.stringify(found)}. Upgrade Git, then open the store again.`,
    )
  }
  supportedGits.add(selected)
}

async function git(repo: string, args: readonly string[], options: GitOptions = {}): Promise<Buffer> {
  const result = await run(selectedGit(), gitArgs(repo, args), options)
  if (result.code !== 0) {
    const detail = result.stderr.toString("utf8").trim()
    throw new Error(`git ${args[0] ?? "command"} failed (${result.code})${detail ? `: ${detail}` : ""}`)
  }
  return result.stdout
}

async function gitWrite(repo: string, args: readonly string[], options: GitOptions = {}): Promise<Buffer> {
  const result = await run(selectedGit(), durableGitArgs(repo, args), options)
  if (result.code !== 0) {
    const detail = result.stderr.toString("utf8").trim()
    throw new Error(`git ${args[0] ?? "command"} failed (${result.code})${detail ? `: ${detail}` : ""}`)
  }
  return result.stdout
}

function text(buffer: Buffer): string {
  return buffer.toString("utf8").trim()
}

/** How many of the store's branch, tag and remote refs a refused lookup names; the list is evidence, not the ref space. */
const REFUSAL_REF_LIMIT = 6

/** The object `ref` names, read on the kept `cat-file` (42107) with Git's own ref resolution. */
async function head(repo: string, ref: string, baseEnv?: NodeJS.ProcessEnv): Promise<Oid> {
  if (/[\n\0]/.test(ref)) throw await refDoesNotResolve(repo, ref, "a ref name holds no newline or NUL", baseEnv)
  const [object] = await catObjects(repo, [ref])
  if (object !== undefined) return object.oid
  throw await refDoesNotResolve(repo, ref, `git cat-file --batch answered ${JSON.stringify(ref)} missing`, baseEnv)
}

/**
 * 38554: a ref this store cannot resolve answered only `git rev-parse failed (128): fatal: Needed a single revision`,
 * which names neither the repository, nor one ref it does hold, nor the form that works, so two seats spent their first
 * minute guessing that `HEAD` or `origin/main` should be addressable. This keeps Git's own line as the cause and adds
 * the three facts a caller needs: a bare name is read as refs/heads/<name>, a full ref name always works, and these
 * are refs this store holds.
 */
async function refDoesNotResolve(
  repo: string,
  ref: string,
  detail: string,
  baseEnv?: NodeJS.ProcessEnv,
): Promise<Error> {
  let held: string[] = []
  let listingFailed: string | undefined
  try {
    held = text(
      await git(
        repo,
        [
          "for-each-ref",
          `--count=${String(REFUSAL_REF_LIMIT)}`,
          "--format=%(refname)",
          "refs/heads",
          "refs/tags",
          "refs/remotes",
        ],
        { baseEnv },
      ),
    )
      .split("\n")
      .filter((line) => line !== "")
  } catch (listingError) {
    // The listing is the helpful half of this message; when it fails, the refusal says so and still says what to try.
    listingFailed = listingError instanceof Error ? listingError.message : String(listingError)
  }
  const store =
    listingFailed !== undefined
      ? `this store's refs could not be listed (${listingFailed})`
      : held.length === 0
        ? "this store answered with no branch, tag or remote ref when asked"
        : `this store holds ${held.join(", ")}${held.length >= REFUSAL_REF_LIMIT ? ", …" : ""}`
  return new Error(
    `ref ${JSON.stringify(ref)} does not resolve in ${repo}; ${store}. gitomic addresses a repository and a ref as ` +
      `<repo>#<ref>, and that ref is a branch, tag or remote ref: a bare name is read as refs/heads/<name>, so ` +
      `"main" works where refs/heads/main exists, and a full name (refs/heads/main, refs/remotes/origin/main, ` +
      `refs/tags/v1) always works. HEAD and a bare commit sha are revisions, not refs, and are refused here. ` +
      `Cause: ${detail}`,
  )
}

/**
 * The entries of `commit`'s tree whose path starts with `prefix`, read on the kept `cat-file` (42107): only the
 * directory holding the prefix and the subtrees that can hold a match are read, one request per depth, so a scoped
 * read lists only its own part of the tree and only a prefix-less read lists all of it. The order is `ls-tree -r`'s:
 * each tree's own order, a subtree's entries in its place.
 *
 * Every entry is returned with the mode Git recorded, including a symlink or gitlink; whether that mode is
 * acceptable is a policy applied where an entry is EXPOSED (`assertRegularBlob`, the one predicate), never here.
 */
async function readTree(repo: string, commit: Oid, prefix?: string): Promise<TreeListing> {
  const normalizedPrefix = prefix === undefined ? "" : normalizePrefix(prefix)
  // The deepest directory every match sits under: a prefix is a string prefix, so "a/b" also matches "a/bc".
  const cut = normalizedPrefix.lastIndexOf("/")
  const top = cut < 0 ? "" : normalizedPrefix.slice(0, cut)
  const start = await readDirectory(repo, commit, top)
  const entries = new Map<string, TreeEntry>()
  if (start !== undefined) {
    const holds = (directory: string) =>
      `${directory}/`.startsWith(normalizedPrefix) || normalizedPrefix.startsWith(`${directory}/`)
    const trees = new Map<Oid, RawTreeEntry[]>([[start.oid, parseTree(start.oid, start.body)]])
    const named = (directory: string, entry: RawTreeEntry) =>
      `${directory === "" ? "" : `${directory}/`}${decodeUtf8(entry.name, "Git tree paths")}`
    let level: { directory: string; oid: Oid }[] = [{ directory: top, oid: start.oid }]
    while (level.length > 0) {
      const next: { directory: string; oid: Oid }[] = []
      for (const { directory, oid } of level) {
        for (const entry of trees.get(oid) as RawTreeEntry[]) {
          const path = entry.type === "tree" ? named(directory, entry) : undefined
          if (path !== undefined && holds(path)) next.push({ directory: path, oid: entry.oid })
        }
      }
      const unread = [...new Set(next.map(({ oid }) => oid).filter((oid) => !trees.has(oid)))]
      for (const [position, object] of (await catObjects(repo, unread)).entries()) {
        const oid = unread[position] as Oid
        if (object === undefined || object.type !== "tree") throw new Error(`git tree ${oid} is missing from ${commit}`)
        trees.set(oid, parseTree(oid, object.body))
      }
      level = next
    }
    const walk = (directory: string, oid: Oid): void => {
      for (const entry of trees.get(oid) as RawTreeEntry[]) {
        const path = named(directory, entry)
        if (entry.type === "tree") {
          if (holds(path)) walk(path, entry.oid)
        } else if (path.startsWith(normalizedPrefix)) {
          entries.set(path, { oid: entry.oid, mode: assertTreeEntryMode(entry.mode, path, commit) })
        }
      }
    }
    walk(top, start.oid)
  }
  assertGitPrefixMatched(entries.size, repo, commit, normalizedPrefix)
  return entries
}

/**
 * One path of `commit`'s tree, read on the kept `cat-file` (42107) as its directory's tree object: Git resolves the
 * directory by its literal bytes, and the name is matched byte for byte, so this reads one directory instead of
 * listing the whole tree. A path the tree does not hold answers `undefined` — a missing path is a legitimate answer
 * here, not `GitPrefixNotFoundError` — and a commit the store does not hold is refused by name.
 *
 * A directory is not a member of the listing vocabulary because `readTree` recurses trees away, so it answers
 * `undefined` too; a non-tree entry's mode is narrowed and refused by name through the same `assertTreeEntryMode`
 * boundary readTree uses.
 */
async function readTreeExact(repo: string, commit: Oid, path: string): Promise<TreeEntry | undefined> {
  const normalized = normalizePath(path)
  const cut = normalized.lastIndexOf("/")
  const name = Buffer.from(normalized.slice(cut + 1), "utf8")
  const directory = await readDirectory(repo, commit, cut < 0 ? "" : normalized.slice(0, cut))
  if (directory === undefined) return undefined
  const entry = treeEntry(directory, name)
  // A tree entry is not a listing member (`readTree` recurses trees away), so a directory answers "no blob here".
  if (entry === undefined || entry.type === "tree") return undefined
  return { oid: entry.oid, mode: assertTreeEntryMode(entry.mode, normalized, commit) }
}

/**
 * The tree object at `directory` ("" for the root) of `commit`, read on the kept `cat-file`, or `undefined` when the
 * commit's tree holds no directory there. Git resolves `<commit>:<directory>` by its literal bytes, so a directory is
 * one request, read beside the commit so that a missing commit is refused by name, never answered as a missing path.
 * `cat-file --batch` takes one name per line, and Git strips a carriage return that ends one (`foo\r` answers with
 * `foo`'s tree, Git 2.56), so the directory is named only up to its first component that holds a newline or ends in
 * a carriage return; from there it is walked down by entry oid, one request a level.
 */
async function readDirectory(repo: string, commit: Oid, directory: string): Promise<CatObject | undefined> {
  const components = directory === "" ? [] : directory.split("/")
  const unnamed = components.findIndex((component) => component.includes("\n") || component.endsWith("\r"))
  const named = unnamed < 0 ? components.length : unnamed
  const [held, start] = await catObjects(repo, [commit, `${commit}:${components.slice(0, named).join("/")}`])
  if (held === undefined) throw new Error(`git cat-file --batch: commit ${commit} is missing from the repository`)
  let tree = start
  for (const component of components.slice(named)) {
    if (tree === undefined || tree.type !== "tree") return undefined
    const name = Buffer.from(component, "utf8")
    const entry = treeEntry(tree, name)
    if (entry === undefined || entry.type !== "tree") return undefined
    const [object] = await catObjects(repo, [entry.oid])
    if (object === undefined || object.type !== "tree") {
      throw new Error(`git tree ${entry.oid} is missing from ${commit}`)
    }
    tree = object
  }
  return tree !== undefined && tree.type === "tree" ? tree : undefined
}

/**
 * The NUL-separated fields of one `-z` tree read, every path byte decoded through the one UTF-8 check: `ls-tree` and
 * `diff-tree` print the same path bytes, so they are read the same way.
 */
function treeFields(output: Buffer): string[] {
  return decodeUtf8(output, "Git tree paths").split("\0")
}

const DIFF_TREE_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/**
 * One `diff-tree -r -z --no-renames --no-abbrev --no-ext-diff` per pair. Git compares the two trees subtree oid by
 * subtree oid, so an unchanged directory is never read and the output is the change, not the tree (#29809).
 *
 * Each record is `:<mode> <mode> <oid> <oid> <status>`, a NUL, then the path and a NUL; mode 000000 with the zero
 * oid is the side where the path is absent. `--no-renames` leaves A, D, M and T as the only statuses, so any other
 * status, or a record whose sides do not parse or disagree with its status, is refused naming the record rather than
 * read as a change. Each side's mode is narrowed through the `assertTreeEntryMode` boundary readTree uses, naming
 * that side's commit. A commit the repository does not hold fails in Git, whose error names it.
 */
async function readTreeDiff(
  repo: string,
  from: Oid,
  to: Oid,
  baseEnv?: NodeJS.ProcessEnv,
): Promise<readonly TreeChange[]> {
  validateOid(from)
  validateOid(to)
  const output = await git(repo, ["diff-tree", "-r", "-z", "--no-renames", "--no-abbrev", "--no-ext-diff", from, to], {
    baseEnv,
  })
  const fields = treeFields(output)
  const refuse = (record: string, reason: string): Error =>
    new Error(`git diff-tree returned ${reason} for ${from}..${to}: ${JSON.stringify(record)}`)
  // Every field ends with a NUL, so a complete output splits into an empty field after its last path.
  const last = fields.pop()
  if (last !== "") throw refuse(last ?? "", "an unterminated record")
  const changes: TreeChange[] = []
  for (let index = 0; index < fields.length; index += 2) {
    const record = fields[index] ?? ""
    const path = fields[index + 1]
    if (path === undefined || path === "") throw refuse(record, "a record with no path")
    const shown = `${record}\0${path}`
    const metadata = record.startsWith(":") ? record.slice(1).split(" ") : []
    if (metadata.length !== 5) throw refuse(shown, "a malformed record")
    const [fromMode = "", toMode = "", fromOid = "", toOid = "", status = ""] = metadata
    const side = (mode: string, oid: string, commit: Oid): TreeEntry | undefined => {
      if (!DIFF_TREE_OID.test(oid)) throw refuse(shown, "a malformed object id")
      if (mode === "000000") {
        if (!isZeroOid(oid)) throw refuse(shown, "an absent side with an object id")
        return undefined
      }
      if (isZeroOid(oid)) throw refuse(shown, "a present side with the zero object id")
      return { oid, mode: assertTreeEntryMode(mode, path, commit) }
    }
    const before = side(fromMode, fromOid, from)
    const after = side(toMode, toOid, to)
    const agrees =
      status === "A"
        ? before === undefined && after !== undefined
        : status === "D"
          ? before !== undefined && after === undefined
          : (status === "M" || status === "T") && before !== undefined && after !== undefined
    if (!agrees) {
      throw refuse(shown, `status ${JSON.stringify(status)} against its sides (A adds, D deletes, M and T change both)`)
    }
    changes.push({ path, from: before, to: after })
  }
  return sortTreeChanges(changes)
}

/** One request to the kept `cat-file --batch` for the distinct oids; a missing object or a non-blob fails naming the oid. */
async function readBlobs(repo: string, oids: readonly Oid[]): Promise<ReadonlyMap<Oid, BlobValue>> {
  const distinct = [...new Set(oids)]
  if (distinct.length === 0) return new Map()
  for (const oid of distinct) validateOid(oid, "readBlobs needs valid Git object ids")
  const objects = await catObjects(repo, distinct)
  return new Map(
    distinct.map((oid, position) => {
      const object = objects[position]
      if (object === undefined) throw new Error(`git cat-file --batch: object ${oid} is missing from the repository`)
      if (object.oid !== oid || object.type !== "blob") {
        throw new Error(`git cat-file --batch returned an unexpected object for ${oid}: ${object.oid} ${object.type}`)
      }
      return [oid, decodeBlob(object.body)]
    }),
  )
}

/**
 * The receipts carried by the commits a push offered, one entry per offered ref (hh 33319). Read from the candidates'
 * own `Gitomic-Instance`/`Gitomic-Seq` trailers in ONE batched `cat-file`, at the rejection site, so the record names
 * the attempt that was refused rather than one a retry would build. A read that fails never throws: the reason is
 * recorded on that candidate, because a metadata problem must not replace the rejection answer.
 */
async function offeredWithReceipts(
  repo: string,
  offered: readonly { readonly ref: string; readonly oid: Oid | null }[],
  baseEnv?: NodeJS.ProcessEnv,
): Promise<LeaseRejectionUpdate[]> {
  const candidates = offered.flatMap(({ oid }) => (oid === null ? [] : [oid]))
  const read = await readCommitMetas(repo, candidates, baseEnv)
  return offered.map(({ ref, oid }) => {
    if (oid === null) return { ref, oid: null }
    const found = read.get(oid)
    if (typeof found === "string") return { ref, oid, unreceipted: found }
    if (found === undefined) return { ref, oid, unreceipted: "unreadable: batch read returned no commit" }
    if (found.instance === null || found.seq === null) return { ref, oid, unreceipted: "no-trailers" }
    return { ref, oid, receipt: { instance: found.instance, seq: found.seq } }
  })
}

/**
 * One `cat-file --batch` for the distinct oids. Each commit is parsed on its own, so one malformed object names itself
 * instead of costing every other candidate its receipt.
 */
async function readCommitMetas(
  repo: string,
  oids: readonly Oid[],
  baseEnv?: NodeJS.ProcessEnv,
): Promise<ReadonlyMap<Oid, CommitMeta | string>> {
  const distinct = [...new Set(oids)]
  const parsed = new Map<Oid, CommitMeta | string>()
  if (distinct.length === 0) return parsed
  for (const oid of distinct) validateOid(oid, "receipts need valid Git object ids")
  let bodies: ReadonlyMap<Oid, Buffer>
  try {
    const output = await git(repo, ["cat-file", "--batch"], { baseEnv, input: `${distinct.join("\n")}\n` })
    bodies = parseBatch(distinct, output, "commit")
  } catch (error) {
    const reason = `unreadable: ${(error as Error).message}`
    for (const oid of distinct) parsed.set(oid, reason)
    return parsed
  }
  for (const oid of distinct) {
    const body = bodies.get(oid)
    if (body === undefined) {
      parsed.set(oid, "unreadable: batch read returned no commit")
      continue
    }
    try {
      parsed.set(oid, parseCommit(oid, body))
    } catch (error) {
      parsed.set(oid, `unreadable: ${(error as Error).message}`)
    }
  }
  return parsed
}

function parseBatch(oids: readonly Oid[], output: Buffer, type: "commit" | "blob"): ReadonlyMap<Oid, Buffer> {
  const blobs = new Map<Oid, Buffer>()
  let offset = 0
  for (const oid of oids) {
    const newline = output.indexOf(0x0a, offset)
    if (newline < 0) throw new Error(`git cat-file --batch returned a truncated header for ${oid}`)
    const header = output.toString("utf8", offset, newline)
    if (header === `${oid} missing`) {
      throw new Error(`git cat-file --batch: object ${oid} is missing from the repository`)
    }
    const match = /^([0-9a-f]+) (blob|commit) ([0-9]+)$/.exec(header)
    if (match === null || match[1] !== oid || match[2] !== type) {
      throw new Error(`git cat-file --batch returned an unexpected object for ${oid}: ${header}`)
    }
    const size = Number(match[3])
    const start = newline + 1
    const end = start + size
    if (!Number.isSafeInteger(size) || size < 0 || end >= output.length || output[end] !== 0x0a) {
      throw new Error(`git cat-file --batch returned a malformed ${type} for ${oid}`)
    }
    blobs.set(oid, output.subarray(start, end))
    offset = end + 1
  }
  if (offset !== output.length) throw new Error(`git cat-file --batch returned trailing data after ${oids.at(-1)}`)
  return blobs
}

/** Required cumulative raw payload budget and per-command deadline for exact commit reads. */
export type ReadRawCommitsOptions = Readonly<{
  maxBytes: number
  timeoutMs: number
  run?: (args: readonly string[], options?: RunGitOptions) => Promise<GitResult>
}>

/** OIDs per metadata preflight: its answers stay under the 8 MiB native bound even for SHA-256 ids and 20-digit sizes. */
const RAW_COMMIT_CHECK_OIDS = 65_536

/** Read distinct commits as exact bytes, with at most 65,536 OIDs per preflight and 8 MiB per native batch. */
export async function readRawCommits(
  repo: string,
  oids: readonly Oid[],
  options: ReadRawCommitsOptions,
): Promise<ReadonlyMap<Oid, Buffer>> {
  const maxBytes = normalizeHistoryEdgeByteCap(options.maxBytes)
  const timeoutMs = normalizeTimeoutMs(options.timeoutMs, "timeoutMs")
  const distinct = [...new Set(oids)]
  for (const oid of distinct) validateOid(oid, "readRawCommits needs valid Git object ids")
  const invoke = options.run ?? runGit
  const at = ["-C", resolve(repo)]
  const nativeMaxBytes = 8 * 1024 * 1024
  const result = new Map<Oid, Buffer>()
  let totalBytes = 0
  for (let offset = 0; offset < distinct.length; offset += RAW_COMMIT_CHECK_OIDS) {
    const candidates = distinct.slice(offset, offset + RAW_COMMIT_CHECK_OIDS)
    const args = [...at, "cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"]
    const checked = await invoke(args, { input: candidates.join("\n") + "\n", timeoutMs, maxBytes: nativeMaxBytes })
    if (checked.code !== 0) throw commandFailure(repo, args, checked)
    const answers = checked.stdout.toString("utf8").split("\n")
    if (answers.pop() !== "" || answers.length !== candidates.length) {
      throw new Error(`git cat-file metadata cardinality differs for ${candidates[0]} in ${repo}`)
    }
    let chunk: Oid[] = []
    let chunkBytes = 0
    const sizes = new Map<Oid, number>()
    const readChunk = async (): Promise<void> => {
      if (chunk.length === 0) return
      const readArgs = [...at, "cat-file", "--batch"]
      const read = await invoke(readArgs, { input: chunk.join("\n") + "\n", timeoutMs, maxBytes: nativeMaxBytes })
      if (read.code !== 0) throw commandFailure(repo, readArgs, read)
      for (const [oid, raw] of parseBatch(chunk, read.stdout, "commit")) {
        if (raw.length !== sizes.get(oid)) throw new Error(`git cat-file commit length differs for ${oid}`)
        result.set(oid, raw)
      }
      chunk = []
      chunkBytes = 0
    }
    for (const [index, oid] of candidates.entries()) {
      const answer = answers[index]
      const match = /^([0-9a-f]+) commit ([0-9]+)$/.exec(answer ?? "")
      const bytes = match === null ? NaN : Number(match[2])
      if (match?.[1] !== oid || !Number.isSafeInteger(bytes) || bytes < 0) {
        throw new Error(`git cat-file metadata missing or invalid commit ${oid} in ${repo}: ${answer}`)
      }
      totalBytes += bytes
      if (totalBytes > maxBytes) {
        throw new Error(`raw commits in ${repo} exceeded maxBytes ${maxBytes} after ${totalBytes} bytes at ${oid}`)
      }
      const framedBytes = bytes + Buffer.byteLength(`${oid} commit ${bytes}\n`) + 1
      if (framedBytes > nativeMaxBytes) {
        throw new Error(`git cat-file commit ${oid} exceeded maxBytes ${nativeMaxBytes} after ${framedBytes} bytes`)
      }
      if (chunkBytes + framedBytes > nativeMaxBytes) await readChunk()
      chunk.push(oid)
      sizes.set(oid, bytes)
      chunkBytes += framedBytes
    }
    await readChunk()
  }
  return result
}

type CommitTree = { root: Oid; parentTime: number }

function sameTreeInputs(left: CommitInput, right: CommitInput): boolean {
  if (left.parent !== right.parent || left.changes.size !== right.changes.size) return false
  if ((left.modeSources?.size ?? 0) !== (right.modeSources?.size ?? 0)) return false
  for (const [path, source] of left.modeSources ?? []) {
    if (source !== right.modeSources?.get(path)) return false
  }
  for (const [path, value] of left.changes) {
    if (!right.changes.has(path)) return false
    const other = right.changes.get(path)
    if (value === other) continue
    if (!(value instanceof Uint8Array && other instanceof Uint8Array && Buffer.compare(value, other) === 0)) {
      return false
    }
  }
  return true
}

async function writeCommit(
  repo: string,
  input: CommitInput,
  baseEnv?: NodeJS.ProcessEnv,
  signing?: { timeoutMs: number },
  reuse?: CommitTree,
): Promise<{ oid: Oid; trees: readonly Oid[]; blobs: readonly Oid[]; tree?: CommitTree }> {
  rejectLegacyProvenance(input)
  for (const path of input.changes.keys()) assertTreePath(path)
  const parents = commitParents(input)
  const idents = commitIdents(input)
  const message = formatCommitMessage(input.writer, input.instance, input.message, input.seq, input.trailers)
  // Blob and commit bytes reach the kept `hash-object` processes as files: one scratch directory per write.
  const scratch = await mkdtemp(join(tmpdir(), "gitomic-write-"))
  try {
    const writeObject = (root: Oid, parentTime: number) =>
      commitTree(repo, root, parents, parentTime, input.time, message, idents, scratch, baseEnv, signing)
    // The candidate's successful write already synced its new tree files.
    // The new commit still passes through the normal object directory follow-up.
    if (reuse !== undefined) return { oid: await writeObject(reuse.root, reuse.parentTime), trees: [], blobs: [] }

    const parent = commitTreeAndTime(input.parent, (await catObject(repo, input.parent, "commit")).body)
    // An unchanged tree needs no index: reuse the first parent's tree. This is
    // the event path (read the parent, write the commit), and it
    // lands the same object the index path would have built.
    if (input.changes.size === 0) {
      return { oid: await writeObject(parent.tree, parent.time), trees: [], blobs: [] }
    }
    const changes = [...input.changes]
    const blobFiles: string[] = []
    for (const [position, [, content]] of changes.entries()) {
      if (content === undefined) continue
      const blobFile = join(scratch, `blob-${position}`)
      await writeFile(blobFile, typeof content === "string" ? Buffer.from(content, "utf8") : content)
      blobFiles.push(blobFile)
    }
    const blobs =
      blobFiles.length === 0
        ? []
        : await keptGit(repo, "blobs").request(`${blobFiles.join("\n")}\n`, async (answer) => {
            const ids: Oid[] = []
            for (let position = 0; position < blobFiles.length; position++) {
              ids.push(validateOid((await answer.line()).toString("utf8"), `invalid blob id at position ${position}`))
            }
            return ids
          })
    const built = await buildTree(repo, parent.tree, input, changes, blobs)
    const tree = { root: built.root, parentTime: parent.time }
    return {
      oid: await writeObject(tree.root, tree.parentTime),
      // `mktree` writes these without syncing them, so the backend syncs exactly these files before a ref adopts them.
      trees: built.written,
      blobs,
      tree,
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

/** One entry of a tree being rebuilt, as `ls-tree` prints it. */
type TreeRecord = { readonly mode: string; readonly type: string; readonly oid: Oid }

/** Git's empty tree id, SHA-1 and SHA-256 (git's own EMPTY_TREE constants), chosen by the repository's id length. */
function emptyTreeOid(like: Oid): Oid {
  return like.length === 64
    ? "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321"
    : "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
}

/**
 * The tree `changes` make of `parentTree`, rebuilding only the directories they touch (27155). Each touched directory
 * is read top-down (its tree object on the kept `cat-file`, one request a level), its entries replaced, and the new trees are
 * written bottom-up (`mktree -z --batch`, one git child per depth). Git writes and orders every object, so the id is the
 * one `read-tree`/`update-index`/`write-tree` gave a real tree, without loading the parent's whole tree into an
 * index. Measured on a 30,484-path tree, whole writeCommit, one path: 108 ms became 37 ms (2026-10-14).
 *
 * Same rules as that index route: a changed path keeps 100755 from its own (or its move source's) parent entry, else
 * 100644; a delete removes an exact entry and never a directory's name; a directory a change empties is dropped.
 * Names are carried as raw bytes (latin1 keys), so a sibling name that is not UTF-8 survives byte for byte. Where the
 * index route silently replaced a file and a directory holding the same name, this refuses with TreePathCollision.
 */
async function buildTree(
  repo: string,
  parentTree: Oid,
  input: CommitInput,
  changes: readonly (readonly [string, BlobValue | undefined])[],
  blobs: readonly Oid[],
): Promise<{ root: Oid; written: readonly Oid[] }> {
  const key = (path: string) => Buffer.from(path, "utf8").toString("latin1")
  const path = (raw: string) => Buffer.from(raw, "latin1").toString("utf8")
  const rebuilt = new Set(changes.flatMap(([changed]) => treeAncestors(key(changed))))
  const read = new Set(rebuilt)
  for (const [changed, content] of changes) {
    const source = input.modeSources?.get(changed)
    if (content !== undefined && source !== undefined) for (const dir of treeAncestors(key(source))) read.add(dir)
  }
  const listings = await listDirectories(repo, parentTree, read)
  // The index route never records an empty subtree (write-tree drops it), so a rebuilt directory drops one too, and a
  // put over an empty subtree replaces it rather than colliding. An untouched directory keeps any it holds.
  const empty = emptyTreeOid(parentTree)
  for (const dir of rebuilt) {
    const listing = listings.get(dir) as Map<string, TreeRecord>
    for (const [name, entry] of listing) if (entry.type === "tree" && entry.oid === empty) listing.delete(name)
  }

  const executables = new Set<string>()
  for (const [changed, content] of changes) {
    if (content === undefined) continue
    const source = key(input.modeSources?.get(changed) ?? changed)
    if (listings.get(treeParent(source))?.get(treeName(source))?.mode === "100755") executables.add(path(source))
  }
  // A put over a directory that nothing below it empties: the file and the directory would share one name.
  const overDirectory: { raw: string; tree: Oid }[] = []
  let blobPosition = 0
  for (const [changed, content] of changes) {
    const raw = key(changed)
    const listing = listings.get(treeParent(raw)) as Map<string, TreeRecord>
    const existing = listing.get(treeName(raw))
    if (content === undefined) {
      if (existing !== undefined && existing.type !== "tree") listing.delete(treeName(raw))
      continue
    }
    if (existing?.type === "tree" && !rebuilt.has(raw)) overDirectory.push({ raw, tree: existing.oid })
    listing.set(treeName(raw), {
      mode: keptMode(input, changed, executables),
      type: "blob",
      oid: blobs[blobPosition++] as Oid,
    })
  }
  for (const { raw, tree } of overDirectory) {
    const [listing] = await listTrees(repo, [tree])
    const first = [...(listing as Map<string, TreeRecord>).keys()].sort()[0] ?? ""
    throw new TreePathCollision(path(raw), path(`${raw}/${first}`))
  }

  // Bottom-up: one request to the kept mktree per depth writes every non-empty rebuilt directory of that depth.
  const levels = byTreeDepth(rebuilt)
  const written: Oid[] = []
  for (let depth = levels.length - 1; depth >= 0; depth--) {
    const atThisDepth = await writeTrees(
      repo,
      (levels[depth] ?? []).filter((dir) => (listings.get(dir) as Map<string, TreeRecord>).size > 0),
      listings,
    )
    written.push(...atThisDepth.values())
    for (const dir of levels[depth] ?? []) {
      const oid = atThisDepth.get(dir)
      if (dir === "") {
        if (oid !== undefined) return { root: oid, written }
        const [empty] = await makeTrees(repo, [""])
        return { root: empty as Oid, written: [...written, empty as Oid] }
      }
      const parent = listings.get(treeParent(dir)) as Map<string, TreeRecord>
      const holder = parent.get(treeName(dir))
      if (oid === undefined) {
        if (holder?.type === "tree") parent.delete(treeName(dir))
        continue
      }
      if (holder !== undefined && holder.type !== "tree") {
        const first = [...(listings.get(dir) as Map<string, TreeRecord>).keys()].sort()[0] ?? ""
        throw new TreePathCollision(path(dir), path(`${dir}/${first}`))
      }
      parent.set(treeName(dir), { mode: "040000", type: "tree", oid })
    }
  }
  throw new Error("tree build ended without writing the root tree")
}

/** The directory holding a raw tree path ("" for a root entry). */
function treeParent(raw: string): string {
  return raw.slice(0, Math.max(0, raw.lastIndexOf("/")))
}

/** The last component of a raw tree path. */
function treeName(raw: string): string {
  return raw.slice(raw.lastIndexOf("/") + 1)
}

/** Every directory above a raw tree path, the root ("") last. */
function treeAncestors(raw: string): string[] {
  const dirs: string[] = []
  for (let dir = treeParent(raw); ; dir = treeParent(dir)) {
    dirs.push(dir)
    if (dir === "") return dirs
  }
}

/** Directories grouped by depth: index 0 holds the root, index n the directories n levels below it. */
function byTreeDepth(dirs: Iterable<string>): string[][] {
  const levels: string[][] = []
  for (const dir of dirs) (levels[dir === "" ? 0 : dir.split("/").length] ??= []).push(dir)
  return levels
}

/**
 * The parent tree's listing of every named directory, top-down: a directory's tree id comes from its parent's
 * listing, and a directory absent from it (or held there by a file) is new and lists empty. One level at a time,
 * each level in one request on the kept `cat-file` (42107).
 */
async function listDirectories(
  repo: string,
  parentTree: Oid,
  dirs: Iterable<string>,
): Promise<Map<string, Map<string, TreeRecord>>> {
  const listings = new Map<string, Map<string, TreeRecord>>()
  for (const level of byTreeDepth(dirs)) {
    if (level === undefined) continue
    const held: { dir: string; oid: Oid }[] = []
    for (const dir of level) {
      const entry = dir === "" ? undefined : listings.get(treeParent(dir))?.get(treeName(dir))
      const oid = dir === "" ? parentTree : entry?.type === "tree" ? entry.oid : undefined
      if (oid === undefined) listings.set(dir, new Map<string, TreeRecord>())
      else held.push({ dir, oid })
    }
    const read = await listTrees(
      repo,
      held.map(({ oid }) => oid),
    )
    for (const [position, { dir }] of held.entries()) listings.set(dir, read[position] as Map<string, TreeRecord>)
  }
  return listings
}

/** One kept `mktree -z --batch` request for the given directories' entries; their new tree ids, by directory. */
async function writeTrees(
  repo: string,
  dirs: readonly string[],
  listings: ReadonlyMap<string, ReadonlyMap<string, TreeRecord>>,
): Promise<Map<string, Oid>> {
  const written = new Map<string, Oid>()
  if (dirs.length === 0) return written
  const ids = await makeTrees(
    repo,
    dirs.map((dir) =>
      [...(listings.get(dir) ?? [])]
        .map(([name, entry]) => `${entry.mode} ${entry.type} ${entry.oid}\t${name}\0`)
        .join(""),
    ),
    (position) => `for ${JSON.stringify(Buffer.from(dirs[position] as string, "latin1").toString("utf8"))}`,
  )
  for (const [position, dir] of dirs.entries()) written.set(dir, ids[position] as Oid)
  return written
}

/**
 * Trees written on the kept `mktree -z --batch`, one per record: a record is a tree's `ls-tree -z` entries as latin1
 * text, each ending in NUL, and "" is the empty tree. Each tree is ended by an empty record, so Git answers it at once.
 */
async function makeTrees(
  repo: string,
  records: readonly string[],
  label: (position: number) => string = (position) => `at position ${position}`,
): Promise<Oid[]> {
  const input = Buffer.from(records.map((record) => `${record}\0`).join(""), "latin1")
  return keptGit(repo, "trees").request(input, async (answer) => {
    const ids: Oid[] = []
    for (let position = 0; position < records.length; position++) {
      ids.push(validateOid((await answer.line()).toString("utf8"), `invalid tree id ${label(position)}`))
    }
    return ids
  })
}

/**
 * Trees' entries keyed by raw name bytes (latin1 keys), in one request on the kept `cat-file` (42107). Modes and
 * types are those `ls-tree` prints, so a rebuilt tree carries its untouched entries as Git reads them.
 */
async function listTrees(repo: string, trees: readonly Oid[]): Promise<Map<string, TreeRecord>[]> {
  const objects = await catObjects(repo, trees)
  return trees.map((tree, position) => {
    const object = objects[position]
    if (object === undefined || object.type !== "tree") {
      throw new Error(
        `git tree ${tree} ${object === undefined ? "is missing from the repository" : `is a ${object.type}`}`,
      )
    }
    return new Map(
      parseTree(tree, object.body).map(({ mode, type, oid, name }) => [name.toString("latin1"), { mode, type, oid }]),
    )
  })
}

/** The objects one write made, by the ids Git answered as it wrote them. */
type WrittenObjects = { readonly commit: Oid; readonly trees: readonly Oid[]; readonly blobs: readonly Oid[] }

/**
 * Sync the loose tree files 39555 found unsynced, then every written object's name, before any ref adopts them.
 *
 * `hash-object -w` (blobs, the commit) and `commit-tree -S` (a signed commit) sync their own files under
 * `core.fsync`; `mktree -z --batch` writes a tree object WITHOUT syncing it, and the directory syncs below make only its
 * name durable. So each tree this write made is fsynced here by name, then every new object's directory, then
 * `objects` itself. The objects are the ones the write itself answered (42107): no history walk looks for them again.
 */
async function syncCommitDirectories(repo: string, written: WrittenObjects): Promise<void> {
  if (process.platform !== "linux") return
  for (const tree of new Set(written.trees)) {
    const directory = join(repo, "objects", tree.slice(0, 2))
    try {
      // A packed or virtual empty-tree object has no loose filename for this write to sync.
      const handle = await fs.promises.open(join(directory, tree.slice(2)), "r")
      try {
        await handle.sync()
      } finally {
        await handle.close()
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
      throw error
    }
  }
  // A blob Git already held packed was not written loose: it has no new name to sync, and is skipped below.
  const directories = new Set<string>()
  for (const object of new Set([written.commit, ...written.trees, ...written.blobs])) {
    validateOid(object)
    const directory = join(repo, "objects", object.slice(0, 2))
    const file = join(directory, object.slice(2))
    try {
      await fs.promises.stat(file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
      throw error
    }
    directories.add(directory)
  }
  await Promise.all([...directories].map((directory) => syncDirectory(fs.promises, directory)))
  if (directories.size > 0) await syncDirectory(fs.promises, join(repo, "objects"))
}

/** The mode a changed path keeps: its parent entry's (or its move source's) 100755, else 100644. */
function keptMode(input: CommitInput, path: string, executables: ReadonlySet<string>): "100644" | "100755" {
  return executables.has(input.modeSources?.get(path) ?? path) ? "100755" : "100644"
}

/**
 * Write one commit as the given author and committer, at the store's time and never earlier than its first parent plus
 * one. An unsigned commit is its exact bytes ({@link commitContent}, the bytes mem and iso write) on the kept
 * `hash-object -t commit` (42107); a signed one needs Git's signer, so it is one `commit-tree -S`.
 */
async function commitTree(
  repo: string,
  tree: Oid,
  parents: readonly Oid[],
  parentTime: number,
  time: number,
  message: string,
  idents: { readonly author: Ident; readonly committer: Ident },
  scratch: string,
  baseEnv?: NodeJS.ProcessEnv,
  signing?: { timeoutMs: number },
): Promise<Oid> {
  const timestamp = commitTimestamp(parentTime, time)
  if (signing === undefined) {
    return hashCommit(repo, commitContent({ tree, parents, timestamp, message, ...idents }), scratch)
  }
  const args = ["commit-tree", tree]
  for (const parent of parents) args.push("-p", parent)
  args.push("-S")
  try {
    return text(
      await gitWrite(repo, args, {
        baseEnv,
        env: identityEnv(timestamp, idents),
        input: message,
        timeoutMs: signing.timeoutMs,
      }),
    )
  } catch (error) {
    throw new Error(
      `Configured Git signer (-S) refused the signed commit (bound ${signing.timeoutMs} ms): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}

/**
 * Explicit identity for one `commit-tree`. It overrides the caller's
 * environment and git config, so gitomic never records an ident it was not
 * handed (hab's GIT_AUTHOR_* included).
 */
function identityEnv(
  timestamp: number,
  { author, committer }: { readonly author: Ident; readonly committer: Ident } = {
    author: GITOMIC_IDENT,
    committer: GITOMIC_IDENT,
  },
): NodeJS.ProcessEnv {
  return {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: committer.name,
    GIT_COMMITTER_EMAIL: committer.email,
    GIT_AUTHOR_DATE: `@${timestamp} +0000`,
    GIT_COMMITTER_DATE: `@${timestamp} +0000`,
  }
}

/**
 * Write the empty root every event chain starts from. Git recognizes the empty
 * tree without storing it, but fsck requires its object once a ref reaches the
 * root. Materialize it first; identical bytes preserve the idempotent root oid.
 */
async function writeGenesis(repo: string): Promise<WrittenObjects> {
  const [emptyTree] = await makeTrees(repo, [""])
  const tree = emptyTree as Oid
  const content = commitContent({ tree, timestamp: INITIAL_TIMESTAMP, message: GENESIS_MESSAGE })
  const scratch = await mkdtemp(join(tmpdir(), "gitomic-write-"))
  try {
    return { commit: await hashCommit(repo, content, scratch), trees: [tree], blobs: [] }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

/** One unsigned commit's exact bytes, written on the kept `hash-object -t commit`, which checks them with fsck first. */
async function hashCommit(repo: string, content: Buffer, scratch: string): Promise<Oid> {
  const file = join(scratch, "commit")
  await writeFile(file, content)
  return keptGit(repo, "commits").request(`${file}\n`, async (answer) =>
    validateOid((await answer.line()).toString("utf8"), "invalid commit id"),
  )
}

/**
 * Every ref under `prefix` and its tip: `for-each-ref` locally, `ls-remote
 * --refs` against a remote. Neither moves a ref. Both are filtered through the
 * same prefix rule, so a remote pattern that git matches by its tail cannot
 * widen the answer.
 */
async function listRefs(
  repo: string,
  selection: string | ReadonlySet<string>,
  remote: string | undefined,
  timeoutMs: number,
  baseEnv?: NodeJS.ProcessEnv,
): Promise<ReadonlyMap<string, Oid>> {
  if (typeof selection === "string" && !selection.startsWith("refs/")) {
    throw new TypeError(`listRefs prefix must start with refs/: ${JSON.stringify(selection)}`)
  }
  const pairs: Array<[string, Oid]> = []
  if (remote === undefined) {
    const patterns = typeof selection === "string" ? [selection] : [...selection]
    const output = await git(repo, ["for-each-ref", "--format=%(objectname) %(refname)", ...patterns], { baseEnv })
    for (const line of decodeUtf8(output, "git for-each-ref").split("\n")) {
      if (line === "") continue
      const space = line.indexOf(" ")
      pairs.push([line.slice(space + 1), validateOid(line.slice(0, space), "git for-each-ref returned a malformed id")])
    }
  } else {
    if (typeof selection !== "string") throw new TypeError("listRefs exact ref names are local only; omit remote")
    const patterns = selection.endsWith("/") ? [`${selection}*`] : [selection, `${selection}/*`]
    const output = await git(repo, ["ls-remote", "--refs", remote, ...patterns], { baseEnv, timeoutMs })
    for (const line of decodeUtf8(output, "git ls-remote").split("\n")) {
      if (line === "") continue
      const tab = line.indexOf("\t")
      pairs.push([line.slice(tab + 1), validateOid(line.slice(0, tab), "git ls-remote returned a malformed id")])
    }
  }
  const matching = pairs.filter(([ref]) =>
    typeof selection === "string" ? refUnderPrefix(ref, selection) : selection.has(ref),
  )
  const seen = new Set<string>()
  for (const [ref] of matching) {
    if (seen.has(ref)) throw new Error(`git ref listing returned duplicate ref ${ref}`)
    seen.add(ref)
  }
  return new Map(matching.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

/**
 * First-parent history of every tip in ONE process. Records are NUL-separated
 * and the body is never split on lines, so a message holding blank lines or a
 * NUL-free "Key: value" line cannot shift the parse.
 */
/** One `readHistory` record: oid, parents, time, author name and email, committer name and email, body. */
const HISTORY_FIELDS = 8

async function readHistory(
  repo: string,
  tips: readonly Oid[],
  options: {
    readonly exclude?: readonly Oid[]
    readonly limit?: number
    readonly allParents?: boolean
    readonly path?: string
    readonly skip?: number
  } = {},
  baseEnv?: NodeJS.ProcessEnv,
): Promise<CommitMeta[]> {
  const skip = historySkip(options)
  if (tips.length === 0) return []
  if (options.path !== undefined && options.allParents === true) {
    throw new TypeError("readHistory path narrows the first-parent walk; it is never combined with allParents")
  }
  for (const tip of tips) validateOid(tip, "invalid history tip")
  const exclude = (options.exclude ?? []).map((oid) => `^${validateOid(oid, "invalid history exclusion")}`)
  const limit = options.limit === undefined ? [] : [`--max-count=${options.limit}`]
  const revisions = [...tips, ...exclude].join("\n") + "\n"
  const output = await git(
    repo,
    [
      "rev-list",
      // #27099 step 2 slice 1 (@cto 68b1ca87): the cold ancestry route asks for the WHOLE ancestor closure in
      // one process; the first-parent chain stays the default for every existing caller.
      ...(options.allParents === true ? [] : ["--first-parent"]),
      ...limit,
      ...(skip === 0 ? [] : [`--skip=${skip}`]),
      "--no-commit-header",
      "--format=%H%x00%P%x00%ct%x00%an%x00%ae%x00%cn%x00%ce%x00%B%x00",
      "--stdin",
      // One literal path as its own argv element: `:(literal)` turns off pathspec magic, so `*`, `?`, `[` and a
      // leading `:` in a file name match only that name (#33840, @cto 9b936cce condition a). %P stays the commit's
      // own parents: parent rewriting needs --parents, which is not passed.
      ...(options.path === undefined ? [] : ["--", `:(literal)${options.path}`]),
    ],
    // This call consumes complete output; buffering avoids one pipe delivery per commit.
    { baseEnv, input: revisions, env: { GIT_FLUSH: "0" } },
  )
  return decodeHistoryOutput(output)
}

/**
 * The exact commits named, and with `withFirstParents` their first parents, in ONE `git rev-list --no-walk`
 * (#43200): a queue read used to spend one process per retained anchor, 427 of them on 2026-12-09. Each line on
 * stdin names one revision, `<oid>` or `<oid>^@` (its parents), so no history is walked. `^@` and not `^`:
 * a root commit has no first parent, and `<root>^` is fatal for the whole batch (@cto 306be854), while `<root>^@`
 * names nothing. Parents beyond the first are read and not returned. A missing object fails the process, and
 * git's error names it.
 */
async function readCommits(
  repo: string,
  oids: readonly Oid[],
  options: { readonly withFirstParents?: boolean } = {},
  baseEnv?: NodeJS.ProcessEnv,
): Promise<{ commits: CommitMeta[]; parents: ReadonlyMap<Oid, CommitMeta> }> {
  for (const oid of oids) validateOid(oid, "invalid commit oid")
  if (oids.length === 0) return { commits: [], parents: new Map() }
  const unique = [...new Set(oids)]
  const revisions = unique.flatMap((oid) => (options.withFirstParents === true ? [oid, `${oid}^@`] : [oid]))
  const output = await git(
    repo,
    [
      "rev-list",
      "--no-walk=unsorted",
      "--no-commit-header",
      "--format=%H%x00%P%x00%ct%x00%an%x00%ae%x00%cn%x00%ce%x00%B%x00",
      "--stdin",
    ],
    { baseEnv, input: `${revisions.join("\n")}\n`, env: { GIT_FLUSH: "0" } },
  )
  const byOid = new Map((await decodeHistoryOutput(output)).map((meta) => [meta.oid, meta] as const))
  const commits = oids.map((oid) => {
    const meta = byOid.get(oid)
    if (meta === undefined) throw new Error(`readCommits: ${repo} returned no commit ${oid}`)
    return meta
  })
  const parents = new Map<Oid, CommitMeta>()
  if (options.withFirstParents === true) {
    for (const meta of commits) {
      const first = meta.parents[0]
      if (first === undefined) continue
      const parent = byOid.get(first)
      if (parent === undefined) throw new Error(`readCommits: ${repo} returned no first parent ${first} of ${meta.oid}`)
      parents.set(first, parent)
    }
  }
  return { commits, parents }
}

/** Fields decoded between cooperative yields (#38805); one slice is a few hundred microseconds of work. */
const HISTORY_DECODE_SLICE = 2048

/**
 * Decode one buffered `git rev-list` history read (#38805, @cto 25a35b23 attribution). The child process is
 * awaited, but this decode is CPU work on the reading thread: on the live state repo one 207k-commit chain held
 * the event loop for 662 ms in a single block, and a socket reader that never gets the loop back answers a ping
 * seconds late. Decoding in slices hands the loop back between them, so one long history costs the same wall time
 * and never holds a read for longer than a slice. Order, identity and refusals are unchanged: the same bytes are
 * decoded in the same order, so `readHistory` returns exactly the records it did unbranched.
 *
 * @internal exported for the decode's own conformance test; not part of a public surface.
 */
export async function decodeHistoryOutput(output: Uint8Array): Promise<CommitMeta[]> {
  // Decode each field into its own string so small identities cannot retain the whole history batch.
  const fields: string[] = []
  let fieldStart = 0
  for (let fieldEnd = output.indexOf(0); fieldEnd !== -1; fieldEnd = output.indexOf(0, fieldStart)) {
    fields.push(decodeUtf8(output.subarray(fieldStart, fieldEnd), "git rev-list history"))
    fieldStart = fieldEnd + 1
    if (fields.length % HISTORY_DECODE_SLICE === 0) await yieldToLoop()
  }
  fields.push(decodeUtf8(output.subarray(fieldStart), "git rev-list history"))
  const trailing = fields.pop()
  if (trailing?.trim()) throw new Error("git rev-list returned trailing history data")
  if (fields.length % HISTORY_FIELDS !== 0) throw new Error("git rev-list returned a malformed history record")
  const commits: CommitMeta[] = []
  for (let index = 0; index < fields.length; index += HISTORY_FIELDS) {
    const oid = validateOid(fields[index]?.replace(/^\n/, ""), "git rev-list returned a malformed history id")
    const rawParents = fields[index + 1] ?? ""
    const parents = rawParents === "" ? [] : rawParents.split(" ").map((parent) => validateOid(parent))
    const timestamp = Number(fields[index + 2])
    if (!Number.isSafeInteger(timestamp)) throw new Error(`git rev-list returned an invalid time for ${oid}`)
    const author = { name: fields[index + 3] ?? "", email: fields[index + 4] ?? "" }
    const committer = { name: fields[index + 5] ?? "", email: fields[index + 6] ?? "" }
    commits.push(commitMeta(oid, parents, timestamp, fields[index + 7] ?? "", { author, committer }))
    if (commits.length % HISTORY_DECODE_SLICE === 0) await yieldToLoop()
  }
  return commits
}

/** One macrotask boundary, so timers, sockets and other reads run between decode slices. */
function yieldToLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve))
}

/** The first-parent chain's length from `tip`, `tip` included, in one `git rev-list --count` (#33840). */
async function countHistory(repo: string, tip: Oid, baseEnv?: NodeJS.ProcessEnv): Promise<number> {
  validateOid(tip, "invalid history tip")
  const output = decodeUtf8(
    await git(repo, ["rev-list", "--first-parent", "--count", tip], { baseEnv }),
    "git rev-list --count",
  ).trim()
  const count = Number(output)
  if (!/^\d+$/.test(output) || !Number.isSafeInteger(count)) {
    throw new Error(`git rev-list --count returned ${JSON.stringify(output)}`)
  }
  return count
}

/** Cap on the stderr tail kept for a stream-failure message: always drained, reported bounded. */
const HISTORY_EDGES_STDERR_LIMIT_BYTES = 8 * 1024
// One OID token is at most 64 hex characters; allow slack for the record's leading newline and any CR. A longer
// delimiter-free run is malformed output and is REFUSED before the carry buffer grows with it. That bound, not
// maxBytes, is what makes this reader's heap Theta(1) rather than Theta(bytes until the next delimiter):
// maxBytes bounds the WHOLE walk, and a single unterminated token could otherwise sit just under it.
const HISTORY_EDGES_MAX_TOKEN_CHARS = 128

/**
 * Stream every parent of every commit reachable from `tips`, as `commit`/`parent`/`end`
 * events from ONE `git rev-list` child. No commit body is read, so the stream does
 * not grow with message size. Parent ids are tokenised as they arrive, so no fixed
 * per-edge ceiling exists: the carry holds at most one partial id and the TOTAL
 * maxBytes/maxRecords budget is the only bound (an unbounded request is
 * deliberately unbounded). A budget overflow stops the child process group and
 * throws BEFORE the over-budget record is yielded, and a consumer that stops early
 * cancels the child in the generator finally block, which stops the group and does
 * not release custody until the child's group has settled — an exited child alone
 * is not proof, because a helper it started can still hold the pipes. stderr is
 * always drained but only a bounded tail is kept. The child leads its own process
 * group so a cancel reaches any helper Git started.
 *
 * Bytes are charged as the ONE canonical record (the OID, each ` <parent>`, a terminating
 * newline) — the SAME contract the mem backend charges, so a given cap is one wall on both
 * backends. The raw rev-list framing (the leading newline, the NUL separators) is NOT counted.
 */
async function* readHistoryEdges(
  resolveGitDir: (repo: string) => Promise<string>,
  executable: string,
  lifetime: Lifetime,
  repo: string,
  tips: readonly Oid[],
  options: { readonly exclude?: readonly Oid[]; readonly maxBytes?: number; readonly maxRecords?: number } = {},
  baseEnv?: NodeJS.ProcessEnv,
): AsyncIterable<HistoryEdgeEvent> {
  const maxBytes = options.maxBytes === undefined ? undefined : normalizeHistoryEdgeByteCap(options.maxBytes)
  const maxRecords = options.maxRecords === undefined ? undefined : normalizeHistoryEdgeRecordCap(options.maxRecords)
  if (tips.length === 0) return
  for (const tip of tips) validateOid(tip, "invalid history tip")
  const gitdir = await resolveGitDir(repo)
  const exclude = (options.exclude ?? []).map((oid) => "^" + validateOid(oid, "invalid history exclusion"))
  const input = [...tips, ...exclude].join("\n") + "\n"
  // A standalone stream always leads its own group (no platform predicate, as before): its helpers must go with
  // it on cancellation. An inherited lifetime places it in the caller's group and stops the direct child only.
  const { child, group, release } = spawnOwned(
    executable,
    gitArgs(gitdir, ["rev-list", "--no-commit-header", "--format=%H%x00%P%x00", "--stdin"]),
    { ...(baseEnv ?? process.env), GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    lifetime,
    true,
    "forward",
  )
  // A stop signal that fails for a reason other than "already gone" is remembered, never thrown over the walk's
  // own failure: the finalizer names it beside that failure and still demands `closed` as teardown proof.
  let cleanupFailure: unknown = undefined
  let hasCleanupFailure = false
  const recordCleanupFailure = (error: unknown): void => {
    if (hasCleanupFailure) return
    hasCleanupFailure = true
    cleanupFailure = error
  }
  const stop = (signal: NodeJS.Signals): void => {
    try {
      stopProcess(child, signal, group)
    } catch (error) {
      recordCleanupFailure(error)
    }
  }
  let spawned = false
  child.once("spawn", () => {
    spawned = true
  })
  // Custody is released EXACTLY ONCE — and, for a walk that cannot PROVE teardown, only when the group
  // actually closes. Without this a child that exits after our bound stays in `heldGroups` forever, and the
  // next forwarded SIGTERM can target a process group id the OS has since REUSED.
  let released = false
  const releaseOnce = (): void => {
    if (released) return
    released = true
    release()
  }
  // stderr is always drained so a chatty child cannot block on a full pipe, but only a bounded tail is kept:
  // an unbounded Buffer[] would make this stream's memory grow with a runaway child's diagnostics.
  let stderrTail = Buffer.alloc(0)
  let stderrDropped = false
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderrTail.length + chunk.length <= HISTORY_EDGES_STDERR_LIMIT_BYTES) {
      stderrTail = Buffer.concat([stderrTail, chunk])
      return
    }
    stderrDropped = true
    stderrTail = Buffer.from(chunk.subarray(Math.max(0, chunk.length - HISTORY_EDGES_STDERR_LIMIT_BYTES)))
  })
  child.stdin.on("error", ignoreChildStdinError)
  // A spawn failure (missing or non-executable Git) emits 'error' and may never emit 'close'; without this
  // listener Node raises it as an unhandled exception instead of a rejection the caller can act on.
  let spawnError: Error | undefined
  // `closed` (process AND its pipes) is the ONLY teardown proof. An exited child is not enough: a helper Git
  // started can inherit the pipes and keep the group alive after the child itself is gone.
  let teardownProven = false
  let escalation: ReturnType<typeof setTimeout> | undefined
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((settle) => {
    let settled = false
    const finish = (value: { code: number | null; signal: NodeJS.Signals | null }): void => {
      if (settled) return
      settled = true
      teardownProven = true
      // Clear the SIGKILL escalation: a timer left armed would signal -pid ~2 s later, and that pid may be gone
      // or REUSED by then, killing an unrelated process group.
      if (escalation !== undefined) {
        clearTimeout(escalation)
        escalation = undefined
      }
      settle(value)
      // Actual close is the ONLY moment custody may be dropped. In the unproven-teardown branch the walk throws
      // with the hold retained; this late-close finalizer is what releases it once the group really goes away.
      releaseOnce()
    }
    child.once("close", (code, signal) => finish({ code, signal }))
    child.on("error", (error: Error) => {
      // A signal `kill` could not deliver to a live direct child is reported here, not thrown: the process is NOT
      // proven gone, so it is a cleanup failure, never teardown proof.
      if (spawned || (error as NodeJS.ErrnoException).syscall === "kill") {
        recordCleanupFailure(error)
        return
      }
      spawnError = error
      child.stdout.destroy()
      child.stderr.destroy()
      finish({ code: null, signal: null })
    })
  })
  const kill = (): void => {
    stop("SIGTERM")
    if (escalation !== undefined) return
    escalation = setTimeout(() => {
      escalation = undefined
      stop("SIGKILL")
    }, GROUP_STOP_GRACE_MS)
    escalation.unref?.()
  }
  let bytes = 0
  let records = 0
  let carry = ""
  let pendingOid: string | undefined
  // Charge the ONE canonical record (the OID, each ` <parent>`, a newline) — the SAME unit the mem backend
  // charges — so a cap is one wall on both backends. Each accepted token is charged BEFORE its event is yielded;
  // the raw rev-list framing is not part of the contract.
  const chargeBytes = (cost: number): void => {
    bytes += cost
    if (maxBytes !== undefined && bytes > maxBytes) {
      kill()
      throw historyEdgesByteOverflow(repo, maxBytes, bytes)
    }
  }
  // Refuse a delimiter-free run before it becomes the carry buffer's size. `length` is always the whole
  // undelimited remainder, because the parser consumes each token up to its delimiter before looping.
  const refuseUndelimitedToken = (length: number): void => {
    if (length <= HISTORY_EDGES_MAX_TOKEN_CHARS) return
    kill()
    throw new Error(
      "git rev-list edges in " +
        repo +
        " returned an undelimited token of " +
        length +
        " characters (limit " +
        HISTORY_EDGES_MAX_TOKEN_CHARS +
        "); refusing rather than accumulating",
    )
  }
  let primaryFailure: unknown = undefined
  let hasPrimaryFailure = false
  const teardownRefusal = (detail: string): HistoryEdgesTeardown => {
    const options: ErrorOptions & { cleanup?: unknown } = {}
    if (hasPrimaryFailure) options.cause = primaryFailure
    else if (hasCleanupFailure) options.cause = cleanupFailure
    if (hasCleanupFailure) options.cleanup = cleanupFailure
    return new HistoryEdgesTeardown(
      "git rev-list edges in " +
        repo +
        " " +
        detail +
        (hasCleanupFailure
          ? "; a stop signal failed: " +
            (cleanupFailure instanceof Error ? cleanupFailure.message : String(cleanupFailure))
          : ""),
      Object.keys(options).length === 0 ? undefined : options,
    )
  }
  try {
    child.stdin.end(input)
    try {
      for await (const chunk of child.stdout) {
        carry += decodeUtf8(chunk, "git rev-list edges")
        // Consume complete units. In the oid phase a unit ends at NUL; in the parents phase a unit ends at SPACE
        // or NUL, so a very wide merge is emitted token by token and the carry never holds a whole parent field.
        // There is deliberately no per-EDGE refusal (the ruled R3 limit is withdrawn): the TOTAL maxBytes budget,
        // charged per accepted record token, bounds the walk, and HISTORY_EDGES_MAX_TOKEN_CHARS refuses an
        // individual unterminated token.
        for (;;) {
          if (pendingOid === undefined) {
            const end = carry.indexOf("\0")
            if (end === -1) {
              refuseUndelimitedToken(carry.length)
              break
            }
            const oid = validateOid(
              stripLeadingNewlines(carry.slice(0, end)),
              "git rev-list returned a malformed history id",
            )
            carry = carry.slice(end + 1)
            pendingOid = oid
            chargeBytes(historyEdgeRecordStartBytes(oid))
            yield { kind: "commit", oid }
            continue
          }
          const space = carry.indexOf(" ")
          const nul = carry.indexOf("\0")
          const end = nul === -1 ? space : space === -1 ? nul : Math.min(space, nul)
          if (end === -1) {
            refuseUndelimitedToken(carry.length)
            break
          }
          const delimiter = carry[end]
          const token = carry.slice(0, end)
          carry = carry.slice(end + 1)
          if (token !== "") {
            const parent = validateOid(token, "git rev-list returned a malformed parent id")
            chargeBytes(historyEdgeParentBytes(parent))
            yield { kind: "parent", oid: parent }
          }
          if (delimiter === " ") continue
          records += 1
          if (maxRecords !== undefined && records > maxRecords) {
            kill()
            throw historyEdgesRecordOverflow(repo, maxRecords)
          }
          yield { kind: "end" }
          pendingOid = undefined
        }
      }
    } catch (cause) {
      // A failed spawn destroys the child's pipes; the stream error is not the story, the spawn error is.
      if (spawnError === undefined) throw cause
    }
    const { code, signal } = await closed
    if (spawnError !== undefined) {
      throw new Error("git rev-list edges could not start (" + spawnError.message + ") in " + repo, {
        cause: spawnError,
      })
    }
    if (carry.trim() !== "" || pendingOid !== undefined) {
      throw new Error("git rev-list returned trailing history-edge data in " + repo)
    }
    if (code !== 0) {
      const detail = stderrTail.toString("utf8").trim()
      const truncated = stderrDropped ? " [stderr tail; earlier output dropped]" : ""
      throw new Error(
        "git rev-list edges failed (" +
          (code ?? signal ?? "no exit") +
          ") in " +
          repo +
          (detail ? ": " + detail + truncated : truncated),
      )
    }
  } catch (cause) {
    // Remember the in-flight failure so a teardown refusal can CHAIN it instead of discarding it.
    hasPrimaryFailure = true
    primaryFailure = cause
    throw cause
  } finally {
    if (teardownProven) {
      releaseOnce()
    } else {
      // Custody must not outlive the walk: stop the child (standalone: its whole group), then require `closed` —
      // process AND pipes — as proof.
      kill()
      let settled = await settlesWithin(closed, GROUP_STOP_GRACE_MS + 1_000)
      if (!settled) {
        stop("SIGKILL")
        settled = await settlesWithin(closed, 1_000)
      }
      if (settled) {
        releaseOnce()
      } else {
        // Do NOT release: a standalone group may still be running, and dropping the hold would orphan it silently.
        // The teardown refusal CHAINS any in-flight failure as its cause rather than discarding it; a stop that
        // itself failed is named beside that cause and never replaces it.
        // oxlint-disable-next-line no-unsafe-finally -- the cause is preserved; see the line above.
        throw teardownRefusal(
          group
            ? "left process group " +
                (child.pid ?? "?") +
                " unproven " +
                (GROUP_STOP_GRACE_MS + 2_000) +
                "ms after SIGKILL; custody retained (orphan escalation)"
            : "left its child " +
                (child.pid ?? "?") +
                " unproven " +
                (GROUP_STOP_GRACE_MS + 2_000) +
                "ms after SIGKILL; helpers may remain in the caller's process group",
        )
      }
    }
    // Teardown is proven, but a stop signal failed on the way: the walk did not end on Gitomic's terms. The result
    // is a teardown refusal whose `cause` is the walk's own failure, exactly as thrown (a frozen or primitive value
    // is never mutated), and whose `cleanup` is the failed stop, so neither is dropped or replaced.
    if (hasCleanupFailure) {
      // oxlint-disable-next-line no-unsafe-finally -- both values are preserved on the refusal; see above.
      throw teardownRefusal("closed on its own")
    }
  }
}

/** Resolves true when `closed` settles within `ms`; a bound that elapses resolves false. */
async function settlesWithin(closed: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<boolean>((settle) => {
    timer = setTimeout(() => settle(false), ms)
    timer.unref?.()
  })
  try {
    return await Promise.race([
      closed.then(
        () => true,
        () => true,
      ),
      expired,
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Strip the newline(s) `git rev-list --format` writes between NUL-separated records. */
function stripLeadingNewlines(value: string): string {
  let start = 0
  while (start < value.length && value.charCodeAt(start) === 10) start += 1
  return value.slice(start)
}

function noRelease(): void {
  return undefined
}

function ignoreChildStdinError(): void {
  return undefined
}

async function compareAndSwap(repo: string, ref: string, next: Oid, expected: Oid): Promise<RefSwap> {
  // The kept `update-ref --stdin` (42107): the same lease and lock checks a one-shot `update-ref <ref> <next>
  // <expected>` makes, and the same refusal lines, prefixed with the phase (`fatal: prepare: cannot lock ref ...`).
  const result = await refTransaction(repo, [`update ${ref} ${next} ${expected}`])
  if (result.code === 0) return "swapped"
  const detail = result.stderr.toString("utf8").trim()
  if (isCompareAndSwapRejection(detail)) return "moved"
  if (isTransientRefLockContention(detail)) return "locked"
  throw new Error(`git update-ref failed (${result.code})${detail ? `: ${detail}` : ""}`)
}

async function resolveRefStorage(
  repo: string,
  pending: Map<string, Promise<"files" | "native">>,
  baseEnv?: NodeJS.ProcessEnv,
): Promise<"files" | "native"> {
  let storage = pending.get(repo)
  if (storage === undefined) {
    storage = run(selectedGit(), gitArgs(repo, ["config", "--get", "extensions.refStorage"]), { baseEnv }).then(
      (result) => {
        if (result.code === 1) return "files"
        if (result.code !== 0) {
          const detail = result.stderr.toString("utf8").trim()
          throw new Error(`cannot inspect Git ref storage${detail ? `: ${detail}` : ""}`)
        }
        return text(result.stdout) === "files" ? "files" : "native"
      },
    )
    pending.set(repo, storage)
  }
  try {
    return await storage
  } catch (error) {
    pending.delete(repo)
    throw error
  }
}

async function deleteRef(
  repo: string,
  ref: string,
  oid: Oid,
  failure: string,
  baseEnv?: NodeJS.ProcessEnv,
): Promise<void> {
  const result = await run(selectedGit(), durableGitArgs(repo, ["update-ref", "-d", ref, oid]), { baseEnv })
  if (result.code !== 0) {
    const detail = result.stderr.toString("utf8").trim()
    throw new Error(`${failure}${detail ? `: ${detail}` : ""}`)
  }
}

/** `merge-base --is-ancestor` answers 0 (reachable) or 1 (not); any other status is a fault, never an answer. */
async function isAncestor(repo: string, ancestor: Oid, descendant: Oid, baseEnv?: NodeJS.ProcessEnv): Promise<boolean> {
  const args = ["merge-base", "--is-ancestor", validateOid(ancestor), validateOid(descendant)]
  const result = await run(selectedGit(), gitArgs(repo, args), { baseEnv })
  if (result.code === 0) return true
  if (result.code === 1) return false
  throw commandFailure(repo, args, result)
}

async function findTransaction(
  repo: string,
  tip: Oid,
  base: Oid,
  instance: string,
  seq: number,
  baseEnv?: NodeJS.ProcessEnv,
): Promise<Oid | undefined> {
  // `^base` is the stop condition: the sought commit is a child of `base`, so
  // one process reads only what arrived after it, however deep the history is.
  const output = await git(
    repo,
    [
      "rev-list",
      "--first-parent",
      `--max-count=${TRANSACTION_SEARCH_LIMIT + 1}`,
      "--no-commit-header",
      "--format=%H%x00%B%x00",
      tip,
      `^${base}`,
    ],
    { baseEnv },
  )
  const commits = parseTransactionHistory(output)
  for (const commit of commits.slice(0, TRANSACTION_SEARCH_LIMIT)) {
    if (transactionMatches(commit.message, instance, seq)) return commit.oid
  }
  if (commits.length > TRANSACTION_SEARCH_LIMIT) {
    throw transactionLookupExceeded(instance, seq)
  }
  return undefined
}

/**
 * One `cannot lock ref` line of git's stderr. `reporter` is the text before it on the same line
 * ("fatal: ", "fatal: prepare: ", "remote: error: ", "git fetch failed (1): error: "), which says
 * which git process refused; `form` is why:
 * - "moved": the ref is at `at`, not the `expected` value its lease named (a batched fetch's line names neither);
 * - "exists": a create found the ref already there;
 * - "missing": the ref is absent although a value was expected;
 * - "held": another writer holds the ref's `.lock` file.
 */
export type RefLockFailure = Readonly<{
  reporter: string
  ref: string
  form: "moved" | "exists" | "missing" | "held"
  at?: string
  expected?: string
}>

/**
 * Two line shapes. `cannot lock ref '<ref>': <why>` is git's lock and lease refusal everywhere. git 2.55's batched
 * fetch words a per-ref transaction failure as `fetching ref <ref> failed: <reason>` (builtin/fetch.c) with six
 * reasons; the three that mean another writer acted first map onto the same forms, without the ids the first shape
 * carries, and the other three (refname conflict, invalid new value, expected symref) match nothing (25850).
 */
const REF_LOCK_FAILURE =
  /^(.*?)(?:cannot lock ref '([^']+)': (?:is at ([0-9a-f]+) but expected ([0-9a-f]+)|(reference already exists)|reference is missing but expected ([0-9a-f]+)|(Unable to create '[^']*\.lock': File exists\.?))|fetching ref (\S+) failed: (incorrect old value provided|reference already exists|reference does not exist))\s*$/gm

const FETCH_REF_FORM = {
  "incorrect old value provided": "moved",
  "reference already exists": "exists",
  "reference does not exist": "missing",
} as const

/** Every ref lock or lease failure line in git's stderr, in order; the one reading of that text in this file. */
export function parseRefLockFailures(text: string): RefLockFailure[] {
  return [...text.matchAll(REF_LOCK_FAILURE)].map((match): RefLockFailure => {
    const [, reporter = "", lockRef, at, expected, exists, missingExpected, held, fetchRef, fetchReason] = match
    if (fetchRef !== undefined && fetchReason !== undefined) {
      return { reporter, ref: fetchRef, form: FETCH_REF_FORM[fetchReason as keyof typeof FETCH_REF_FORM] }
    }
    if (lockRef === undefined) throw new Error(`ref lock failure line matched with no ref: ${match[0]}`)
    const ref = lockRef
    if (at !== undefined && expected !== undefined) return { reporter, ref, form: "moved", at, expected }
    if (exists !== undefined) return { reporter, ref, form: "exists" }
    if (missingExpected !== undefined) return { reporter, ref, form: "missing", expected: missingExpected }
    if (held !== undefined) return { reporter, ref, form: "held" }
    throw new Error(`cannot lock ref line matched with no reason: ${match[0]}`)
  })
}

/** Reported by a local update-ref: "fatal: " or "fatal: <phase>: " (update-ref --stdin's prepare/commit). */
function reportedByUpdateRef(failure: RefLockFailure): boolean {
  return /^fatal: (?:\w+: )?$/.test(failure.reporter)
}

function isFullOid(oid: string | undefined): boolean {
  return oid !== undefined && (oid.length === 40 || oid.length === 64)
}

function isCompareAndSwapRejection(detail: string): boolean {
  return parseRefLockFailures(detail).some(({ form }) => form !== "held")
}

function isTransientRefLockContention(detail: string): boolean {
  return parseRefLockFailures(detail).some(({ form }) => form === "held")
}

function parseTransactionHistory(output: Buffer): Array<{ oid: Oid; message: string }> {
  const fields = decodeUtf8(output, "git rev-list transaction history").split("\0")
  const trailing = fields.pop()
  if (trailing?.trim()) throw new Error("git rev-list returned trailing transaction data")
  if (fields.length % 2 !== 0) throw new Error("git rev-list returned a malformed transaction record")

  const commits: Array<{ oid: Oid; message: string }> = []
  for (let index = 0; index < fields.length; index += 2) {
    const rawOid = fields[index]?.replace(/^\n/, "")
    const message = fields[index + 1]
    if (rawOid === undefined || message === undefined) {
      throw new Error("git rev-list returned a malformed transaction record")
    }
    const oid = validateOid(rawOid, "git rev-list returned a malformed transaction object id")
    commits.push({ oid, message })
  }
  return commits
}

async function fetchRemote(
  repo: string,
  ref: string,
  remote: string,
  timeoutMs: number,
  syncRefs: (repo: string, updates: readonly RefUpdate[]) => Promise<void>,
  baseEnv?: NodeJS.ProcessEnv,
): Promise<Oid> {
  const scratch = `refs/gitomic/fetch/${randomUUID()}`
  let fetched: Oid | undefined
  try {
    await gitWrite(repo, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote, `${ref}:${scratch}`], {
      baseEnv,
      timeoutMs,
    })
    fetched = await head(repo, scratch, baseEnv)
  } catch (error) {
    await releaseScratchRef(repo, scratch, fetched, syncRefs, baseEnv, error)
    throw error
  }
  await releaseScratchRef(repo, scratch, fetched, syncRefs, baseEnv)
  return fetched
}

/**
 * Deletes the fetch's scratch ref. Its refusal names the repository and ref; it is thrown only when the fetch itself
 * succeeded, and said on stderr otherwise.
 */
async function releaseScratchRef(
  repo: string,
  scratch: string,
  fetched: Oid | undefined,
  syncRefs: (repo: string, updates: readonly RefUpdate[]) => Promise<void>,
  baseEnv?: NodeJS.ProcessEnv,
  primary?: unknown,
): Promise<void> {
  try {
    const temporary = fetched ?? (await optionalRef(repo, scratch, baseEnv))
    if (temporary !== undefined) {
      await deleteRef(repo, scratch, temporary, `cannot release temporary fetch ref ${scratch}`, baseEnv)
      await syncRefs(repo, [{ ref: scratch, oid: null, expect: temporary }])
    }
  } catch (error) {
    if (primary === undefined) throw error
    const detail = error instanceof Error ? error.message : String(error)
    process.stderr.write(`gitomic: in ${repo}: ${detail}\n`)
  }
}

async function compareAndSwapRemote(
  repo: string,
  ref: string,
  next: Oid,
  expected: Oid,
  remote: string,
  timeoutMs: number,
  baseEnv?: NodeJS.ProcessEnv,
): Promise<{ readonly landed: false } | { readonly landed: true; readonly kept: RefSwap }> {
  let result: GitResult
  try {
    result = await run(
      selectedGit(),
      durableGitArgs(repo, ["push", "--porcelain", `--force-with-lease=${ref}:${expected}`, remote, `${next}:${ref}`]),
      { baseEnv, timeoutMs },
    )
  } catch (error) {
    throw remoteWriteOutcomeUnknown([{ ref, expect: expected }], error)
  }
  if (result.code !== 0) {
    const detail = `${result.stdout.toString("utf8")}\n${result.stderr.toString("utf8")}`.trim()
    if (isRemoteCompareAndSwapRejection(detail)) {
      // Journaled before the caller sees the loss (hh 25626). This site throws no Conflict to attach a journal failure
      // to, so that failure is said on stderr with its path and the lost lease is still answered.
      await journalLeaseRejection(
        repo,
        "compareAndSwapRemote",
        remote,
        [{ ref, expect: expected }],
        await offeredWithReceipts(repo, [{ ref, oid: next }], baseEnv),
      )
      return { landed: false }
    }
    const rejected = rejectedPush(
      parsePushReport(result.stdout.toString("utf8")),
      [{ ref, expect: expected, oid: next }],
      detail,
    )
    if (rejected !== undefined) throw rejected
    throw new Error(`git push failed (${result.code})${detail ? `: ${detail}` : ""}`)
  }
  // Keep the local cache in step. A ref created by this push may not exist
  // locally yet: an all-zero expected then means "absent here too".
  const local = await optionalRef(repo, ref, baseEnv)
  if (local === expected || (local === undefined && isZeroOid(expected))) {
    return { landed: true, kept: await compareAndSwap(repo, ref, next, expected) }
  }
  return { landed: true, kept: "moved" }
}

/** A lease lost between the read and the re-run, as update-ref reports it. */
function lostAt(detail: string): RefLockFailure | undefined {
  return parseRefLockFailures(detail).find(
    (failure) =>
      failure.form === "moved" && reportedByUpdateRef(failure) && isFullOid(failure.at) && isFullOid(failure.expected),
  )
}

/** Another writer holds this ref's lock, as update-ref reports it. */
function lockHeldBy(detail: string): RefLockFailure | undefined {
  return parseRefLockFailures(detail).find((failure) => failure.form === "held" && reportedByUpdateRef(failure))
}

function outcomesOf(updates: readonly RefUpdate[], unchanged: ReadonlySet<string>): PublishResult {
  return {
    outcomes: updates.map(({ ref, expect, oid }) => ({
      ref,
      outcome:
        oid === null
          ? ("deleted" as const)
          : unchanged.has(ref) || expect === oid
            ? ("unchanged" as const)
            : ("updated" as const),
    })),
  }
}

/**
 * MULTI, locally: ONE `update-ref --stdin` transaction. Git checks every lease
 * under the ref locks before committing any of them, so either every ref moves
 * or none does.
 *
 * A ref lock another writer holds is waited out FIRST: the whole transaction
 * re-runs, unchanged, after each pause in {@link PUBLISH_HELD_LOCK_PAUSES_MS}
 * (a prepare failure modifies nothing, so a re-run cannot double-apply), and
 * only a lock still held after the last pause is a Conflict on that ref,
 * observed "locked", so a chain race retries as contention should.
 *
 * On ANY other failure, the error text decides nothing: ONE `for-each-ref`
 * reads every ref in the transaction, and each is classified from that
 * structured output:
 * - at oid: `verify <ref> <oid>` (unchanged);
 * - at expect, or absent for a create: keep `update`;
 * - a delete keeps its `delete` line only at expect;
 * - at neither: Conflict naming the ref, expect and observed value, with no
 *   re-run.
 * With no Conflict, the whole transaction runs ONCE more with the rewritten
 * lines, and its failure is final. That is one process on success and at most
 * six on failure: four `update-ref` attempts (the first plus one per pause),
 * the `for-each-ref`, and the rewritten run.
 */
async function publishLocal(
  repo: string,
  updates: readonly RefUpdate[],
  baseEnv?: NodeJS.ProcessEnv,
): Promise<PublishResult> {
  const updateRefArgs = durableGitArgs(repo, ["update-ref", "--stdin"])
  // Each attempt is one transaction on the kept `update-ref --stdin` (42107).
  const attempt = (unchanged: ReadonlySet<string>) =>
    refTransaction(
      repo,
      updates.map(({ ref, expect, oid }) =>
        oid === null
          ? `delete ${ref} ${expect}`
          : unchanged.has(ref)
            ? `verify ${ref} ${oid}`
            : `update ${ref} ${oid} ${expect}`,
      ),
    )
  const lockHeld = (detail: string) => {
    const held = lockHeldBy(detail)
    if (held === undefined) return undefined
    const ref = held.ref
    const update = updates.find((candidate) => candidate.ref === ref)
    if (update === undefined) return undefined
    return leaseConflict([{ ref, expect: update.expect, observed: "locked" }])
  }
  const failed = (code: number | null, detail: string) =>
    new Error(`git update-ref --stdin failed (${code})${detail ? `: ${detail}` : ""}`)

  let first = await attempt(new Set())
  if (first.code === 0) return outcomesOf(updates, new Set())
  let firstDetail = first.stderr.toString("utf8").trim()
  // A held ref lock is another live writer mid-update, often this same process adopting one fetched ref twice (hh
  // 28492: km's start fold and its publisher's first pass creating one item ref in one kept copy), or a lock a killed
  // git left behind. Wait it out and re-run the SAME transaction, as the fetch and the kept-copy refresh already do, so
  // a create that meets the ref the rival just made is classified from the re-read below: adopted at its oid, or a
  // Conflict naming that oid. Only a lock still held past the window is named "locked".
  for (const pause of PUBLISH_HELD_LOCK_PAUSES_MS) {
    if (lockHeld(firstDetail) === undefined) break
    // The caller's absolute deadline bounds this wait as it bounds every spawn: a pause that would outlive it is not
    // taken, and the publish stops here with AbsoluteDeadlineExpired, as the fetch loop does.
    remainingBeforeAbsoluteDeadline(selectedGit(), updateRefArgs, pause)
    await pauseFor(pause)
    first = await attempt(new Set())
    if (first.code === 0) return outcomesOf(updates, new Set())
    firstDetail = first.stderr.toString("utf8").trim()
  }
  const firstHeld = lockHeld(firstDetail)
  if (firstHeld !== undefined) throw firstHeld

  const current = await listRefs(
    repo,
    validateRefNames(updates.map(({ ref }) => ref)),
    undefined,
    DEFAULT_REMOTE_TIMEOUT_MS,
    baseEnv,
  )
  const lost = updates
    .map(({ ref, expect, oid }) => ({ ref, expect, oid, tip: current.get(ref) }))
    .filter(({ expect, oid, tip }) =>
      oid === null ? tip !== expect : tip !== oid && (isZeroOid(expect) ? tip !== undefined : tip !== expect),
    )
  if (lost.length > 0) {
    throw leaseConflict(lost.map(({ ref, expect, tip }) => ({ ref, expect, observed: tip ?? "absent" })))
  }
  const unchanged = new Set(updates.filter(({ ref, oid }) => current.get(ref) === oid).map(({ ref }) => ref))

  const second = await attempt(unchanged)
  if (second.code === 0) return outcomesOf(updates, unchanged)
  const secondDetail = second.stderr.toString("utf8").trim()
  const held = lockHeld(secondDetail)
  if (held !== undefined) throw held
  // A rival moved a ref between the read and the re-run: final, and a Conflict.
  const movedAgain = lostAt(secondDetail)
  const movedUpdate = movedAgain === undefined ? undefined : updates.find(({ ref }) => ref === movedAgain.ref)
  if (movedAgain?.at !== undefined && movedUpdate !== undefined) {
    throw leaseConflict([{ ref: movedUpdate.ref, expect: movedUpdate.expect, observed: movedAgain.at }])
  }
  throw failed(second.code, secondDetail)
}

function isStaleLease(summary: string): boolean {
  return summary === "[rejected] (stale info)" || summary === "[remote rejected] (incorrect old value provided)"
}

/** GitHub can put receive-pack's exact lost lease in the porcelain row, not stderr. */
function porcelainLostLease(summary: string, ref: string, expect: Oid): Oid | undefined {
  const match =
    /^\[remote rejected\] \(cannot lock ref '([^']+)': is at ([0-9a-f]{40}|[0-9a-f]{64}) but expected ([0-9a-f]{40}|[0-9a-f]{64})\)$/u.exec(
      summary,
    )
  return match?.[1] === ref && match[3] === expect ? match[2] : undefined
}

/** The refs receive-pack reports it could not lock because their value was not the lease's. */
function remoteLostLeases(stderr: string): ReadonlySet<string> {
  return new Set(
    parseRefLockFailures(stderr)
      .filter(({ reporter, form }) => reporter === "remote: error: " && form !== "held")
      .map(({ ref }) => ref),
  )
}

/**
 * A porcelain report also retains rows that cannot prove refusal, so existing
 * lease and success readings keep their own semantics.
 */
type PushReport = {
  complete: boolean
  fates: Map<string, { flag: string; spec: string; summary: string }>
}

/** One reading of porcelain for single-ref and atomic pushes; incomplete rows cannot prove refusal. */
function parsePushReport(stdout: string): PushReport {
  const report: PushReport = { complete: true, fates: new Map() }
  for (const line of stdout.split("\n")) {
    if (line === "" || line === "Done" || line.startsWith("To ")) continue
    const fields = line.split("\t")
    const [flag, spec, summary] = fields
    if (flag === undefined || flag.length !== 1 || spec === undefined) {
      report.complete = false
      continue
    }
    if (fields.length !== 3 || summary === undefined || !spec.includes(":")) report.complete = false
    const ref = spec.slice(spec.indexOf(":") + 1)
    if (report.fates.has(ref)) report.complete = false
    report.fates.set(ref, { flag, spec, summary: summary ?? "" })
  }
  return report
}

/** Only an exact, complete remote refusal proves this invocation did not land; absence proves nothing. */
function rejectedPush(
  report: PushReport,
  updates: readonly RefUpdate[],
  detail: string,
): PublicationRejected | undefined {
  if (updates.length === 0 || !report.complete || report.fates.size !== updates.length) return undefined
  const reasons: string[] = []
  for (const { ref, oid } of updates) {
    const fate = report.fates.get(ref)
    if (
      fate?.flag !== "!" ||
      fate.spec !== `${oid ?? ""}:${ref}` ||
      !/^\[remote rejected\](?: \([^\r\n]*\))?$/.test(fate.summary)
    ) {
      return undefined
    }
    reasons.push(fate.summary)
  }
  return new PublicationRejected(updates, reasons, detail)
}

/**
 * MULTI, remotely: ONE atomic push with a lease per ref. Lease rejection keeps
 * its existing observation/journal contract; a complete explicit refusal is
 * PublicationRejected, while every ambiguous failure retains Git's detail.
 */
async function publishRemote(
  repo: string,
  updates: readonly RefUpdate[],
  remote: string,
  timeoutMs: number,
  baseEnv?: NodeJS.ProcessEnv,
): Promise<PublishResult> {
  const args = [
    "push",
    "--atomic",
    "--porcelain",
    ...updates.map(({ ref, expect }) => `--force-with-lease=${ref}:${expect}`),
    remote,
    ...updates.map(({ ref, oid }) => (oid === null ? `:${ref}` : `${oid}:${ref}`)),
  ]
  let result: GitResult
  try {
    result = await run(selectedGit(), durableGitArgs(repo, args), { baseEnv, timeoutMs })
  } catch (error) {
    throw remoteWriteOutcomeUnknown(updates, error)
  }
  const detail = `${result.stdout.toString("utf8")}\n${result.stderr.toString("utf8")}`.trim()
  const report = parsePushReport(result.stdout.toString("utf8"))
  const { fates } = report
  if (result.code !== 0) {
    const lostInReceivePack = remoteLostLeases(result.stderr.toString("utf8"))
    const porcelainLost = new Map(
      updates.flatMap(({ ref, expect }) => {
        const actual = porcelainLostLease(fates.get(ref)?.summary ?? "", ref, expect)
        return actual === undefined ? [] : [[ref, actual] as const]
      }),
    )
    const rejected = [...fates.values()].filter(({ flag }) => flag === "!")
    // A rival that moved a ref after the remote advertised it loses the lease
    // inside receive-pack: git names that ref on stderr and, being atomic,
    // rejects every row as "(atomic transaction failed)". Nothing landed.
    const atomicLeaseLoss =
      rejected.length > 0 &&
      rejected.every(
        ({ summary }) =>
          summary === "[remote rejected] (atomic transaction failed)" ||
          isStaleLease(summary) ||
          updates.some(({ ref }) => porcelainLost.has(ref) && fates.get(ref)?.summary === summary),
      )
    const stale = updates.filter(({ ref }) => {
      const fate = fates.get(ref)
      return (
        fate?.flag === "!" &&
        (isStaleLease(fate.summary) || porcelainLost.has(ref) || (atomicLeaseLoss && lostInReceivePack.has(ref)))
      )
    })
    if (stale.length === 0) {
      const rejected = rejectedPush(report, updates, detail)
      if (rejected !== undefined) throw rejected
      throw new Error(`git push failed (${result.code})${detail ? `: ${detail}` : ""}`)
    }
    const observed = await observeRemote(
      repo,
      remote,
      stale.map(({ ref }) => ref),
      timeoutMs,
      baseEnv,
    )
    for (const { ref } of stale) {
      const reported = porcelainLost.get(ref)
      if (reported !== undefined && observed(ref) !== reported) {
        throw new Error(
          `git push reported ${ref} at ${reported}, but a fresh remote read found ${observed(ref)}; cannot prove the rejected lease: ${detail}`,
        )
      }
    }
    const lost = stale.map(({ ref, expect }) => ({ ref, expect, observed: observed(ref) }))
    // Journaled before the Conflict is thrown (hh 25626); a journal failure rides on it as its cause, never instead.
    // Every offered ref is recorded, not only the lost ones: an atomic push may lose a companion's lease while the
    // receipt-bearing candidate sits on another ref (hh 33319). A metadata read failure rides in the record.
    const journalFailure = await journalLeaseRejection(
      repo,
      "publishRemote",
      remote,
      lost,
      await offeredWithReceipts(
        repo,
        updates.map(({ ref, oid }) => ({ ref, oid })),
        baseEnv,
      ),
    )
    const conflict = leaseConflict(lost)
    if (journalFailure === undefined) throw conflict
    throw new Conflict(conflict.message, { refs: conflict.refs, cause: journalFailure })
  }
  return {
    outcomes: updates.map(({ ref, oid }) => {
      const flag = fates.get(ref)?.flag
      if (oid === null) {
        if (flag === "-") return { ref, outcome: "deleted" as const }
        throw new Error(`git push succeeded without reporting ${ref} as deleted: ${detail}`)
      }
      if (flag === "=") return { ref, outcome: "unchanged" as const }
      if (flag === "*" || flag === " " || flag === "+") return { ref, outcome: "updated" as const }
      throw new Error(`git push succeeded without reporting ${ref} as updated or up to date: ${detail}`)
    }),
  }
}

/**
 * What the remote holds at these refs, read by ONE `ls-remote` after git refused
 * their leases, for the Conflict message only: "absent" for a missing ref. A read
 * that fails says so in the observed value; git's refusal stands either way.
 *
 * Caveat: the observed value is what the remote held when read, after the
 * refusal, so a fast rival can make it differ from the tip that caused the
 * refusal.
 */
async function observeRemote(
  repo: string,
  remote: string,
  refs: readonly string[],
  timeoutMs: number,
  baseEnv?: NodeJS.ProcessEnv,
): Promise<(ref: string) => string> {
  const result = await run(selectedGit(), durableGitArgs(repo, ["ls-remote", remote, ...refs]), { baseEnv, timeoutMs })
  if (result.code !== 0) {
    const reason = `unread: git ls-remote failed (${result.code}): ${result.stderr.toString("utf8").trim()}`
    return () => reason
  }
  const tips = new Map<string, string>()
  for (const line of result.stdout.toString("utf8").split("\n")) {
    const [oid, name] = line.split("\t")
    // A pattern also matches refs ending in it; keep only the exact names asked for.
    if (oid !== undefined && name !== undefined && refs.includes(name)) tips.set(name, oid)
  }
  return (ref) => tips.get(ref) ?? "absent"
}

function remoteWriteOutcomeUnknown(
  updates: readonly Pick<RefUpdate, "ref" | "expect">[],
  cause: unknown,
): RemoteWriteOutcomeUnknown {
  return new RemoteWriteOutcomeUnknown(updates, { cause })
}

/**
 * A {@link batchCheck}/{@link danglingRefs} runner that uses this backend's selected Git and environment and
 * keeps its timeout policy: a helper's own limit (default {@link DANGLING_REF_SCAN_TIMEOUT_MS}) never outlives
 * a shorter `localTimeoutMs`, and the absolute deadline still caps both inside {@link run}.
 */
function selectedGitRunner(baseEnv?: NodeJS.ProcessEnv) {
  return (args: readonly string[], options: RunGitOptions = {}) => {
    const localTimeoutMs = shellRuntime.getStore()?.localTimeoutMs
    return run(selectedGit(), args, {
      ...options,
      baseEnv,
      ...(localTimeoutMs === undefined
        ? {}
        : {
            timeoutMs: Math.min(options.timeoutMs ?? DANGLING_REF_SCAN_TIMEOUT_MS, localTimeoutMs),
          }),
    })
  }
}

async function diagnoseMissingObjectFetch(
  repo: string,
  remote: string,
  original: unknown,
  baseEnv?: NodeJS.ProcessEnv,
): Promise<never> {
  if (original instanceof AbsoluteDeadlineExpired) throw original
  const message = original instanceof Error ? original.message : String(original)
  if (!isMissingObjectFetchError(message)) throw original
  const invoke = selectedGitRunner(baseEnv)
  let dangling: readonly DanglingRef[]
  try {
    dangling = await danglingRefs(repo, { run: invoke })
  } catch (diagnosis) {
    if (diagnosis instanceof AbsoluteDeadlineExpired) throw diagnosis
    throw new AggregateError(
      [original, diagnosis],
      `${message}; dangling-ref diagnosis failed: ${diagnosis instanceof Error ? diagnosis.message : String(diagnosis)}`,
      { cause: original },
    )
  }
  if (dangling.length === 0) throw original

  const refs = dangling.map(({ ref }) => ref)
  let advertised: GitResult
  try {
    advertised = await invoke(["-C", repo, "ls-remote", "--refs", remote, ...refs], {
      timeoutMs: DANGLING_REF_SCAN_TIMEOUT_MS,
    })
    if (advertised.code !== 0) {
      throw commandFailure(repo, ["ls-remote", "--refs", remote, ...refs], advertised)
    }
  } catch (diagnosis) {
    if (diagnosis instanceof AbsoluteDeadlineExpired) throw diagnosis
    throw new AggregateError(
      [original, diagnosis],
      `${message}; dangling-ref remote diagnosis failed: ${diagnosis instanceof Error ? diagnosis.message : String(diagnosis)}`,
      { cause: original },
    )
  }
  const remoteTips = new Map<string, string>()
  try {
    for (const line of advertised.stdout.toString("utf8").split("\n")) {
      if (line === "") continue
      const tab = line.indexOf("\t")
      if (tab <= 0) throw new Error(`git ls-remote returned a malformed row: ${JSON.stringify(line)}`)
      const ref = line.slice(tab + 1)
      if (refs.includes(ref)) {
        remoteTips.set(ref, validateOid(line.slice(0, tab), "git ls-remote returned a malformed id"))
      }
    }
  } catch (diagnosis) {
    throw new AggregateError(
      [original, diagnosis],
      `${message}; dangling-ref remote diagnosis failed: ${diagnosis instanceof Error ? diagnosis.message : String(diagnosis)}`,
      { cause: original },
    )
  }
  const facts = dangling
    .map(({ ref, oid }) => `${ref} local=${oid} ${remote}=${remoteTips.get(ref) ?? "absent"} object missing locally`)
    .join("; ")
  const cure = dangling.map(({ ref, oid }) => `git update-ref -d ${ref} ${oid}`).join("; ")
  throw new Error(`${facts}\nCure: ${cure}, then fetch again`, { cause: original })
}

/**
 * gitomic's private tracking namespace for one remote: the remote NAME when it is
 * a plain name, else `url-` plus the URL in unpadded base64url, which is ref-safe
 * and reversible. It holds only gitomic's bookkeeping, never an application ref.
 */
export function fetchedNamespace(remote: string): string {
  const key =
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote) &&
    !remote.endsWith(".lock") &&
    !remote.endsWith(".") &&
    !remote.includes("..")
      ? remote
      : `url-${Buffer.from(remote, "utf8").toString("base64url")}`
  return `refs/gitomic/fetched/${key}/`
}

/**
 * gitomic's private ref for one application ref at one remote: what a fetch of `remote` writes, and
 * the only local name a chain read may weigh the remote's answer against. One producer, so a reader
 * never spells the namespace itself and the fetch and the check can never drift apart.
 */
function fetchedLocal(remote: string, ref: string): string {
  return `${fetchedNamespace(remote)}${ref.slice("refs/".length)}`
}

/**
 * The commit gitomic holds at its private ref for each of `refs` at `remote`, or `undefined` when that
 * ref is absent or does not peel to a commit this repository can read. It is the ONE predicate a remote
 * read asks before fetching — {@link GitomicBackend.fetchedTip} asks it for one ref, a batched named
 * fetch for many (hh 33504) — and it answers in one {@link batchCheck} however many refs it is asked
 * about, run through {@link selectedGitRunner} so a shorter `localTimeoutMs` still bounds it. A ref whose object was pruned, or that
 * names a blob or tree, answers `undefined`, which means "fetch".
 */
async function heldTips(
  repo: string,
  refs: readonly string[],
  remote: string,
  baseEnv?: NodeJS.ProcessEnv,
): Promise<ReadonlyMap<string, Oid | undefined>> {
  const answers = await batchCheck(
    repo,
    refs.map((ref) => `${fetchedLocal(remote, ref)}^{commit}`),
    { run: selectedGitRunner(baseEnv) },
  )
  return new Map(
    refs.map((ref, index) => {
      const answer = answers[index]
      if (answer === undefined) throw new Error(`git cat-file --batch-check gave no answer for held ref ${ref}`)
      return [ref, "missing" in answer ? undefined : answer.oid] as const
    }),
  )
}

const FETCH_RACE_ATTEMPTS = 3

// Small optional selections fit in one fetch. Larger selections verify against a listing.
const NAMED_FETCH_OBSERVATION_THRESHOLD = 256
// On 9,740 exact refs, 1,024 via stdin took 12.1 s at 154 MiB peak versus 34.6 s at 129 MiB for 256.
// Keep batches bounded: one historical 7,821-ref fetch peaked at 6,373 MiB (hh 33403).
const NAMED_FETCH_BATCH_SIZE = 1024

/**
 * How a fetch lost a race with a concurrent fetch in the same repository for refs in `namespace`:
 * "moved" when the other fetch already moved a ref (retry at once), "held" when it still holds a
 * ref's lock (wait for it first). Undefined when the failure is anything else.
 */
function lostFetchedRefRace(error: unknown, namespace: string): "moved" | "held" | undefined {
  const detail = error instanceof Error ? error.message : ""
  // A rival that moved, created or deleted the ref first all lost us the same race (@cto edf7bf44, 25850).
  const lost = parseRefLockFailures(detail).filter(({ reporter }) => /(?:^|: )error: $/.test(reporter))
  if (lost.length === 0 || !lost.every(({ ref }) => ref.startsWith(namespace))) return undefined
  return lost.some(({ form }) => form === "held") ? "held" : "moved"
}

const HELD_LOCK_FLOOR_MS = 25
const HELD_LOCK_SPREAD_MS = 75

/** Full-jitter wait from @bearly/pacing (25676) over the held-lock window: never above HELD_LOCK_FLOOR_MS + HELD_LOCK_SPREAD_MS. */
export function waitOutHeldFetchLockMs(random: RandomUnit = Math.random): number {
  return HELD_LOCK_FLOOR_MS + Math.floor(fullJitter(HELD_LOCK_SPREAD_MS, HELD_LOCK_SPREAD_MS, 0, random))
}

/**
 * A local publish waits these out, re-running its transaction, before it names a ref lock another live writer holds
 * (hh 28492). Sized from the rival it waits for: km's publisher pass adopting every item ref a cold kept copy lacks in
 * ONE `update-ref`, which holds its first ref's lock from prepare to its last rename — measured 2026-10-12 on a cold
 * copy of the live STATE origin at 3,096 refs: p50 582 ms, max 624 ms (@cto 474f2c8c). Geometric ×3 to a cap of at
 * least twice that max; git's own `core.filesRefLockTimeout` wait (100 ms) inside every attempt adds to the reach.
 * The hold grows with N (every landed write adds a ref): when the adoption's N doubles, measure again and resize; past
 * that the window is stale. Fixed, not jittered: one process waiting on its own rival needs no spread, and a test can
 * name the pauses.
 */
const PUBLISH_HELD_LOCK_PAUSES_MS = [50, 150, 450, 1350] as const

/** The one pause both held-lock retries await; neither can outlive its caller. */
function pauseFor(ms: number): Promise<void> {
  return new Promise((resolve) => {
    // raw-lifecycle-ok: the retry awaits this pause, so it cannot outlive its caller.
    setTimeout(resolve, ms)
  })
}

async function fetchOptionalNamedRefs(
  repo: string,
  named: readonly string[],
  remote: string,
  timeoutMs: number,
  baseEnv?: NodeJS.ProcessEnv,
  callerListed?: ReadonlyMap<string, Oid>,
): Promise<ReadonlyMap<string, Oid>> {
  for (let observation = 0; true; observation++) {
    // hh 42230: the caller's listing is the first observation; a restart always lists afresh.
    const listed =
      observation === 0 && callerListed !== undefined
        ? callerListed
        : await listRefs(repo, "refs/", remote, timeoutMs, baseEnv)
    const present = named.flatMap((ref) => {
      const oid = listed.get(ref)
      return oid === undefined ? [] : [{ ref, oid }]
    })
    const tips = new Map<string, Oid>()
    // A ref already held at exactly the tip this observation just listed is not fetched: the fetch could
    // bring nothing this read returns. The skip is decided against this listing only, by the same
    // predicate as fetchedTip, so a moved, first-seen or unreadable ref is still fetched (hh 33504).
    if (present.length === 0) return tips
    const privateTips = await listRefs(repo, fetchedNamespace(remote), undefined, timeoutMs, baseEnv)
    const candidates = present.filter(({ ref, oid }) => privateTips.get(fetchedLocal(remote, ref)) === oid)
    const held = await heldTips(
      repo,
      candidates.map(({ ref }) => ref),
      remote,
      baseEnv,
    )
    const skipped: { ref: string; oid: Oid }[] = []
    const wanted = present.filter(({ ref, oid }) => {
      if (held.get(ref) !== oid) return true
      tips.set(ref, oid)
      skipped.push({ ref, oid })
      return false
    })
    let moved: { ref: string; listed: Oid; fetched: Oid | "absent" } | undefined
    for (let offset = 0; offset < wanted.length; offset += NAMED_FETCH_BATCH_SIZE) {
      const batch = wanted.slice(offset, offset + NAMED_FETCH_BATCH_SIZE)
      let fetched: ReadonlyMap<string, Oid>
      try {
        // Exact names preserve the observed selection; never fetch a wider glob.
        fetched = await fetchRefs(
          repo,
          batch.map(({ ref }) => ref),
          remote,
          timeoutMs,
          baseEnv,
          "throw",
          batch.length > NAMED_FETCH_OBSERVATION_THRESHOLD,
        )
      } catch (error) {
        const missing =
          error instanceof Error
            ? /(?:^|: |\n)fatal: couldn't find remote ref ([^\r\n]+)$/u.exec(error.message)?.[1]
            : undefined
        const disappeared = batch.find(({ ref }) => ref === missing)
        if (disappeared === undefined) throw error
        moved = { ref: disappeared.ref, listed: disappeared.oid, fetched: "absent" }
        break
      }
      for (const { ref, oid: expected } of batch) {
        const actual = fetched.get(ref) ?? "absent"
        if (actual !== expected) {
          moved = { ref, listed: expected, fetched: actual }
          break
        }
        tips.set(ref, actual)
      }
      if (moved !== undefined) break
    }
    // A fetched ref proves its listed tip still stood when the fetch ran; a skipped ref was never asked.
    // One more listing after the fetches gives the skipped refs that same proof, so a ref that moves right
    // after the first listing restarts the observation as it did before the skip (hh 33504, queue-core-up
    // fetch-ref-race). One listing process, however many refs were skipped.
    if (moved === undefined && skipped.length > 0) {
      const confirmed = await listRefs(repo, "refs/", remote, timeoutMs, baseEnv)
      for (const { ref, oid } of skipped) {
        const actual = confirmed.get(ref) ?? "absent"
        if (actual !== oid) {
          moved = { ref, listed: oid, fetched: actual }
          break
        }
      }
    }
    if (moved === undefined) return new Map([...tips].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    if (observation === 1) {
      throw new Conflict(
        `git fetch remote ${remote} moved twice while observing ${moved.ref}: listed ${moved.listed}, fetched ${moved.fetched}; retry the fetch`,
        { refs: [moved.ref] },
      )
    }
  }
}

/**
 * One observation of every ref under a prefix, or exactly the named refs, into
 * {@link fetchedNamespace}. Large optional named selections use one listing and
 * bounded fetches, verifying each reported id against that listing. A moved or
 * vanished ref restarts the whole observation once. Other selections use one
 * process. Prefix mode prunes only the private namespace. Missing named refs
 * throw unless `absent` is "omit".
 */
async function fetchRefs(
  repo: string,
  refs: string | readonly string[],
  remote: string,
  timeoutMs: number,
  baseEnv?: NodeJS.ProcessEnv,
  absent: "throw" | "omit" = "throw",
  listedBatchOnStdin = false,
  callerListed?: ReadonlyMap<string, Oid>,
): Promise<ReadonlyMap<string, Oid>> {
  const namespace = fetchedNamespace(remote)
  const local = (ref: string) => fetchedLocal(remote, ref)
  const prefix = typeof refs === "string" ? refs : undefined
  const named = typeof refs === "string" ? [] : [...refs]
  if (prefix !== undefined && !prefix.startsWith("refs/")) {
    throw new TypeError(`fetchRefs prefix must start with refs/: ${JSON.stringify(prefix)}`)
  }
  if (prefix === undefined) {
    if (named.length === 0) throw new TypeError("fetchRefs needs a prefix or at least one ref")
    for (const ref of named) {
      if (typeof ref !== "string" || !ref.startsWith("refs/")) {
        throw new TypeError(`fetchRefs ref must be a full refs/ name: ${JSON.stringify(ref)}`)
      }
    }
    if (new Set(named).size !== named.length) throw new TypeError("fetchRefs names a ref more than once")
  }
  if (prefix === undefined && absent === "omit" && named.length > NAMED_FETCH_OBSERVATION_THRESHOLD) {
    return fetchOptionalNamedRefs(repo, named, remote, timeoutMs, baseEnv, callerListed)
  }
  // `prefix*` rather than `prefix/*`, so a ref named exactly `prefix` is included,
  // as listRefs includes it; the result is filtered by the same prefix rule.
  // A named ref that may not exist is fetched as the pattern `ref*`, which git matches to nothing without an
  // error; the result is then filtered back to the exact names, so an over-match lands only in the namespace.
  const refspecs =
    prefix === undefined
      ? named.map((ref) => (absent === "omit" ? `+${ref}*:${local(ref)}*` : `+${ref}:${local(ref)}`))
      : [`+${prefix}*:${local(prefix)}*`]
  const input = listedBatchOnStdin ? `${refspecs.join("\n")}\n` : undefined
  const fetchArgs = [
    "fetch",
    "--verbose",
    "--porcelain",
    "--no-tags",
    "--no-write-fetch-head",
    "--refmap=",
    ...(prefix === undefined ? [] : ["--prune"]),
    ...(input === undefined ? [] : ["--stdin"]),
    remote,
    ...(input === undefined ? refspecs : []),
  ]
  let output: Buffer | undefined
  for (let attempt = 1; output === undefined; attempt++) {
    try {
      output = await git(repo, fetchArgs, { baseEnv, timeoutMs, ...(input === undefined ? {} : { input }) })
    } catch (error) {
      if (error instanceof AbsoluteDeadlineExpired) throw error
      // Another fetch in this repository moved or held one of our private
      // fetched refs between this fetch's read and its lock. The namespace is
      // only a cache of remote tips, so fetching again reads them afresh.
      const race = lostFetchedRefRace(error, namespace)
      if (race !== undefined && attempt < FETCH_RACE_ATTEMPTS) {
        if (race === "held") await pauseFor(waitOutHeldFetchLockMs())
        continue
      }
      if (race !== undefined) {
        throw new Error(
          `git fetch lost the race for its fetched refs to another fetch in ${repo} ${attempt} times in a row; ` +
            `the last attempt failed with: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        )
      }
      await diagnoseMissingObjectFetch(repo, remote, error, baseEnv)
      throw error
    }
  }
  const tips = new Map<string, Oid>()
  for (const line of decodeUtf8(output, "git fetch --porcelain").split("\n")) {
    if (line === "") continue
    // `<flag> <old> <new> <local ref>`; the flag is one character and may be a space.
    const flag = line[0]
    const [, next, localRef] = line.slice(2).split(" ")
    if (localRef === undefined || !localRef.startsWith(namespace)) {
      throw new Error(`git fetch --porcelain returned an unexpected line: ${JSON.stringify(line)}`)
    }
    if (flag === "-") continue
    if (flag === "!") throw new Error(`git fetch rejected ${localRef}: ${line}`)
    tips.set(`refs/${localRef.slice(namespace.length)}`, validateOid(next, "git fetch returned a malformed id"))
  }
  if (absent === "throw") {
    for (const ref of named) {
      if (!tips.has(ref)) throw new Error(`git fetch did not report ${ref} from ${remote}`)
    }
  }
  const exact = new Set(named)
  const matching = [...tips].filter(([ref]) => (prefix === undefined ? exact.has(ref) : refUnderPrefix(ref, prefix)))
  return new Map(matching.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

export function isRemoteCompareAndSwapRejection(detail: string): boolean {
  return detail.split("\n").some((line) => {
    const [flag, , summary] = line.split("\t")
    return (
      flag === "!" &&
      (summary === "[rejected] (stale info)" || summary === "[remote rejected] (incorrect old value provided)")
    )
  })
}
