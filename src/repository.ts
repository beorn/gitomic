import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { GitTimeout } from "./errors.ts"
import { syncDirectory } from "./durable.ts"
import { sweepAbandonedPackTemporaries } from "./pack-temporaries.ts"
import { runGit } from "./shell.ts"
import { safeRemoveSync } from "removely"

/** One owned object repository shared by existing Store and Reader handles. */
export interface OpenedRemoteRepository extends Disposable {
  /** Runtime storage for the source, never a durable repository identity. */
  readonly repo: string
  readonly remote: "origin"
}

/** Options for {@link openRemoteRepository}. */
export interface OpenRemoteRepositoryOptions {
  /**
   * Keep one bare repository per source under this directory, named by the
   * SHA-256 of the source, and reuse it on every later open instead of cloning
   * again. Without it, each open makes a temporary clone that disposal removes.
   */
  readonly cacheDir?: string
  /**
   * A local repository whose objects build the repository, so building does not
   * contact the source. The source becomes its `origin`; the first Store or
   * Reader refresh fetches whatever the seed lacks.
   */
  readonly seed?: string
  /** Limit for building the repository, in milliseconds. Defaults to 120 000. */
  readonly timeoutMs?: number
}

/** The default limit for building a repository by clone. */
export const DEFAULT_OPEN_TIMEOUT_MS = 120_000

/**
 * Open a native Git source in an isolated bare repository. Even a filesystem
 * source is cloned: calling this function explicitly requests a remote. Keep the
 * owner alive until every Store/Reader using it is finished. Local caller-owned
 * repositories continue to use open/openReader directly.
 *
 * The build is asynchronous and bounded: past `timeoutMs` the clone's whole
 * process group is stopped, its directory is removed, and the open rejects with
 * {@link GitTimeout}.
 */
export async function openRemoteRepository(
  source: string,
  options: OpenRemoteRepositoryOptions = {},
): Promise<OpenedRemoteRepository> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("timeoutMs must be a positive number of milliseconds")
  }
  if (options.cacheDir === undefined) return openTemporary(source, options.seed, timeoutMs)
  return openKept(source, resolve(options.cacheDir), options.seed, timeoutMs)
}

async function openTemporary(
  source: string,
  seed: string | undefined,
  timeoutMs: number,
): Promise<OpenedRemoteRepository> {
  let parent: string
  try {
    const directory = tmpdir()
    const namespace = pidNamespace()
    // A process killed before disposal leaves its clone behind (hh 34908: 205 of them, 116 GiB): every
    // temporary open first removes the clones whose process is gone, as openKept does for its builds.
    if (namespace !== undefined) sweepAbandonedTemporaries(directory, namespace)
    const prefix = namespace === undefined ? TEMPORARY_PREFIX : `${TEMPORARY_PREFIX}${namespace}-${process.pid}-`
    parent = fs.mkdtempSync(join(directory, prefix))
  } catch (error) {
    throw new Error(`${JSON.stringify(source)}: cannot allocate temporary Git repository: ${String(error)}`, {
      cause: error,
    })
  }
  const repo = join(parent, "repo.git")
  try {
    await build(source, repo, seed, timeoutMs)
    // Until the next temporary open removes a killed process's clone, it never starts a background gc on
    // storage nobody owns any more.
    await gitOrThrow(source, ["--git-dir", repo, "config", "gc.auto", "0"], timeoutMs)
  } catch (failure) {
    removeFailedBuild(source, parent, failure)
    throw failure
  }
  let disposed = false
  return {
    repo,
    remote: "origin",
    [Symbol.dispose]() {
      if (disposed) return
      fs.rmSync(parent, { recursive: true, force: true })
      disposed = true
    },
  }
}

/** The local absolute path a source names, or `undefined` for any other kind of source. */
function localPath(source: string): string | undefined {
  let path = source
  if (source.startsWith("file://")) {
    try {
      const url = new URL(source)
      if (url.host !== "" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
        return undefined
      path = fileURLToPath(url)
    } catch {
      // silent-fallback-allow: a malformed file:// URL names no local path; callers treat it as any other source.
      return undefined
    }
  }
  return path.startsWith("/") ? resolve(path) : undefined
}

/** The realpath of the longest part of `path` that exists, with the rest appended. */
function realpathPrefix(path: string): string {
  const rest: string[] = []
  for (let current = path; ; current = dirname(current)) {
    try {
      return join(fs.realpathSync(current), ...rest.reverse())
    } catch {
      if (dirname(current) === current) return path
      rest.push(basename(current))
    }
  }
}

/** The one cache key for a source: the {@link realpathPrefix} of a local path, else the string exactly as given. */
function cacheKey(source: string): string {
  const path = localPath(source)
  return path === undefined ? source : realpathPrefix(path)
}

/** The directory name a source string hashes to exactly as given. */
function rawKeptRepositoryName(source: string): string {
  return `${createHash("sha256").update(source).digest("hex")}.git`
}

/**
 * The directory name of the kept repository for `source`: the SHA-256 of its one cache key ({@link cacheKey}), plus
 * `.git`. Exported so a reader that must recognise a kept copy, such as hh's backup selection (hh 34539), derives it
 * from this one rule instead of a copy of it.
 */
export function keptRepositoryName(source: string): string {
  return rawKeptRepositoryName(cacheKey(source))
}

/**
 * The directory of `source`'s kept copy under `cacheDir` as it sits now: the key-named copy when it exists, else the
 * raw-named copy a maintainer still holds, else the key name the next build would use. Reads only: it renames nothing
 * and builds nothing, so a reader that must name the store asks this rather than deriving the key alone.
 */
export function keptCopyPath(cacheDir: string, source: string): string {
  const keyed = join(cacheDir, keptRepositoryName(source))
  if (fs.existsSync(keyed)) return keyed
  const raw = join(cacheDir, rawKeptRepositoryName(source))
  return fs.existsSync(raw) ? raw : keyed
}

/**
 * The copy to open: the one under the key, a raw-named copy renamed to it, or a busy raw-named copy used in place.
 * A copy a maintainer holds keeps its name and is said on stderr, so the open never builds a second copy beside it.
 */
function keptCopyDir(cacheDir: string, source: string, repo: string): string {
  const legacy = join(cacheDir, rawKeptRepositoryName(source))
  if (legacy === repo || fs.existsSync(repo) || !fs.existsSync(legacy)) return repo
  if (copyIsBusy(legacy)) {
    process.stderr.write(`gitomic: using ${legacy} in place: a maintainer holds it\n`)
    return legacy
  }
  try {
    fs.renameSync(legacy, repo)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  return repo
}

/**
 * The kept repository for `source` under `cacheDir`. It is built at most once,
 * in a sibling directory named for this process, then renamed into place; an
 * open that loses that race drops its own build and uses the winner's. Builds
 * left by processes that no longer exist are removed by the next open.
 */
async function openKept(
  source: string,
  cacheDir: string,
  seed: string | undefined,
  timeoutMs: number,
): Promise<OpenedRemoteRepository> {
  const repo = keptCopyDir(cacheDir, source, join(cacheDir, keptRepositoryName(source)))
  const firstCreatedDirectory = fs.mkdirSync(cacheDir, { recursive: true })
  sweepAbandonedBuilds(cacheDir)
  if (!fs.existsSync(repo)) {
    const building = join(cacheDir, `.tmp-${process.pid}-${randomUUID()}.git`)
    try {
      await build(source, building, seed, timeoutMs)
      // Publish a ready shared store: first openers must not race to write its config after the rename.
      await guardKeptStore(source, building, timeoutMs)
    } catch (failure) {
      removeFailedBuild(source, building, failure)
      throw failure
    }
    try {
      fs.renameSync(building, repo)
    } catch (error) {
      if (!fs.existsSync(repo)) {
        const failure = new Error(`${JSON.stringify(source)}: cannot place the kept repository at ${repo}`, {
          cause: error,
        })
        removeFailedBuild(source, building, failure)
        throw failure
      }
      // Another open placed it first; this build is redundant.
      fs.rmSync(building, { recursive: true, force: true })
    }
    if (process.platform === "linux") {
      await syncDirectory(fs.promises, repo)
      let directory = cacheDir
      const lastDirectory = firstCreatedDirectory === undefined ? cacheDir : dirname(firstCreatedDirectory)
      for (;;) {
        await syncDirectory(fs.promises, directory)
        if (directory === lastDirectory) break
        directory = dirname(directory)
      }
    }
  }
  await assertKeptOrigin(source, repo, timeoutMs)
  await guardKeptStore(source, repo, timeoutMs)
  sweepAbandonedPackTemporaries(repo)
  return {
    repo,
    remote: "origin",
    [Symbol.dispose]() {
      // The kept repository outlives every owner by design.
    },
  }
}

/**
 * The guards every shared object store carries (hh #25050, #27167): `gc.auto=0` stops any git command starting an
 * automatic gc, `gc.pruneExpire=never` keeps an object only another ref might reach, and `maintenance.auto=false`
 * stops `git maintenance` running on its own after a command. A kept remote is shared across live processes and
 * "outlives every owner by design", so it is exactly the storage these guards exist for — the temporary clone
 * beside it already set `gc.auto=0` (openTemporary), and only the kept one was left open (hh #27525). Reads the
 * store's OWN config once and writes only a value that differs, so a guarded remote costs one git call on later
 * opens.
 *
 * `fetch.unpackLimit=1` makes every fetch land as one pack, which the unindexed-pack rule then maintains.
 *
 * gc stays off here; maintenance belongs to the owner: km daemon on the kept copy, state-authority-pack on origin
 * (hh 28530). Both call `maintainStore` (maintain-store.ts): a non-pruning commit-graph write and pack-refs,
 * without which every fetch and push parses one commit per ref.
 */
const KEPT_STORE_GC_GUARDS = [
  ["gc.auto", "0"],
  ["gc.pruneExpire", "never"],
  ["maintenance.auto", "false"],
  ["fetch.unpackLimit", "1"],
] as const

async function guardKeptStore(source: string, repo: string, timeoutMs: number): Promise<void> {
  const current = await readKeptGuards(source, repo, timeoutMs)
  for (const [key, value] of KEPT_STORE_GC_GUARDS) {
    if (current.get(key.toLowerCase()) === value) continue
    try {
      await gitOrThrow(source, ["--git-dir", repo, "config", key, value], timeoutMs)
    } catch (failure) {
      // The kept remote is shared by live processes, so two first opens after deploy can race on config.lock and
      // the loser's write exits non-zero for an operation another opener has already completed (hh #27525 REVISE,
      // @cto). Re-read ONCE: if the store now carries the guard, the race was redundant, not a failure.
      const reread = await readKeptGuards(source, repo, timeoutMs)
      if (reread.get(key.toLowerCase()) === value) continue
      throw failure
    }
  }
}

/**
 * The store's OWN config, never the system or global files. `git config --list` merges all three scopes, so a
 * `gc.auto=0` in ~/.gitconfig would satisfy the check and the kept store would never be written (hh #27525 REVISE,
 * @cto) — a guard inherited by accident is not carried by the store and disappears when that file changes.
 */
async function readKeptGuards(source: string, repo: string, timeoutMs: number): Promise<Map<string, string>> {
  const listed = await gitOrThrow(source, ["--git-dir", repo, "config", "--local", "--list"], timeoutMs)
  const current = new Map<string, string>()
  for (const line of listed.split("\n")) {
    const separator = line.indexOf("=")
    if (separator > 0) current.set(line.slice(0, separator).trim().toLowerCase(), line.slice(separator + 1))
  }
  return current
}

async function build(source: string, repo: string, seed: string | undefined, timeoutMs: number): Promise<void> {
  if (seed === undefined) {
    await gitOrThrow(source, ["clone", "--bare", "--no-local", "--", source, repo], timeoutMs)
    return
  }
  await gitOrThrow(source, ["clone", "--bare", "--local", "--", seed, repo], timeoutMs)
  await gitOrThrow(source, ["--git-dir", repo, "remote", "set-url", "origin", source], timeoutMs)
}

async function gitOrThrow(source: string, args: readonly string[], timeoutMs: number): Promise<string> {
  const result = await runGit(args, { timeoutMs })
  if (result.code !== 0) {
    const subcommand = args[0] === "--git-dir" ? args[2] : args[0]
    const detail = result.stderr.toString("utf8").trim()
    throw new Error(
      `${JSON.stringify(source)}: git ${subcommand ?? "command"} failed (exit ${result.code})${detail ? `: ${detail}` : ""}`,
    )
  }
  return result.stdout.toString("utf8").trim()
}

async function assertKeptOrigin(source: string, repo: string, timeoutMs: number): Promise<void> {
  const bare = await runGit(["--git-dir", repo, "rev-parse", "--is-bare-repository"], { timeoutMs })
  if (bare.code !== 0 || bare.stdout.toString("utf8").trim() !== "true") {
    throw new Error(
      `${JSON.stringify(source)}: ${repo} is not a bare Git repository; remove it or choose another cacheDir`,
    )
  }
  const origin = await runGit(["--git-dir", repo, "config", "--get", "remote.origin.url"], { timeoutMs })
  const recorded = origin.stdout.toString("utf8").trim()
  if (origin.code !== 0 || cacheKey(recorded) !== cacheKey(source)) {
    throw new Error(
      `${JSON.stringify(source)}: the kept repository ${repo} records origin ${JSON.stringify(recorded)}; ` +
        "remove it or choose another cacheDir",
    )
  }
}

/** Remove builds whose process no longer exists; a live process's build is left alone. */
function sweepAbandonedBuilds(cacheDir: string): void {
  for (const entry of fs.readdirSync(cacheDir)) {
    const match = /^\.tmp-(\d+)-.+\.git$/.exec(entry)
    if (match === null) continue
    const pid = Number(match[1])
    if (pid === process.pid || processExists(pid)) continue
    fs.rmSync(join(cacheDir, entry), { recursive: true, force: true })
  }
}

/** How many copies one sweep inspects, so a URL open never stalls on a large cache. */
export const KEPT_COPY_SWEEP_LIMIT = 16

/** Each copy's commit proof stops after this; a copy past it is kept. */
export const KEPT_COPY_SWEEP_PROOF_TIMEOUT_MS = 30_000

const KEPT_REPOSITORY_NAME = /^[0-9a-f]{64}\.git$/u
const LEASE_REJECTIONS_JOURNAL = /^lease-rejections\..*\.jsonl$/u
/** Written under a kept copy's own `gitomic/`, beside its journals, once a sweep has decided not to remove it. */
const UNPUBLISHED_COMMITS = "unpublished-commits"
const UNPROVEN_COMMITS = "sweep-unproven"

/** A kept copy a maintainer may still be using: a sweep verdict, a lease-rejections journal, or a lock file. */
function copyIsBusy(repo: string): boolean {
  const annotations = join(repo, "gitomic")
  if (fs.existsSync(join(annotations, UNPUBLISHED_COMMITS)) || fs.existsSync(join(annotations, UNPROVEN_COMMITS)))
    return true
  if (holdsLeaseRejections(annotations)) return true
  return KEPT_COPY_LOCKS.some((lock) => fs.existsSync(join(repo, lock)))
}

/** Remove kept copies whose `file://` source folder no longer exists, when each holds no unpublished commit. */
export async function sweepDeadKeptCopies(cacheDir: string, report: (line: string) => void): Promise<void> {
  let entries: string[]
  try {
    entries = fs.readdirSync(cacheDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return // the cache directory is gone: nothing to sweep
    throw error
  }
  let removed = 0
  let duplicates = 0
  let inspected = 0
  for (const entry of entries) {
    if (!KEPT_REPOSITORY_NAME.test(entry)) continue
    if (inspected >= KEPT_COPY_SWEEP_LIMIT) break
    inspected += 1
    const repo = join(cacheDir, entry)
    const source = readKeptOriginUrl(repo)
    if (source === undefined) continue
    // A copy named for anything but its one cache key is removed, so the next open reseeds it under the key; one a
    // maintainer holds is left alone. Only a source that resolves completely is judged: a gone one belongs to the
    // dead-source branch below.
    const path = localPath(source)
    let resolved: string | undefined
    if (path !== undefined) {
      try {
        resolved = fs.realpathSync(path)
      } catch {
        resolved = undefined
      }
    }
    const canonical = resolved === undefined ? repo : join(cacheDir, rawKeptRepositoryName(resolved))
    if (canonical !== repo) {
      if (copyIsBusy(repo)) continue
      try {
        safeRemoveSync(repo, { within: cacheDir, allowedRoots: [cacheDir], allowMissing: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        continue // another sweep removed it first
      }
      duplicates += 1
      continue
    }
    if (!source.startsWith("file://")) continue
    let folder: string
    try {
      folder = fileURLToPath(source)
    } catch {
      continue // not a URL fileURLToPath can name: this sweep cannot prove the folder gone, so it touches nothing
    }
    if (fs.existsSync(folder)) continue
    const annotations = join(repo, "gitomic")
    if (copyIsBusy(repo)) continue
    const proof = await unreachableCommits(repo)
    if ("problem" in proof) {
      annotate(annotations, UNPROVEN_COMMITS, proof.problem)
      report(
        `gitomic: kept copy ${repo} left in place: its source ${folder} is gone, and the commit proof failed: ${proof.problem}\n`,
      )
      continue
    }
    if (proof.commits > 0) {
      annotate(
        annotations,
        UNPUBLISHED_COMMITS,
        `${proof.commits} commit${proof.commits === 1 ? "" : "s"} reachable from no ref`,
      )
      report(
        `gitomic: kept copy ${repo} left in place: its source ${folder} is gone but the copy holds ` +
          `${proof.commits} unpublished commit${proof.commits === 1 ? "" : "s"}\n`,
      )
      continue
    }
    try {
      safeRemoveSync(repo, { within: cacheDir, allowedRoots: [cacheDir], allowMissing: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue // another sweep removed it first
      throw error
    }
    removed += 1
  }
  if (removed > 0) {
    report(`gitomic: removed ${removed} kept cop${removed === 1 ? "y" : "ies"} whose file:// source folder is gone\n`)
  }
  if (duplicates > 0) {
    report(
      `gitomic: removed ${duplicates} duplicate kept cop${duplicates === 1 ? "y" : "ies"} of a repository kept under ` +
        `its one cache key\n`,
    )
  }
}

/** Lock files a maintainer holds while it runs; a copy with one is in use and left alone. */
const KEPT_COPY_LOCKS = [
  "config.lock",
  "packed-refs.lock",
  join("objects", "pack", "multi-pack-index.lock"),
  join("objects", "info", "commit-graphs", "commit-graph-chain.lock"),
] as const

/** The origin a kept copy records, read from its own config without a git process. */
function readKeptOriginUrl(repo: string): string | undefined {
  let text: string
  try {
    text = fs.readFileSync(join(repo, "config"), "utf8")
  } catch {
    // silent-fallback-allow: an unreadable config answers "cannot judge", and the caller's only use is to keep the copy.
    return undefined
  }
  let inOrigin = false
  for (const raw of text.split("\n")) {
    const line = raw.trim()
    if (line.startsWith("[")) {
      inOrigin = /^\[remote\s+"origin"\]$/iu.test(line)
      continue
    }
    if (!inOrigin) continue
    const match = /^url\s*=\s*(.*)$/iu.exec(line)
    if (match?.[1] !== undefined) return match[1].trim()
  }
  return undefined
}

/** Whether the copy holds a `lease-rejections` journal; an unlistable one counts as held. */
function holdsLeaseRejections(annotations: string): boolean {
  let names: string[]
  try {
    names = fs.readdirSync(annotations)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    return true // silent-fallback-allow: a journal that cannot be listed is treated as present, so the copy is kept.
  }
  return names.some((name) => LEASE_REJECTIONS_JOURNAL.test(name))
}

/** Record a sweep decision under the copy's `gitomic/`, so the proof is not paid twice. */
function annotate(annotations: string, name: string, detail: string): void {
  fs.mkdirSync(annotations, { recursive: true })
  fs.writeFileSync(join(annotations, name), `${detail}\n`)
}

/** The commits no ref reaches: every commit object, against the commits `rev-list --all` reaches. */
async function unreachableCommits(repo: string): Promise<{ commits: number } | { problem: string }> {
  let all
  try {
    all = await runGit(
      ["--git-dir", repo, "cat-file", "--batch-all-objects", "--unordered", "--batch-check=%(objecttype)"],
      { timeoutMs: KEPT_COPY_SWEEP_PROOF_TIMEOUT_MS },
    )
  } catch (error) {
    if (error instanceof GitTimeout)
      return {
        problem: `git cat-file --batch-all-objects did not finish within ${KEPT_COPY_SWEEP_PROOF_TIMEOUT_MS} ms`,
      }
    throw error
  }
  if (all.code !== 0) return { problem: `git cat-file --batch-all-objects exited ${all.code}` }
  const commits = all.stdout
    .toString("utf8")
    .split("\n")
    .filter((line) => line === "commit").length
  let reachable
  try {
    reachable = await runGit(["--git-dir", repo, "rev-list", "--all", "--count"], {
      timeoutMs: KEPT_COPY_SWEEP_PROOF_TIMEOUT_MS,
    })
  } catch (error) {
    if (error instanceof GitTimeout)
      return { problem: `git rev-list --all --count did not finish within ${KEPT_COPY_SWEEP_PROOF_TIMEOUT_MS} ms` }
    throw error
  }
  if (reachable.code !== 0) return { problem: `git rev-list --all --count exited ${reachable.code}` }
  const printed = reachable.stdout.toString("utf8").trim()
  const count = Number(printed)
  if (!/^\d+$/u.test(printed) || !Number.isSafeInteger(count)) {
    return { problem: `git rev-list --all --count printed ${JSON.stringify(printed)}` }
  }
  if (commits < count) return { problem: `${commits} commit objects but ${count} reachable commits` }
  return { commits: commits - count }
}

/**
 * A temporary clone is `<tmpdir>/gitomic-remote-<pid namespace>-<pid>-XXXXXX`: the name says which process
 * owns it, so a later open can tell an abandoned clone from a live one.
 */
const TEMPORARY_PREFIX = "gitomic-remote-"
const TEMPORARY_NAME = /^gitomic-remote-(host|\d+)-(\d+)-[A-Za-z0-9]{6}$/

/**
 * This process's pid namespace: "host" off Linux, which has none, else the namespace's inode. A pid means
 * nothing outside its namespace, so a clone is judged only by an open in the same one. Undefined where the
 * namespace cannot be read (a sandbox hiding /proc): that process neither names its clone by pid nor sweeps.
 */
function pidNamespace(): string | undefined {
  if (process.platform !== "linux") return "host"
  let link: string
  try {
    link = fs.readlinkSync("/proc/self/ns/pid")
  } catch (error) {
    // delete-fallback-allow: an unreadable namespace answers undefined, and undefined skips the sweep entirely, so a failed read can only shrink what is deleted (to nothing), never widen it.
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "EACCES" || code === "EPERM") return undefined
    throw error
  }
  const match = /^pid:\[(\d+)\]$/.exec(link)
  if (match === null) throw new Error(`/proc/self/ns/pid reads ${JSON.stringify(link)}, not pid:[<inode>]`)
  return match[1]
}

/**
 * Remove every temporary clone in `directory` this user made from `namespace` whose process no longer exists.
 * Kept: this process's, a live process's, another namespace's or user's, a name without an owner, and anything
 * that is not a directory.
 */
function sweepAbandonedTemporaries(directory: string, namespace: string): void {
  const uid = process.getuid?.()
  for (const entry of fs.readdirSync(directory)) {
    const match = TEMPORARY_NAME.exec(entry)
    if (match === null || match[1] !== namespace) continue
    const pid = Number(match[2])
    if (pid === process.pid || processExists(pid)) continue
    const path = join(directory, entry)
    let stat: fs.Stats
    try {
      stat = fs.lstatSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue // another open removed it first
      throw error
    }
    if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) continue
    fs.rmSync(path, { recursive: true, force: true })
  }
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Remove a failed build's directory; a cleanup failure is reported together with the failure it followed. */
function removeFailedBuild(source: string, directory: string, failure: unknown): void {
  try {
    fs.rmSync(directory, { recursive: true, force: true })
  } catch (cleanupError) {
    throw new AggregateError(
      [failure, cleanupError],
      `${JSON.stringify(source)}: ${failure instanceof GitTimeout ? "bounded clone" : "clone"} and cleanup of ${directory} failed`,
    )
  }
}
