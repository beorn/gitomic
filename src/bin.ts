#!/usr/bin/env bun
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { dirname, isAbsolute, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { routeConsoleToStreams, runCliProcess } from "@bearly/cli-process"

import type { CheckoutLock } from "./checkout-lock.js"
import { type Address, parseAddress } from "./address.ts"
import { assertTrailers, identProblem, validateOid } from "./git-object.ts"
import {
  apply,
  CANDIDATE_CONFIG,
  CandidateRefused,
  EditDoesNotApply,
  PublicationUnknown,
  RelativeOnlyEditRefused,
  keptStoreMaintenanceReason,
  maintainStore,
  matchGlob,
  open,
  openReader,
  openRemoteRepository,
  projectCheckoutWithSetAside,
  projectRemoteFirstFastForward,
  readPublishDeclaration,
  readRepositoryDeclaration,
  repositoryCandidate,
  resolveGitAuthor,
  trustDeclaration,
  runGit,
  synchronizeCheckoutToCommit,
  worktreeDirtyPaths,
  type CheckoutSyncOutcome,
  type Committed,
  type CommitMeta,
  type Edit,
  type GitomicBackend,
  type Ident,
  type Oid,
  type OpenOptions,
  type Reader,
  type RemoteFirstProjectionOutcome,
  type Snapshot,
  type StoreMaintenance,
  type Trailer,
} from "./index.ts"
import { putPrecondition, readTextFile } from "./checkout-edits.ts"
import { WholeFileReplaceError } from "./edits.ts"
import { sweepDeadKeptCopies } from "./repository.ts"
import { inKeptSession } from "./shell.ts"
import { decodeUtf8 } from "./utf8.ts"
import { invalidTreePathReason, isPublicPath } from "./path.ts"

/**
 * `gitomic` — the file-level door: read and write a Git ref by address, with
 * no checkout, from anywhere. See README.md for the library this fronts.
 *
 * Grammar: `gitomic <verb> <repo>#<ref> [args] [flags]`. The address is
 * `parseAddress`'s `<repo>#<ref>` (ref defaults to `main` with no `#`). QUOTE
 * the address in the shell — `gitomic read 'repo#main' path`, never
 * unquoted: `#` is a glob operator under zsh's `extended_glob`, and `?` (a
 * legal ref character) is a glob operator in every POSIX shell.
 *
 * Read verbs (openReader, an immutable snapshot pinned at `--at` or the tip):
 * - `read <addr> <path> [--at <oid>]` — print the path's exact content to stdout.
 * - `ls <addr> [<prefix-or-glob>] [--at <oid>]` — print matching paths, one per line.
 * - `grep <addr> [--at <oid>] <pattern> [<glob>]` — print `path:line` for every
 *   line in every matching path whose content matches the (JS) regex `pattern`.
 *   A path that is not valid UTF-8 is skipped with a note on stderr rather than
 *   failing the whole scan.
 * - `log <addr> [<glob>] [--at <oid>] [-n <count>] [--json]` — newest-first
 *   first-parent history, default 50 commits, maximum 1024. A glob counts
 *   matching commits, not inspected commits; it may read 1024 metadata objects
 *   even when an early commit matches. An insufficient bounded scan fails.
 * - `diff <addr> --base <oid> [--at <oid>] [<glob>] [--json]` — sorted blob
 *   identity changes, not text, rename or mode-only changes. `--at` defaults
 *   to one pinned tip. Both history commands buffer output until success.
 *
 * - `origin --repo <path>`: print the repository configured `origin` URL and
 *   one newline, then exit. `--repo` is required and explicit: no
 *   current-directory inference, no alternate-remote selection, no
 *   GitHub-replica fallback, nothing written. A missing, empty, unreadable or
 *   invalid repository/origin refuses (exit 1) with a diagnostic.
 *
 * Write verbs (open + apply, one commit per invocation). Every `--expect`
 * or clause anchor is the git BLOB oid `ls`/a prior write's own commit
 * reports, never a raw hash of the file's bytes. `put`, `put-bytes`, `rm`,
 * and `mv` MUST carry an explicit anchor (`--base <oid>`, `--expect`, or
 * `--create` for `put`/`put-bytes`) so an unanchored write can never silently
 * overwrite intervening commits at the live tip:
 * - `write <addr> -m <message> [--base <oid>] [--writer <label>] [--json] [--expect <path>=<oid>]...
 *   [--create <path>]... <path>=<file>...` — one `put` edit per `<path>=<file>` pair.
 * - `rm <addr> -m <message> [--base <oid>] [--writer <label>] [--json] [--expect <path>=<oid>]... <path>...`
 * - `mv <addr> -m <message> [--base <oid>] [--expect <oid>] [--writer <label>] [--json] <from> <to>`
 * - `apply <addr> -m <message> [--writer <label>] [--base <oid>] [--json] <clause>...`
 *   — the general multi-edit verb: one `Edit` per clause, built in the order
 *   given and landed as ONE all-or-nothing commit (the first clause whose
 *   precondition is refused aborts every clause, per R44 — never a partial
 *   apply). Each clause is introduced by its own kind keyword:
 *     - `put <path> <file> [--expect <oid> | --create]`
 *     - `put-bytes <path> <file> [--expect <oid> | --create]`
 *     - `append <path> <file>` (the target must already exist)
 *     - `replace <path> <old-file> <new-file>` (targeted hunk; whole-file replace on a multi-line file refuses with exit 2)
 *     - `rm <path> [--expect <oid>]`
 *     - `mv <from> <to> [--expect <oid>]`
 *   `<file>` is read from the local filesystem, or stdin for `-`. `put`,
 *   `put-bytes`, `rm`, and `mv` require `--base <oid>`, `--expect <oid>`, or
 *   (for `put`/`put-bytes`) `--create`; `append` requires its target to exist;
 *   `replace` replaces one unique targeted hunk (`oldText` spanning the whole
 *   of a multi-line file refuses with exit 2). Clause ORDER is apply order
 *   against the SAME attempted tree (`rm to.md` then `mv from.md to.md` frees
 *   `to.md`). A PATH spelled like a clause keyword is escaped `./name`.
 *
 * Every write verb prints the landed commit oid to stdout on success — or,
 * with `--json`, a one-line `{"oid":<oid>,"retries":<n>,"written":<bool>,
 * "unchanged":[<path>…]}` receipt (the output contract for an agent scripting
 * the door). A write that changes nothing exits 0 with `"written":false` and
 * the tip as it stood; `unchanged` lists the paths it named that stayed as
 * they were, also when the repository's gate put them back. Stderr says both. `log`/`diff` support `--json` arrays; `read`/`ls`/`grep`
 * do not, and a write refusal is unchanged by it. Product output goes to
 * stdout; narration and errors go to stderr.
 *
 * Write verbs run the repository's own gate: the `.gitomic.conf` its base
 * declares (see `repositoryCandidate`), only once that exact declaration is
 * trusted; an untrusted one refuses with exit 4 and runs nothing. `--author "Name <email>"` records who
 * acted, defaulting to the ident `git commit` would record (ADR-0020); gitomic
 * stays the committer. `--trailer Key=Value` (repeatable) adds caller trailers;
 * `Gitomic-*` keys are gitomic's own and refused.
 *
 * With `--checkout <path>`, write verbs project `<path>`'s working tree and
 * index forward after a successful write. A projection failure reports to
 * stderr and never fails the landed write. `apply --checkout` holds the
 * checkout lock (`gitomic/checkout-lock`) from before it records the
 * checkout's dirt through the projection.
 *
 * Trust verb:
 * - `trust <addr>` — print the `.gitomic.conf` the address's tip declares,
 *   then record its blob as the one declaration write verbs may run:
 *   `gitomic.trust` in a path repository's own git config, or
 *   `gitomic.<url>.trust` in the caller's global git config for a URL (its
 *   clone keeps no config). Exit 1 when the tip declares none. Read verbs
 *   never need trust.
 *
 * Project verbs:
 * - `project <path> [--remote <name>] [--ref <ref>] [--timeout <ms>] [--lock-timeout <ms>]` — fetch
 *   the remote branch (default origin/refs/heads/main) and fast-forward the
 *   checkout's index and working tree to the fetched tip under the checkout
 *   lock, preserving unrelated dirt. One-line stdout names outcome kind and
 *   both oids.
 *
 * The checkout lock is `<git-common-dir>/km-state-write.lock`, waited on for
 * 15 s unless `--lock-timeout <ms>` says otherwise. A parent that
 * already holds it passes the descriptor as an inherited fd named by
 * `GITOMIC_CHECKOUT_LOCK_FD`; the child adopts it rather than waiting on it.
 * The lock uses @bearly/flock on supported POSIX hosts under Bun or Node 24.
 * A native binding that cannot load refuses with exit 6 before writing.
 *
 * Exit codes — the only seven, nothing else is a success:
 * - `0` ok: landed, or already current / fast-forwarded.
 * - `1` a runtime/data error: a read or backend failure (not-found, invalid
 *   UTF-8, exhausted retries — the subject names itself in the message) or a
 *   transport/environment projection failure (fetch-failed,
 *   ancestry-unverifiable, ref-advance-refused, wrong-branch, undo-failed).
 * - `2` a usage error (unknown verb, a missing or malformed argument or
 *   flag, a bad address). That includes a write verb addressed to a
 *   checkout (a path, or a file:// URL, of a non-bare repository) whose
 *   base declares `[publish]` in `.gitomic.conf`: it would land on the
 *   checkout's local ref and push nothing, so it is refused naming the
 *   remote's address. Tree and ref unchanged.
 * - `3` an {@link EditDoesNotApply} CAS precondition refusal, reported as
 *   facts only on stderr — never an owner, role, or remediation. Tree and
 *   ref unchanged.
 * - `4` a {@link CandidateRefused}: the repository's gate refused the write.
 *   Its reasons, then one machine line `code=candidate-refused base=<oid>
 *   reasons=<JSON array>`. Tree and ref unchanged. Or, for `project`, an
 *   unsynchronized or stranded checkout (stranded-local-commits,
 *   landed-but-unsynchronized, worktree-update-refused, index-locked,
 *   dirt-changed, dirt-unverifiable; PROJECT_LEAVES_UNSYNCHRONIZED places each).
 * - `5` the checkout lock is held by another writer past the wait: transient,
 *   and nothing was written — not the write, not the checkout. The refusal
 *   names the lock path and, when the lock records it, the holder's pid and
 *   argv, then one machine line `kind=checkout-lock-busy path=<path>`.
 * - `6` the runtime cannot hold the checkout lock: `project` and
 *   `apply --checkout` when their native binding is unavailable. Nothing
 *   was written; the diagnostic names the loading failure.
 *
 * Deliberately not built here (need new grammar or library plumbing this CLI
 * does not add): `read --log`, `commit <checkout>`.
 */
export async function main(argv: string[], io: CliIo = {}): Promise<number> {
  // One command, one session (42107): the kept Git processes of every backend it makes are closed before it answers.
  try {
    return await inKeptSession(() => runOneCommand(argv, io))
  } catch (error) {
    // runOneCommand answers every failure of the command itself, and a kept process that cannot be closed is a
    // warning beside the command's answer (inKeptSession): only an unexpected throw reaches here.
    return reportError(error, io.stderr ?? process.stderr)
  }
}

async function runOneCommand(argv: string[], io: CliIo): Promise<number> {
  const stdout = io.stdout ?? process.stdout
  const stderr = io.stderr ?? process.stderr
  const stdin = io.stdin ?? process.stdin
  const backend = io.backend
  const args = [...argv]
  try {
    const verb = args.shift()
    if (verb === undefined) throw new UsageError(`missing verb; expected one of ${VERBS.join(", ")}`)
    if (verb === "--help" || verb === "-h") {
      stdout.write(
        `Usage: gitomic <verb> <repo>#<ref> [args] [flags]\n\nVerbs: ${VERBS.join(", ")}\n\n${CACHE_DIR_HELP}`,
      )
      return OK
    }
    // Help is answered before any verb parses its arguments, so a missing
    // required flag cannot turn `<verb> --help` into a usage error (30531).
    if (args[0] === "--help" || args[0] === "-h") {
      const usage = (VERB_USAGE as Record<string, string | undefined>)[verb]
      if (usage !== undefined) {
        stdout.write(`Usage: ${usage}\n`)
        return OK
      }
    }
    const cacheDir = remoteCacheDir(args, io.env ?? process.env)
    const source: AddressSource = {
      ...(backend === undefined ? {} : { backend }),
      ...(cacheDir === undefined ? {} : { cacheDir }),
      stderr,
    }
    switch (verb) {
      case "read":
        return await runRead(args, stdout, source)
      case "ls":
        return await runLs(args, stdout, source)
      case "grep":
        return await runGrep(args, stdout, stderr, source)
      case "log":
        return await runLog(args, stdout, stderr, source)
      case "diff":
        return await runDiff(args, stdout, source)
      case "origin":
        return await runOrigin(args, stdout)
      case "write":
        return await runWrite(args, stdin, stdout, stderr, source)
      case "rm":
        return await runRm(args, stdout, stderr, source)
      case "mv":
        return await runMv(args, stdout, stderr, source)
      case "apply":
        return await runApply(args, stdin, stdout, stderr, source)
      case "project":
        return await runProject(args, stdout, stderr)
      case "trust":
        return await runTrust(args, stdout, source)
      default:
        throw new UsageError(`unknown verb: ${JSON.stringify(verb)}; expected one of ${VERBS.join(", ")}`)
    }
  } catch (error) {
    return reportError(error, stderr)
  }
}

export type CliWriter = { write(chunk: string): unknown }
export type CliStdin = AsyncIterable<string | Uint8Array>

export type CliIo = {
  stdin?: CliStdin
  stdout?: CliWriter
  stderr?: CliWriter
  backend?: GitomicBackend
  /** The environment `GITOMIC_CACHE_DIR` is read from; `process.env` when absent. */
  env?: Readonly<Record<string, string | undefined>>
}

export const VERBS = [
  "read",
  "ls",
  "grep",
  "log",
  "diff",
  "origin",
  "write",
  "rm",
  "mv",
  "apply",
  "project",
  "trust",
] as const

/**
 * Per-verb usage, printed by `<verb> --help` before that verb parses anything.
 * Each entry is the argv the verb's own parser accepts, so a flag added to a
 * parser must be added here beside it (tests/cli.test.ts holds the 30531 row).
 */
const VERB_USAGE: Record<(typeof VERBS)[number], string> = {
  read: "gitomic read <repo>#<ref> <path> [--at <oid>]",
  ls: "gitomic ls <repo>#<ref> [glob] [--at <oid>]",
  grep: "gitomic grep <repo>#<ref> <pattern> [glob] [--at <oid>]",
  log: "gitomic log <repo>#<ref> [path] [--at <oid>] [--stop-at <oid>] [-n <count>] [--json]",
  diff: "gitomic diff <repo>#<ref> --base <oid> [glob] [--at <oid>] [--json]",
  origin: "gitomic origin --repo <path>",
  write:
    "gitomic write <repo>#<ref> -m <message> [--base <oid>] [--expect <path=oid>] [--create <path>] [--writer <seat>] [--author <actor>] [--trailer <text>] [--checkout <path>] [--json] <path>=<file>...",
  rm: "gitomic rm <repo>#<ref> -m <message> <path>... [--base <oid>] [--expect <path=oid>] [--writer <seat>] [--author <actor>] [--trailer <text>] [--json]",
  mv: "gitomic mv <repo>#<ref> -m <message> <from> <to> [--base <oid>] [--expect <oid>] [--writer <seat>] [--author <actor>] [--trailer <text>] [--json]",
  apply:
    "gitomic apply <repo>#<ref> -m <message> [--base <oid>] [--writer <seat>] [--author <actor>] [--trailer <text>] [--checkout <path>] [--lock-timeout <ms>] [--json] <clause>...\n  clauses: put <path> <file> [--expect <oid> | --create] | put-bytes <path> <file> [--expect <oid> | --create] | append <path> <file> | replace <path> <old-file> <new-file> | rm <path> [--expect <oid>] | mv <from> <to> [--expect <oid>]",
  project: "gitomic project <path> [--remote <name>] [--ref <ref>] [--timeout <ms>] [--lock-timeout <ms>]",
  trust: "gitomic trust <repo>#<ref>",
}

/**
 * Path-filtered history along the first-parent chain, paged until the requested matches are found or the root is
 * reached. The single-page form threw "scan exhausted after 1024 commits" whenever the newest match sat deeper than
 * one page, which broke the cycle's plan pin read (#31240) as soon as the last commit touching the plan passed the
 * 1,024-commit window. `pageSize` is internal, so a test needs no 1,025-commit fixture.
 */
export async function logGlobMatches(options: {
  reader: Reader
  from: Oid
  limit: number
  glob: string
  pageSize?: number
  /**
   * Inclusive first-parent stop boundary: the walk examines this commit and then ends. A caller that already knows a
   * good ancestor bounds a no-match read instead of walking to root (#31349).
   */
  stopAt?: Oid | undefined
}): Promise<{ commits: CommitMeta[]; walked: number; anchorConsumed: boolean; reachedRoot: boolean }> {
  const { reader, from, limit, glob, pageSize = HISTORY_SCAN_LIMIT, stopAt } = options
  const normalized = glob.normalize("NFC")
  if (/[*?[]/u.test(normalized)) {
    throw new UsageError(
      `glob ${JSON.stringify(glob)} is refused in gitomic log (only literal paths are supported); resolve the path with \`gitomic ls <repo>#<ref> ${JSON.stringify(glob)}\`, then pass a literal path`,
    )
  }
  const literalPath =
    invalidTreePathReason(normalized) === undefined && isPublicPath(normalized) ? normalized : undefined
  const commits: CommitMeta[] = []
  // #33840: an unbounded literal read asks the backend's one narrowed walk for candidates, then applies the SAME rule
  // the per-commit walk below applies, to those candidates only. A stop-at read keeps the per-commit walk: its anchor
  // already bounds it (#31349), and the anchor must be seen on the chain, which a narrowed walk would skip past.
  if (literalPath !== undefined && stopAt === undefined && reader.pathLog !== undefined) {
    let cursor: string | null = from
    let chain = 0
    while (cursor !== null && commits.length < limit) {
      const page = await reader.pathLog({ from: cursor, path: literalPath, limit: pageSize })
      chain ||= page.chain
      for (const commit of page.commits) {
        if (await literalPathChanged(reader, commit, literalPath)) commits.push(commit)
        if (commits.length === limit) break
      }
      const last = page.commits.at(-1)
      cursor = page.commits.length === pageSize && last?.parent != null ? last.parent : null
    }
    return { commits, walked: chain, anchorConsumed: true, reachedRoot: commits.length < limit }
  }
  let walked = 0
  let anchorConsumed = stopAt === undefined
  let cursor: string | null = from
  while (cursor !== null && commits.length < limit) {
    const page = await reader.log({ from: cursor, limit: pageSize })
    if (page.length === 0) break
    walked += page.length
    for (const commit of page) {
      const atAnchor = stopAt !== undefined && commit.oid === stopAt
      if (literalPath !== undefined && (await literalPathChanged(reader, commit, literalPath))) {
        commits.push(commit)
      }
      if (atAnchor) {
        anchorConsumed = true
        break
      }
      if (commits.length === limit) break
    }
    if (anchorConsumed && stopAt !== undefined) break
    const last = page.at(-1)
    // Only a full page proves the window was truncated; a short page means the chain ended.
    cursor = page.length === pageSize && last?.parent != null ? last.parent : null
  }
  // A walk that filled its limit legitimately stopped before the anchor; only a chain that ran out is a fault.
  const reachedRoot = commits.length < limit && !(stopAt !== undefined && anchorConsumed)
  return { commits, walked, anchorConsumed, reachedRoot }
}

/** The literal-path rule: the path's blob differs between a commit and its first parent (mode-only excluded). */
async function literalPathChanged(reader: Reader, commit: CommitMeta, path: string): Promise<boolean> {
  const [before, after] = await Promise.all([
    commit.parent === null ? Promise.resolve(undefined) : reader.at(commit.parent).oid(path),
    reader.at(commit.oid).oid(path),
  ])
  return before !== after
}

const OK = 0
const RUNTIME_ERROR = 1
const USAGE_ERROR = 2
const PRECONDITION_REFUSED = 3
const CANDIDATE_REFUSED = 4
const CHECKOUT_LOCK_BUSY = 5
const RUNTIME_UNSUPPORTED = 6
const HISTORY_SCAN_LIMIT = 1_024

// --- read verbs --------------------------------------------------------

async function runRead(args: string[], stdout: CliWriter, source: AddressSource): Promise<number> {
  const { positionals, flags } = extractFlags(args, { "--at": "value" })
  const address = requirePositional(positionals, 0, "<address>")
  const path = requirePositional(positionals, 1, "<path>")
  const at = oidFlag(flags, "--at")
  using repository = await openAddressFor(address, source)
  const reader = await openReader(repository)
  const value = await reader.at(at).get(path)
  if (value === undefined) throw new Error(`path not found: ${JSON.stringify(path)} at ${describeAddress(address, at)}`)
  stdout.write(value)
  return OK
}

async function runLs(args: string[], stdout: CliWriter, source: AddressSource): Promise<number> {
  const { positionals, flags } = extractFlags(args, { "--at": "value" })
  const address = requirePositional(positionals, 0, "<address>")
  const glob = positionals.at(1)
  const at = oidFlag(flags, "--at")
  using repository = await openAddressFor(address, source)
  const reader = await openReader(repository)
  for (const key of await matchingKeys(reader.at(at), glob)) stdout.write(`${key}\n`)
  return OK
}

async function runGrep(args: string[], stdout: CliWriter, stderr: CliWriter, source: AddressSource): Promise<number> {
  const { positionals, flags } = extractFlags(args, { "--at": "value" })
  const address = requirePositional(positionals, 0, "<address>")
  const pattern = requirePositional(positionals, 1, "<pattern>")
  const glob = positionals.at(2)
  assertNoExtraPositionals(positionals, 3, "<addr> <pattern> [glob]", "grep")
  const at = oidFlag(flags, "--at")
  const regex = compilePattern(pattern)
  using repository = await openAddressFor(address, source)
  const reader = await openReader(repository)
  const snapshot = reader.at(at)
  for (const path of await matchingKeys(snapshot, glob)) {
    let content: string | undefined
    try {
      content = await snapshot.get(path)
    } catch (error) {
      stderr.write(
        `gitomic: grep: skipping ${JSON.stringify(path)}: ${error instanceof Error ? error.message : String(error)}\n`,
      )
      continue
    }
    if (content === undefined) continue // enumerated from this same pinned snapshot; cannot actually be absent.
    for (const line of content.split("\n")) {
      if (regex.test(line)) stdout.write(`${path}:${line}\n`)
    }
  }
  return OK
}

async function runLog(args: string[], stdout: CliWriter, stderr: CliWriter, source: AddressSource): Promise<number> {
  const { positionals, flags } = extractFlags(args, {
    "--at": "value",
    "--stop-at": "value",
    "-n": "value",
    "--json": "boolean",
  })
  const address = requirePositional(positionals, 0, "<address>")
  assertNoExtraPositionals(positionals, 2, "<addr> [path]", "log")
  const glob = positionals.at(1)
  let from = oidFlag(flags, "--at")
  const stopAt = oidFlag(flags, "--stop-at")
  // The bound exists for the filtered walk; on an unfiltered read it would accept and then do nothing.
  if (stopAt !== undefined && glob === undefined) {
    throw new UsageError("--stop-at bounds a filtered read; give a literal path")
  }
  if (glob !== undefined && /[*?[]/u.test(glob)) {
    throw new UsageError(
      `glob ${JSON.stringify(glob)} is refused in gitomic log (only literal paths are supported); resolve the path with \`gitomic ls ${address} ${JSON.stringify(glob)}\`, then pass a literal path`,
    )
  }
  const rawLimit = optionalStringFlag(flags, "-n")
  const limit = rawLimit === undefined ? 50 : Number(rawLimit)
  if (
    (rawLimit !== undefined && !/^\d+$/.test(rawLimit)) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > HISTORY_SCAN_LIMIT
  ) {
    throw new UsageError("-n must be a positive integer no greater than 1024")
  }
  try {
    using repository = await openAddressFor(address, source)
    const reader = await openReader(repository)
    from ??= await reader.head()
    if (stopAt !== undefined) await assertStopAtAncestor(repository.repo, stopAt, from)
    let commits: CommitMeta[]
    if (glob === undefined) {
      commits = await reader.log({ from, limit })
    } else {
      const matched = await logGlobMatches({ reader, from, limit, glob, stopAt })
      commits = matched.commits
      if (stopAt !== undefined && matched.reachedRoot) {
        throw new Error(
          `stop-at anchor ${stopAt} is not on the first-parent chain below ${from}: ` +
            `reached root after ${matched.walked} commits`,
        )
      }
      if (commits.length < limit) {
        const scope = `${describeAddress(address, from)} filter=${JSON.stringify(glob)}; first-parent blob changes (mode-only changes excluded)`
        const result = commits.length === 0 ? "no matches" : `returned ${commits.length} of ${limit} requested matches`
        stderr.write(
          stopAt === undefined
            ? `gitomic: log: ${result} for ${scope}; reached root after ${matched.walked} commits\n`
            : `gitomic: log: ${result} for ${scope}; stopped at ${stopAt} after ${matched.walked} commits\n`,
        )
      }
    }
    stdout.write(
      flags.has("--json")
        ? `${JSON.stringify(commits)}\n`
        : commits.map((commit) => `${commit.oid} ${commit.message.split("\n", 1)[0]}\n`).join(""),
    )
    return OK
  } catch (error) {
    if (error instanceof UsageError) throw error
    throw new Error(
      `log ${describeAddress(address, from)}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}

async function runDiff(args: string[], stdout: CliWriter, source: AddressSource): Promise<number> {
  const { positionals, flags } = extractFlags(args, { "--base": "value", "--at": "value", "--json": "boolean" })
  const address = requirePositional(positionals, 0, "<address>")
  assertNoExtraPositionals(positionals, 2, "<addr> [glob]", "diff")
  const glob = positionals.at(1)
  const base = oidFlag(flags, "--base")
  if (base === undefined) throw new UsageError("missing --base <oid>")
  let to = oidFlag(flags, "--at")
  try {
    using repository = await openAddressFor(address, source)
    const reader = await openReader(repository)
    to ??= await reader.head()
    const changes = (await reader.diff(base, to)).filter(({ path }) => glob === undefined || matchGlob(glob, path))
    stdout.write(
      flags.has("--json")
        ? `${JSON.stringify(changes)}\n`
        : changes
            .map(({ path, from, to: after }) => `${from === null ? "A" : after === null ? "D" : "M"}\t${path}\n`)
            .join(""),
    )
    return OK
  } catch (error) {
    if (error instanceof UsageError) throw error
    throw new Error(
      `diff ${describeAddress(address, to)} base=${base}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}

/** Only input validation becomes usage failure; backend/data errors retain exit 1. */
/** Every `--at`-shaped flag: a full 40/64-hex oid or a loud usage error (31619). */
function oidFlag(flags: FlagValues, flag: string): Oid | undefined {
  const value = optionalStringFlag(flags, flag)
  if (value === undefined) return undefined
  try {
    return validateOid(value, `invalid ${flag}`)
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error))
  }
}

/**
 * Fail a `--stop-at` anchor fast, before any paging, when it cannot be consumed at all. `merge-base --is-ancestor` is
 * any-parent, so passing it only proves reachability; {@link logGlobMatches} still verifies the anchor on the
 * first-parent chain it actually walks. Both failures are ordinary runtime errors on the exit code a bad read address
 * already uses, never a new refusal (#31349).
 */
async function assertStopAtAncestor(repoPath: string, stopAt: Oid, from: Oid): Promise<void> {
  // An injected backend owns its own objects and has no Git directory to ask. This skips only the fast refusal; the
  // walk still ends it loudly on a first-parent chain that never consumes the anchor.
  if (!existsSync(repoPath)) return
  const result = await runGit(["-C", repoPath, "merge-base", "--is-ancestor", stopAt, from])
  if (result.code === 0) return
  if (result.code === 1) {
    throw new Error(`stop-at anchor ${stopAt} is not an ancestor of ${from}`)
  }
  const detail = decodeUtf8(result.stderr, "stop-at ancestry check").trim()
  throw new Error(
    `stop-at anchor ${stopAt}: cannot verify ancestry against ${from}${detail === "" ? "" : `: ${detail}`}`,
  )
}

/** The keys of `snapshot`, optionally narrowed to a glob — shared by `ls` and `grep`. */
async function matchingKeys(snapshot: Snapshot, glob: string | undefined): Promise<string[]> {
  const keys = await snapshot.keys()
  return glob === undefined ? keys : keys.filter((key) => matchGlob(glob, key))
}

/**
 * The ancestor prefixes a write to `path` can MINT, shallowest first: `a/b/c.md` can mint `a` or `a/b`, and a
 * top-level `a.md` can mint nothing. The path's own last segment is the file being written, never a directory.
 */
function ancestorPrefixes(path: string): string[] {
  const segments = path.split("/")
  const prefixes: string[] = []
  for (let depth = 1; depth < segments.length; depth += 1) prefixes.push(segments.slice(0, depth).join("/"))
  return prefixes
}

/**
 * The directories these written paths MINT in the base tree, in first-seen order: for each path, the SHALLOWEST
 * ancestor prefix the base does not hold — the top of the new subtree, which implies everything under it.
 *
 * Existence is asked of `keys`, never `has`/`oid`/`get`: those three are the blob question, and the backend
 * contract answers `undefined` for a directory — "a directory answers `undefined` too" (types.ts, readTreeExact) —
 * so `has("pm")` is not a question about the directory `pm` at all. A directory exists exactly when some listed
 * path sits under it, which is what `keys("<prefix>/")` answers. `keys` IS the whole listing, so the first ask
 * loads it once and every later prefix filters that one listing in memory; the walk stops at the first absent
 * prefix, so a path minting its whole tree asks once.
 *
 * The SHALLOWEST absent prefix, never a deeper one: from an empty base `put a/b/f.md` names `a`, because `a` is
 * the new root and `a/b` is implied (@chief ruling 0954d270, 2026-10-17 — one new root per written path,
 * deduplicated across the invocation and printed on one line). When the shallow ancestors DO exist, the first
 * absent one is the new subdirectory, which is 29724's own specimen: a write into an already-present top-level
 * `@i/` minted `@i/10-yrd/` in silence at `2f77738d`, so the notice names `@i/10-yrd`.
 */
async function mintedPrefixes(snapshot: Snapshot, paths: readonly string[]): Promise<string[]> {
  const minted: string[] = []
  for (const path of paths) {
    let shallowestAbsent: string | undefined
    for (const prefix of ancestorPrefixes(path)) {
      if ((await snapshot.keys(`${prefix}/`)).length === 0) {
        shallowestAbsent = prefix
        break
      }
    }
    if (shallowestAbsent !== undefined && !minted.includes(shallowestAbsent)) minted.push(shallowestAbsent)
  }
  return minted
}

/** The paths an edit WRITES: every kind but `rm`, and a `mv` writes its destination. */
function writtenPaths(edits: readonly Edit[]): string[] {
  const paths: string[] = []
  for (const edit of edits) {
    if (edit.kind === "rm") continue
    paths.push(edit.kind === "mv" ? edit.to : edit.path)
  }
  return paths
}

/**
 * Name the directories a landed write minted, on stderr — narration of a write that happened: no refusal, no gate,
 * and deliberately SILENT for the ordinary edit, so the line stays a signal (29724). Called only after `apply`
 * returns OK, because an all-or-nothing refusal must never narrate a write that did not land.
 */
async function noticeMintedPrefixes(snapshot: Snapshot, paths: readonly string[], stderr: CliWriter): Promise<void> {
  const minted = await mintedPrefixes(snapshot, paths)
  if (minted.length === 0) return
  const named = minted.join(", ")
  const line = minted.length === 1 ? `minted a new directory: ${named}` : `minted new directories: ${named}`
  stderr.write(`gitomic: ${line}\n`)
}

function compilePattern(pattern: string): RegExp {
  try {
    return new RegExp(pattern)
  } catch (error) {
    throw new UsageError(`invalid grep pattern: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * `origin --repo <path>`: print the named repository own configured `origin`
 * URL and one newline, then exit. Read-only and scoped to the named path: the
 * path must itself be a repository (`GIT_CEILING_DIRECTORIES` stops Git upward
 * search at its parent) and only that repository local config is read, so
 * neither an ancestor repository nor the global config can answer. No cwd
 * inference, no alternate remote, no GitHub-replica fallback, nothing written.
 * A missing, empty, unreadable or invalid repository/origin refuses with a
 * diagnostic naming the problem.
 */
async function runOrigin(args: string[], stdout: CliWriter): Promise<number> {
  const { positionals, flags } = extractFlags(args, { "--repo": "value" })
  const repo = requireStringFlag(flags, "--repo", "--repo <path>")
  if (positionals.length > 0) {
    throw new UsageError(`origin takes no positional arguments, got: ${positionals.join(" ")}`)
  }
  stdout.write(`${await resolveOrigin(repo)}\n`)
  return OK
}

/** The last non-blank line of a command stderr, for a diagnostic that names Git own reason. */
function lastStderrLine(stderr: Buffer): string {
  return (
    stderr
      .toString("utf8")
      .trim()
      .split("\n")
      .filter((line) => line !== "")
      .at(-1) ?? ""
  )
}

/**
 * Repository selectors that would otherwise override `-C <path>`. Git honors an ambient `GIT_DIR` or
 * `GIT_COMMON_DIR` over the named path, so a caller with either in the environment was read another
 * repository own config and answered with an authority it did not name (@dev/review2, 2026-10-03).
 * An `undefined` env value removes the variable from the child environment.
 */
const REPOSITORY_SELECTOR_ENV = { GIT_DIR: undefined, GIT_COMMON_DIR: undefined } as const

/**
 * Resolve the named repository OWN configured `origin` URL, or throw naming the missing, empty or invalid
 * resource. Git config search otherwise climbs past the named path: a plain directory under a repository
 * answers with the ANCESTOR repository origin, and a repository whose origin lives only in the global
 * config answers with the global one - each naming an authority the caller did not ask for (@dev/review2
 * HOLD, 2026-10-03). A ceiling at the named path parent stops the climb, so the path must itself be a
 * repository (or bare repository), ambient repository selectors are scrubbed so only the named path can
 * answer, and `--local` reads only that repository own config file.
 */
async function resolveOrigin(repo: string): Promise<string> {
  const scoped = {
    env: { ...REPOSITORY_SELECTOR_ENV, GIT_CEILING_DIRECTORIES: dirname(resolve(repo)) },
  }
  const inside = await runGit(["-C", repo, "rev-parse", "--git-dir"], scoped)
  if (inside.code !== 0) {
    const detail = lastStderrLine(inside.stderr)
    throw new Error(
      `${JSON.stringify(repo)}: not a Git repository (git rev-parse --git-dir exit ${inside.code})${detail === "" ? "" : `: ${detail}`}`,
    )
  }
  const result = await runGit(["-C", repo, "config", "--local", "--get", "remote.origin.url"], scoped)
  if (result.code === 1 && result.stdout.length === 0) {
    throw new Error(
      `${JSON.stringify(repo)}: remote.origin.url is unset; name a repository whose own origin is configured`,
    )
  }
  if (result.code !== 0) {
    const detail = lastStderrLine(result.stderr)
    throw new Error(
      `${JSON.stringify(repo)}: cannot resolve origin (git config --local --get remote.origin.url exit ${result.code})${detail === "" ? "" : `: ${detail}`}`,
    )
  }
  const url = result.stdout.toString("utf8").replace(/\r?\n$/u, "")
  if (url.trim() === "") throw new Error(`${JSON.stringify(repo)}: remote.origin.url is empty`)
  return url
}

// --- write verbs ---------------------------------------------------------

async function runWrite(
  args: string[],
  stdin: CliStdin,
  stdout: CliWriter,
  stderr: CliWriter,
  source: AddressSource,
): Promise<number> {
  const { positionals, flags, repeated } = extractFlags(args, {
    "-m": "repeated",
    "--base": "value",
    "--writer": "value",
    "--expect": "repeated",
    "--create": "repeated",
    "--author": "value",
    "--trailer": "repeated",
    "--checkout": "value",
    "--json": "boolean",
  })
  const attribution = parseAttribution(optionalStringFlag(flags, "--author"), repeated.get("--trailer") ?? [])
  const address = requirePositional(positionals, 0, "<address>")
  const message = requireMessageFlag(repeated)
  const explicitBase = optionalStringFlag(flags, "--base")
  const writer = optionalStringFlag(flags, "--writer")
  const checkoutPath = optionalStringFlag(flags, "--checkout")
  const expectedDirtyPaths = checkoutPath !== undefined ? worktreeDirtyPaths(checkoutPath) : []
  const pairs = parsePathFilePairs(positionals.slice(1))
  const knownPaths = new Set(pairs.map((pair) => pair.path))
  const expect = parseExpectPairs(repeated.get("--expect") ?? [])
  const create = parseUniquePaths("--create", repeated.get("--create") ?? [])
  assertTargetsKnown("--expect", expect.keys(), knownPaths, "written")
  assertTargetsKnown("--create", create, knownPaths, "written")
  for (const path of create) assertNotContradictoryPrecondition(path, expect.has(path), true)
  for (const { path } of pairs) {
    assertExplicitAnchor("write", path, explicitBase, expect.has(path), true, create.has(path))
  }

  using repository = await openAddressFor(address, source)
  const store = await open({ ...repository, ...(writer === undefined ? {} : { writer }) })
  const head = await store.head()
  await refuseCheckoutOfPublishedRepository(repository, store, head)
  const base = explicitBase ?? head
  const snapshot = store.at(base)
  const edits: Edit[] = []
  for (const { path, file } of pairs) {
    const content = file === "-" ? await readStdin(stdin) : await readTextFile(file)
    const anchor = await putPrecondition(path, expect.get(path), create.has(path), snapshot)
    edits.push({ kind: "put", path, content, expect: anchor })
  }

  const committed = await apply(store, base, edits, message, await writeOptions(attribution, repository, stderr))
  await noticeMintedPrefixes(snapshot, writtenPaths(edits), stderr)
  let projectionOutcome: ProjectOutcomeReceipt | undefined
  if (checkoutPath !== undefined) {
    projectionOutcome = await projectAfterWrite(
      checkoutPath,
      committed.oid,
      repository,
      head,
      expectedDirtyPaths,
      stderr,
    )
  }
  writeReceipt(stdout, stderr, committed, flags.get("--json") === true, projectionOutcome)
  return OK
}

async function runRm(args: string[], stdout: CliWriter, stderr: CliWriter, source: AddressSource): Promise<number> {
  const { positionals, flags, repeated } = extractFlags(args, {
    "-m": "repeated",
    "--base": "value",
    "--writer": "value",
    "--expect": "repeated",
    "--author": "value",
    "--trailer": "repeated",
    "--json": "boolean",
  })
  const attribution = parseAttribution(optionalStringFlag(flags, "--author"), repeated.get("--trailer") ?? [])
  const address = requirePositional(positionals, 0, "<address>")
  const message = requireMessageFlag(repeated)
  const explicitBase = optionalStringFlag(flags, "--base")
  const writer = optionalStringFlag(flags, "--writer")
  const paths = positionals.slice(1)
  if (paths.length === 0) throw new UsageError("rm requires at least one <path>")
  const seen = new Set<string>()
  for (const path of paths) {
    if (seen.has(path)) throw new UsageError(`duplicate path in one rm: ${path}`)
    seen.add(path)
  }
  const expect = parseExpectPairs(repeated.get("--expect") ?? [])
  assertTargetsKnown("--expect", expect.keys(), seen, "removed")
  for (const path of paths) {
    assertExplicitAnchor("rm", path, explicitBase, expect.has(path), false)
  }

  using repository = await openAddressFor(address, source)
  const store = await open({ ...repository, ...(writer === undefined ? {} : { writer }) })
  const head = await store.head()
  await refuseCheckoutOfPublishedRepository(repository, store, head)
  const base = explicitBase ?? head
  const snapshot = store.at(base)
  const edits: Edit[] = []
  for (const path of paths) {
    const anchor = await removalPrecondition(path, expect.get(path), snapshot)
    if (anchor === undefined) throw new Error(`path not found, cannot remove: ${JSON.stringify(path)} at ${address}`)
    edits.push({ kind: "rm", path, expect: anchor })
  }
  const committed = await apply(store, base, edits, message, await writeOptions(attribution, repository, stderr))
  writeReceipt(stdout, stderr, committed, flags.get("--json") === true)
  return OK
}

async function runMv(args: string[], stdout: CliWriter, stderr: CliWriter, source: AddressSource): Promise<number> {
  const { positionals, flags, repeated } = extractFlags(args, {
    "-m": "repeated",
    "--base": "value",
    "--expect": "value",
    "--writer": "value",
    "--author": "value",
    "--trailer": "repeated",
    "--json": "boolean",
  })
  const attribution = parseAttribution(optionalStringFlag(flags, "--author"), repeated.get("--trailer") ?? [])
  const address = requirePositional(positionals, 0, "<address>")
  const from = requirePositional(positionals, 1, "<from>")
  const to = requirePositional(positionals, 2, "<to>")
  const message = requireMessageFlag(repeated)
  const explicitBase = optionalStringFlag(flags, "--base")
  const explicitExpect = optionalStringFlag(flags, "--expect")
  const writer = optionalStringFlag(flags, "--writer")
  assertExplicitAnchor("mv", from, explicitBase, explicitExpect !== undefined, false)

  using repository = await openAddressFor(address, source)
  const store = await open({ ...repository, ...(writer === undefined ? {} : { writer }) })
  const head = await store.head()
  await refuseCheckoutOfPublishedRepository(repository, store, head)
  const base = explicitBase ?? head
  const snapshot = store.at(base)
  const expect = await removalPrecondition(from, explicitExpect, snapshot)
  if (expect === undefined) throw new Error(`source path not found: ${JSON.stringify(from)} at ${address}`)
  const committed = await apply(
    store,
    base,
    [{ kind: "mv", from, to, expect }],
    message,
    await writeOptions(attribution, repository, stderr),
  )
  await noticeMintedPrefixes(snapshot, [to], stderr)
  writeReceipt(stdout, stderr, committed, flags.get("--json") === true)
  return OK
}

// --- apply verb ------------------------------------------------------------

const CLAUSE_KEYWORDS = new Set(["put", "put-bytes", "append", "rm", "mv", "replace"])

async function runApply(
  args: string[],
  stdin: CliStdin,
  stdout: CliWriter,
  stderr: CliWriter,
  source: AddressSource,
): Promise<number> {
  const queue = [...args]
  const address = queue.shift()
  if (address === undefined) throw new UsageError("missing <address>")

  let message: string | undefined
  let writer: string | undefined
  let base: Oid | undefined
  let author: string | undefined
  let checkoutPath: string | undefined
  let lockTimeoutMs: number | undefined
  const trailers: string[] = []
  let asJson = false
  while (true) {
    const token = queue.at(0)
    if (token === undefined || CLAUSE_KEYWORDS.has(token)) break
    queue.shift()
    switch (token) {
      case "-m": {
        // Repeated -m joins as paragraphs, exactly as git joins them (29414).
        const value = requireQueuedValue(queue, token)
        message = message === undefined ? value : `${message}\n\n${value}`
        break
      }
      case "--writer":
        writer = requireQueuedValue(queue, token)
        break
      case "--base":
        base = requireQueuedValue(queue, token)
        break
      case "--author":
        author = requireQueuedValue(queue, token)
        break
      case "--trailer":
        trailers.push(requireQueuedValue(queue, token))
        break
      case "--checkout":
        checkoutPath = requireQueuedValue(queue, token)
        break
      case "--lock-timeout":
        lockTimeoutMs = parseLockTimeout(requireQueuedValue(queue, token))
        break
      case "--json":
        asJson = true
        break
      default:
        throw new UsageError(`unrecognized flag: ${token}`)
    }
  }
  if (message === undefined) throw new UsageError("missing -m <message>")
  if (lockTimeoutMs !== undefined && checkoutPath === undefined) {
    throw new UsageError("--lock-timeout applies only with --checkout")
  }
  const attribution = parseAttribution(author, trailers)
  let checkoutLock: CheckoutLock | undefined
  if (checkoutPath !== undefined) {
    checkoutLock = await holdCheckoutLockFor("apply --checkout", checkoutPath, stderr, lockTimeoutMs)
    if (checkoutLock === undefined) return CHECKOUT_LOCK_BUSY
  }
  using _heldThroughProjection = checkoutLock
  const expectedDirtyPaths = checkoutPath !== undefined ? worktreeDirtyPaths(checkoutPath) : []

  using repository = await openAddressFor(address, source)
  const store = await open({ ...repository, ...(writer === undefined ? {} : { writer }) })
  const head = await store.head()
  await refuseCheckoutOfPublishedRepository(repository, store, head)
  const startBase = base ?? head
  const snapshot = store.at(startBase)
  let stdinClaimed = false
  const claimStdin = async (): Promise<string> => {
    if (stdinClaimed) {
      throw new UsageError("apply: stdin ('-') may only be used once in one apply invocation")
    }
    stdinClaimed = true
    return readStdin(stdin)
  }

  const edits: Edit[] = []
  for (const clause of splitClauses(queue)) {
    edits.push(await parseClause(clause, snapshot, claimStdin, address, base))
  }
  const committed = await apply(store, startBase, edits, message, await writeOptions(attribution, repository, stderr))
  await noticeMintedPrefixes(snapshot, writtenPaths(edits), stderr)
  let projectionOutcome: ProjectOutcomeReceipt | undefined
  if (checkoutPath !== undefined) {
    projectionOutcome = await projectAfterWrite(
      checkoutPath,
      committed.oid,
      repository,
      head,
      expectedDirtyPaths,
      stderr,
    )
  }
  writeReceipt(stdout, stderr, committed, asJson, projectionOutcome)
  return OK
}

/** `--lock-timeout <ms>`: how long to wait for another holder of the checkout lock; `0` tries once. */
function parseLockTimeout(raw: string): number {
  if (!/^\d+$/u.test(raw)) {
    throw new UsageError(`--lock-timeout must be a non-negative integer in milliseconds, got ${JSON.stringify(raw)}`)
  }
  return Number(raw)
}

/** Shift the next token as a required flag value, failing loudly by the flag's own name. */
function requireQueuedValue(queue: string[], flag: string): string {
  const value = queue.shift()
  if (value === undefined) throw new UsageError(`${flag} requires a value`)
  return value
}

/** Split `apply`'s clause-region tokens into groups, each starting with `put`/`append`/`rm`/`mv`/`replace`. */
function splitClauses(tokens: readonly string[]): string[][] {
  const clauses: string[][] = []
  for (const token of tokens) {
    if (CLAUSE_KEYWORDS.has(token)) {
      clauses.push([token])
      continue
    }
    const current = clauses.at(-1)
    if (current === undefined) {
      throw new UsageError(`apply: expected a clause keyword (put/put-bytes/append/rm/mv/replace), got: ${token}`)
    }
    current.push(token)
  }
  if (clauses.length === 0) {
    throw new UsageError("apply requires at least one clause (put/put-bytes/append/rm/mv/replace)")
  }
  return clauses
}

/**
 * Parse one clause's tokens (its kind keyword plus that clause's own args and
 * flags) into the `Edit` it names. A bare `put`/`append`/`rm`/`mv`/`replace` token starts
 * a new clause (see {@link splitClauses}); a path spelled like a keyword is
 * escaped `./name` and de-escaped by {@link clausePath}.
 */
async function parseClause(
  tokens: readonly string[],
  snapshot: Snapshot,
  claimStdin: () => Promise<string>,
  address: string,
  explicitBase: Oid | undefined,
): Promise<Edit> {
  const keyword = tokens.at(0)
  const rest = tokens.slice(1)
  switch (keyword) {
    case "put":
      return parsePutClause(rest, snapshot, claimStdin, explicitBase)
    case "put-bytes":
      return parsePutBytesClause(rest, snapshot, explicitBase)
    case "append":
      return parseAppendClause(rest, claimStdin)
    case "replace":
      return parseReplaceClause(rest, claimStdin)
    case "rm":
      return parseRmClause(rest, snapshot, address, explicitBase)
    case "mv":
      return parseMvClause(rest, snapshot, address, explicitBase)
    default:
      // Unreachable: splitClauses only ever starts a group with one of these keywords.
      throw new UsageError(
        `apply: expected a clause keyword (put/put-bytes/append/rm/mv/replace), got: ${JSON.stringify(keyword)}`,
      )
  }
}

/**
 * De-escape a clause PATH operand. A bare `put`/`append`/`rm`/`mv`/`replace` token starts
 * a new clause (see {@link splitClauses}), so a path spelled like a keyword is
 * written `./name` — git's own "this is a path" form. A gitomic tree path never
 * begins with `./` (a `.` segment is rejected), so a leading `./` is an
 * unambiguous escape and is stripped here. A FILE argument spelled like a
 * keyword is written the same way but stays a normal relative path read from
 * disk, so only path operands pass through here.
 */
function clausePath(operand: string): string {
  return operand.startsWith("./") ? operand.slice(2) : operand
}

async function parsePutClause(
  tokens: readonly string[],
  snapshot: Snapshot,
  claimStdin: () => Promise<string>,
  explicitBase: Oid | undefined,
): Promise<Edit> {
  const { positionals, flags } = extractFlags(tokens, { "--expect": "value", "--create": "boolean" })
  assertNoExtraPositionals(positionals, 2, "put <path> <file>")
  const path = clausePath(requirePositional(positionals, 0, "put <path>"))
  const file = requirePositional(positionals, 1, "put <path> <file>")
  const expectFlag = optionalStringFlag(flags, "--expect")
  const createFlag = flags.get("--create") === true
  assertNotContradictoryPrecondition(path, expectFlag !== undefined, createFlag)
  assertExplicitAnchor("apply: put", path, explicitBase, expectFlag !== undefined, true, createFlag)
  const content = file === "-" ? await claimStdin() : await readTextFile(file)
  const anchor = await putPrecondition(path, expectFlag, createFlag, snapshot)
  return { kind: "put", path, content, expect: anchor }
}

async function parsePutBytesClause(
  tokens: readonly string[],
  snapshot: Snapshot,
  explicitBase: Oid | undefined,
): Promise<Edit> {
  const { positionals, flags } = extractFlags(tokens, { "--expect": "value", "--create": "boolean" })
  assertNoExtraPositionals(positionals, 2, "put-bytes <path> <file>")
  const path = clausePath(requirePositional(positionals, 0, "put-bytes <path>"))
  const file = requirePositional(positionals, 1, "put-bytes <path> <file>")
  if (file === "-") throw new UsageError("put-bytes requires a file path; stdin is not supported")
  const expectFlag = optionalStringFlag(flags, "--expect")
  const createFlag = flags.get("--create") === true
  assertNotContradictoryPrecondition(path, expectFlag !== undefined, createFlag)
  assertExplicitAnchor("apply: put-bytes", path, explicitBase, expectFlag !== undefined, true, createFlag)
  const content = await readFile(file)
  const anchor = await putPrecondition(path, expectFlag, createFlag, snapshot)
  return { kind: "put-bytes", path, content, expect: anchor }
}

async function parseAppendClause(tokens: readonly string[], claimStdin: () => Promise<string>): Promise<Edit> {
  const { positionals } = extractFlags(tokens, {})
  assertNoExtraPositionals(positionals, 2, "append <path> <file>")
  const path = clausePath(requirePositional(positionals, 0, "append <path>"))
  const file = requirePositional(positionals, 1, "append <path> <file>")
  const content = file === "-" ? await claimStdin() : await readTextFile(file)
  return { kind: "append", path, content }
}

async function parseReplaceClause(tokens: readonly string[], claimStdin: () => Promise<string>): Promise<Edit> {
  const { positionals } = extractFlags(tokens, {})
  assertNoExtraPositionals(positionals, 3, "replace <path> <old-file> <new-file>")
  const path = clausePath(requirePositional(positionals, 0, "replace <path>"))
  const oldFile = requirePositional(positionals, 1, "replace <path> <old-file>")
  const newFile = requirePositional(positionals, 2, "replace <path> <old-file> <new-file>")
  const oldText = oldFile === "-" ? await claimStdin() : await readTextFile(oldFile)
  if (oldText.length === 0) {
    throw new UsageError("replace old text cannot be empty")
  }
  const newText = newFile === "-" ? await claimStdin() : await readTextFile(newFile)
  // Old text that ends a line, replaced by text that does not, glues the next line onto the replacement (#31509): a
  // file written without its final newline. Refused, never repaired: a deliberate join names the next line in both.
  if (oldText.endsWith("\n") && newText.length > 0 && !newText.endsWith("\n")) {
    throw new UsageError(
      `replace new text in ${newFile === "-" ? "stdin" : newFile} does not end with a newline, but the old text does; the line after it would be joined onto it. End the new text with a newline, or put the next line in both old and new text to join them`,
    )
  }
  return { kind: "replace", path, oldText, newText }
}

async function parseRmClause(
  tokens: readonly string[],
  snapshot: Snapshot,
  address: string,
  explicitBase: Oid | undefined,
): Promise<Edit> {
  const { positionals, flags } = extractFlags(tokens, { "--expect": "value" })
  assertNoExtraPositionals(positionals, 1, "rm <path>")
  const path = clausePath(requirePositional(positionals, 0, "rm <path>"))
  const expectFlag = optionalStringFlag(flags, "--expect")
  assertExplicitAnchor("apply: rm", path, explicitBase, expectFlag !== undefined, false)
  const anchor = await removalPrecondition(path, expectFlag, snapshot)
  if (anchor === undefined) throw new Error(`path not found, cannot remove: ${JSON.stringify(path)} at ${address}`)
  return { kind: "rm", path, expect: anchor }
}

async function parseMvClause(
  tokens: readonly string[],
  snapshot: Snapshot,
  address: string,
  explicitBase: Oid | undefined,
): Promise<Edit> {
  const { positionals, flags } = extractFlags(tokens, { "--expect": "value" })
  assertNoExtraPositionals(positionals, 2, "mv <from> <to>")
  const from = clausePath(requirePositional(positionals, 0, "mv <from>"))
  const to = clausePath(requirePositional(positionals, 1, "mv <from> <to>"))
  const expectFlag = optionalStringFlag(flags, "--expect")
  assertExplicitAnchor("apply: mv", from, explicitBase, expectFlag !== undefined, false)
  const anchor = await removalPrecondition(from, expectFlag, snapshot)
  if (anchor === undefined) throw new Error(`source path not found: ${JSON.stringify(from)} at ${address}`)
  return { kind: "mv", from, to, expect: anchor }
}

/** A clause must consume every positional it's given — an extra one signals a missing clause keyword or a typo, not a silent no-op. */
function assertNoExtraPositionals(
  positionals: readonly string[],
  expected: number,
  clause: string,
  verb = "apply",
): void {
  if (positionals.length > expected) {
    throw new UsageError(
      `${verb}: ${clause} takes ${expected} argument(s); got extra: ${positionals.slice(expected).join(" ")}`,
    )
  }
}

type PathFilePair = { path: string; file: string }

/** Split `<path>=<file>` tokens (write's positionals after the address); at least one is required. */
function parsePathFilePairs(tokens: readonly string[]): PathFilePair[] {
  if (tokens.length === 0) throw new UsageError("write requires at least one <path>=<file> pair")
  const pairs: PathFilePair[] = []
  const seen = new Set<string>()
  for (const token of tokens) {
    const separator = token.indexOf("=")
    if (separator <= 0) throw new UsageError(`write arguments must be <path>=<file>, got: ${token}`)
    const path = token.slice(0, separator)
    const file = token.slice(separator + 1)
    if (file.length === 0) throw new UsageError(`write arguments must be <path>=<file>, got: ${token}`)
    if (seen.has(path)) throw new UsageError(`duplicate path in one write: ${path}`)
    seen.add(path)
    pairs.push({ path, file })
  }
  return pairs
}

/** Parse repeated `--expect <path>=<oid>` values into a path -> oid map, failing loudly on a malformed or repeated path. */
function parseExpectPairs(raw: readonly string[]): ReadonlyMap<string, Oid> {
  const result = new Map<string, Oid>()
  for (const entry of raw) {
    const separator = entry.indexOf("=")
    if (separator <= 0) throw new UsageError(`--expect must be <path>=<oid>, got: ${entry}`)
    const path = entry.slice(0, separator)
    const oid = entry.slice(separator + 1)
    if (oid.length === 0) throw new UsageError(`--expect must be <path>=<oid>, got: ${entry}`)
    if (result.has(path)) throw new UsageError(`--expect given twice for the same path: ${path}`)
    result.set(path, oid)
  }
  return result
}

/** A flag naming a path this invocation is not touching is a usage mistake, not a silent no-op. */
function assertTargetsKnown(
  flag: string,
  targets: Iterable<string>,
  knownPaths: ReadonlySet<string>,
  action: string,
): void {
  for (const path of targets) {
    if (!knownPaths.has(path)) throw new UsageError(`${flag} names a path not being ${action}: ${path}`)
  }
}

/** Parse repeated single-value flags (like `--create <path>`) into a set, failing loudly on a repeated path. */
function parseUniquePaths(flag: string, raw: readonly string[]): ReadonlySet<string> {
  const result = new Set<string>()
  for (const path of raw) {
    if (result.has(path)) throw new UsageError(`${flag} given twice for the same path: ${path}`)
    result.add(path)
  }
  return result
}

/** A path cannot claim both "must already hold this oid" (`--expect`) and "must be strictly absent" (`--create`). */
function assertNotContradictoryPrecondition(path: string, hasExpect: boolean, hasCreate: boolean): void {
  if (hasExpect && hasCreate) throw new UsageError(`--create and --expect both given for the same path: ${path}`)
}

/**
 * #gate:gitomic-explicit-anchor — require an explicit anchor (`--base`, `--expect`, or
 * `--create` where creation is valid) on every absolute write clause and standalone
 * `write`/`rm`/`mv` target so an unanchored write never silently overwrites intervening
 * commits at the live tip.
 */
function assertExplicitAnchor(
  verb: string,
  path: string,
  explicitBase: Oid | undefined,
  hasExpect: boolean,
  allowCreate: boolean,
  hasCreate = false,
): void {
  if (explicitBase !== undefined || hasExpect || (allowCreate && hasCreate)) return
  const expectShape = verb === "write" || verb === "rm" ? `${path}=<oid>` : "<oid>"
  const createShape = verb === "write" ? `--create ${path}` : "--create"
  const anchor = allowCreate
    ? `--base <oid>, --expect ${expectShape}, or ${createShape}`
    : `--base <oid> or --expect ${expectShape}`
  const effect = allowCreate ? "overwrite" : "act on"
  throw new UsageError(
    `${verb}: ${path} requires ${anchor} (without an explicit anchor, ${verb} would ${effect} intervening commits at the live tip)`,
  )
}

/**
 * `rm`/`mv`'s precondition for one path — shared by both verbs and `apply`'s
 * `rm`/`mv` clauses: an explicit oid wins, else auto-read the path's own
 * current oid. `undefined` means the path is genuinely absent, which the
 * caller must reject — unlike `put`, `rm`/`mv` require the path to exist.
 */
async function removalPrecondition(
  path: string,
  explicitExpect: Oid | undefined,
  snapshot: Snapshot,
): Promise<Oid | undefined> {
  return explicitExpect ?? (await snapshot.oid(path))
}

type ProjectOutcomeReceipt = { readonly ok: boolean; readonly kind: string; readonly error?: string }

/**
 * Hold the checkout lock of `checkoutPath` for a verb that writes its index or
 * working tree, or report the busy refusal and return undefined. The module is
 * loaded here, not at the top, so other verbs remain independent of native
 * checkout-lock availability.
 */
async function holdCheckoutLockFor(
  verb: string,
  checkoutPath: string,
  stderr: CliWriter,
  timeoutMs: number | undefined,
): Promise<CheckoutLock | undefined> {
  let lockModule: typeof import("./checkout-lock.js")
  try {
    lockModule = await import("./checkout-lock.ts")
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new RuntimeUnsupported(
      `${verb}: the native checkout lock could not load on ${process.platform} under ` +
        `${process.versions.bun === undefined ? `Node ${process.versions.node}` : `Bun ${process.versions.bun}`}; ` +
        `use a supported POSIX host with Bun or Node 24 and installed @bearly/flock native dependencies (loading failed: ${detail})`,
      { cause: error },
    )
  }
  const held = lockModule.holdCheckoutLock(checkoutPath, timeoutMs === undefined ? {} : { timeoutMs })
  if (held.ok) return held.lock
  stderr.write(`gitomic: ${held.error}\nkind=${held.kind} path=${held.path}\n`)
  return undefined
}

function isSameRepository(pathA: string, pathB: string): boolean {
  if (resolve(pathA) === resolve(pathB)) return true
  const commonDir = (path: string): string => {
    const result = spawnSync("git", ["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
    })
    const directory = result.stdout?.trim() ?? ""
    if (result.error !== undefined || result.status !== 0 || directory.length === 0) {
      const detail = result.error?.message || result.stderr?.trim() || "no common directory returned"
      throw new Error(
        `cannot inspect repository ${JSON.stringify(path)}: git rev-parse exited ${result.status ?? "without status"}: ${detail}`,
      )
    }
    return directory
  }
  return commonDir(pathA) === commonDir(pathB)
}

/**
 * A write verb's success output: the committed oid on its own line, or — with
 * `--json` — a one-line `{"oid":…,"retries":…,"written":…,"unchanged":[…],"report":[…]}`
 * receipt: how many CAS retries the landing took, whether a commit was made,
 * which named paths stayed as they were, and the repository gate's report (the
 * output contract for an agent scripting the door). In plain mode each report
 * line goes to stderr as `report: <line>`, so stdout stays the bare oid. In both
 * modes stderr names the paths that stayed as they were. A refusal is
 * unaffected: facts only on stderr, exit 3 or 4.
 *
 * When `--checkout` is given, the `--json` receipt also carries `projection: <kind>`
 * so a caller can inspect the projection outcome directly.
 */
function writeReceipt(
  stdout: CliWriter,
  stderr: CliWriter,
  committed: Committed,
  asJson: boolean,
  projectionOutcome?: ProjectOutcomeReceipt,
): void {
  const report = committed.report ?? []
  const unchanged = committed.unchanged ?? []
  const written = committed.written !== false
  if (!written || unchanged.length > 0) {
    const what = written ? "unchanged in this commit" : `nothing was written, unchanged at ${committed.oid}`
    stderr.write(`gitomic: ${[what, ...(unchanged.length === 0 ? [] : [unchanged.join(", ")])].join(": ")}\n`)
  }
  if (asJson) {
    const receipt: Record<string, unknown> = {
      oid: committed.oid,
      retries: committed.retries,
      written,
      unchanged,
      report,
    }
    if (projectionOutcome !== undefined) {
      receipt.projection = projectionOutcome.kind
    }
    stdout.write(`${JSON.stringify(receipt)}\n`)
    return
  }
  stdout.write(`${committed.oid}\n`)
  for (const line of report) stderr.write(`report: ${line}\n`)
}

async function projectAfterWrite(
  checkoutPath: string,
  to: Oid,
  repository: OpenOptions,
  startBase: Oid,
  expectedDirtyPaths: readonly string[],
  stderr: CliWriter,
): Promise<ProjectOutcomeReceipt> {
  const storeRef = repository.ref.startsWith("refs/heads/") ? repository.ref : `refs/heads/${repository.ref}`
  let isLocal: boolean
  try {
    isLocal = isSameRepository(checkoutPath, repository.repo)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    stderr.write(`gitomic: projection failed: ${message}\nkind=repository-inspection-failed\n`)
    return { ok: false, kind: "repository-inspection-failed", error: message }
  }

  let outcome: CheckoutSyncOutcome | RemoteFirstProjectionOutcome
  if (isLocal) {
    outcome = synchronizeCheckoutToCommit({
      repoRoot: checkoutPath,
      from: startBase,
      to,
      ref: storeRef,
      expectedDirtyPaths,
    })
  } else {
    outcome = await projectRemoteFirstFastForward({
      repoRoot: checkoutPath,
      to,
      ref: storeRef,
      remote: repository.remote ?? "origin",
      expectedDirtyPaths,
    })
  }

  if (!outcome.ok) {
    stderr.write(`gitomic: projection failed: ${outcome.error}\nkind=${outcome.kind}\n`)
    return { ok: false, kind: outcome.kind, error: outcome.error }
  }
  return { ok: true, kind: outcome.kind }
}

async function runProject(args: string[], stdout: CliWriter, stderr: CliWriter): Promise<number> {
  const { positionals, flags } = extractFlags(args, {
    "--remote": "value",
    "--ref": "value",
    "--timeout": "value",
    "--lock-timeout": "value",
  })
  const checkoutPath = requirePositional(positionals, 0, "<path>")
  assertNoExtraPositionals(positionals, 1, "<path>", "project")
  const remote = optionalStringFlag(flags, "--remote") ?? "origin"
  let ref = optionalStringFlag(flags, "--ref") ?? "refs/heads/main"
  if (!ref.startsWith("refs/heads/")) ref = `refs/heads/${ref}`

  const timeoutRaw = flags.get("--timeout")
  let timeoutMs: number | undefined
  if (timeoutRaw !== undefined) {
    if (typeof timeoutRaw !== "string" || !/^\d+$/u.test(timeoutRaw) || Number(timeoutRaw) <= 0) {
      throw new UsageError(`--timeout must be a positive integer in milliseconds, got ${JSON.stringify(timeoutRaw)}`)
    }
    timeoutMs = Number(timeoutRaw)
  }

  const lockTimeoutRaw = optionalStringFlag(flags, "--lock-timeout")
  const lockTimeoutMs = lockTimeoutRaw === undefined ? undefined : parseLockTimeout(lockTimeoutRaw)
  using checkoutLock = await holdCheckoutLockFor("project", checkoutPath, stderr, lockTimeoutMs)
  if (checkoutLock === undefined) return CHECKOUT_LOCK_BUSY
  const outcome = await projectCheckoutWithSetAside({
    repoRoot: checkoutPath,
    remote,
    ref,
    ...(timeoutMs !== undefined ? { remoteTimeoutMs: timeoutMs } : {}),
  })

  if (outcome.ok) {
    const repaired = ""
    // 39567: one line per path whose checkout bytes were an intermediate commit's blob of that path, replaced from
    // the index before the merge. The replaced bytes stay in history, so naming them loses nothing.
    for (const restored of outcome.kind === "synchronized" ? (outcome.restoredStaleRendering ?? []) : []) {
      stderr.write(
        `gitomic: restored stale rendering of ${restored.path} (blob of ${restored.commit.slice(0, 12)}) before projecting\n`,
      )
    }
    const preserved =
      outcome.kind === "set-aside"
        ? ` preserveRef=${outcome.preserveRef} localOnly=${JSON.stringify(outcome.localOnly)}`
        : ""
    stdout.write(`kind=${outcome.kind} local=${outcome.localTip ?? ""} to=${outcome.to ?? ""}${repaired}${preserved}\n`)
    return OK
  }

  if (outcome.kind === "set-aside-refused") {
    stderr.write(
      `${outcome.error}\nkind=${outcome.kind} local=${outcome.localTip ?? ""} to=${outcome.to ?? ""} preserveRef=${outcome.preserveRef ?? ""}\n`,
    )
    return CANDIDATE_REFUSED
  }

  if (PROJECT_LEAVES_UNSYNCHRONIZED[outcome.kind]) {
    const localOnlyStr =
      outcome.kind === "stranded-local-commits" ? ` localOnly=${JSON.stringify(outcome.localOnly)}` : ""
    const localTipStr = outcome.localTip ?? ""
    const toStr = "landedOid" in outcome ? outcome.landedOid : (outcome.to ?? "")
    stderr.write(`${outcome.error}\nkind=${outcome.kind} local=${localTipStr} to=${toStr}${localOnlyStr}\n`)
    return CANDIDATE_REFUSED
  }

  stderr.write(`gitomic: ${outcome.error}\nkind=${outcome.kind}\n`)
  return RUNTIME_ERROR
}

/**
 * Each refusal `gitomic project` can answer, placed: true exits CANDIDATE_REFUSED with the checkout left
 * unsynchronized, false is a runtime failure. Keyed by the outcome's own union, so a kind added later fails to compile
 * here until it is placed.
 */
const PROJECT_LEAVES_UNSYNCHRONIZED: {
  readonly [Kind in Extract<RemoteFirstProjectionOutcome, { readonly ok: false }>["kind"]]: boolean
} = {
  "stranded-local-commits": true,
  "landed-but-unsynchronized": true,
  "worktree-update-refused": true,
  "index-locked": true,
  "dirt-changed": true,
  "dirt-unverifiable": true,
  "wrong-branch": false,
  "authored-mismatch": false,
  "fetch-failed": false,
  "ancestry-unverifiable": false,
  "ref-advance-refused": false,
  "undo-failed": false,
}

type Attribution = { author: Ident | undefined; trailers: Trailer[] }

/** Parse `--author "Name <email>"` and each `--trailer Key=Value`; either one malformed is a usage error. */
function parseAttribution(author: string | undefined, trailerFlags: readonly string[]): Attribution {
  const trailers: Trailer[] = trailerFlags.map((flag) => {
    const equals = flag.indexOf("=")
    if (equals <= 0) throw new UsageError(`--trailer must be Key=Value, got ${JSON.stringify(flag)}`)
    return [flag.slice(0, equals), flag.slice(equals + 1)]
  })
  try {
    assertTrailers(trailers)
  } catch (error) {
    throw new UsageError(`--trailer: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (author === undefined) return { author: undefined, trailers }
  const match = /^(.+?) <([^<>]+)>$/u.exec(author)
  if (match === null) throw new UsageError(`--author must be "Name <email>", got ${JSON.stringify(author)}`)
  const ident = { name: match[1] ?? "", email: match[2] ?? "" }
  const problem = identProblem(ident)
  if (problem !== undefined) throw new UsageError(`--author ${problem}`)
  return { author: ident, trailers }
}

/**
 * The options every write verb passes to `apply`: the actor (ADR-0020 — `--author`, else the ident `git commit` would
 * record, resolved by `git var GIT_AUTHOR_IDENT`), the caller's trailers, and the repository's own declared gate.
 */
async function writeOptions(
  attribution: Attribution,
  repository: OpenedAddress,
  stderr: CliWriter,
): Promise<{ author?: Ident; trailers: Trailer[]; candidate: ReturnType<typeof repositoryCandidate> }> {
  const author = attribution.author ?? (await claimedAuthor(stderr))
  return {
    ...(author === undefined ? {} : { author }),
    trailers: attribution.trailers,
    candidate: repositoryCandidate({
      repo: repository.repo,
      ref: repository.ref,
      ...(repository.url === undefined ? {} : { url: repository.url }),
    }),
  }
}

/**
 * The author `git commit` would record in the caller's environment. A missing or unusable ident never stops the write
 * (ADR-0020): the commit is authored by gitomic's committer, and stderr says why.
 */
async function claimedAuthor(stderr: CliWriter): Promise<Ident | undefined> {
  const result = await resolveGitAuthor()
  if ("author" in result) return result.author
  stderr.write(`gitomic: ${result.problem}; authoring as the committer\n`)
  return undefined
}

// --- argument parsing ------------------------------------------------------

type FlagKind = "value" | "boolean" | "repeated"
type FlagValues = Map<string, string | true>
type RepeatedFlagValues = Map<string, string[]>

/**
 * Scan `args` for the `--flag value`, boolean `--flag`, and repeatable
 * `--flag value` (accumulating) options named in `spec`, returning their
 * values and the remaining positional arguments in order. A `-`-prefixed
 * token absent from `spec` fails loudly naming itself, rather than being
 * silently swallowed as a positional.
 */
function extractFlags(
  args: readonly string[],
  spec: Readonly<Record<string, FlagKind>>,
): { positionals: string[]; flags: FlagValues; repeated: RepeatedFlagValues } {
  const positionals: string[] = []
  const flags: FlagValues = new Map()
  const repeated: RepeatedFlagValues = new Map()
  const queue = [...args]
  while (queue.length > 0) {
    const token = queue.shift()
    if (token === undefined) break
    const kind = spec[token]
    if (kind === undefined) {
      if (token.startsWith("-") && token !== "-") {
        const hint = (token === "--limit" || token.startsWith("--limit=")) && "-n" in spec ? " (use -n <count>)" : ""
        throw new UsageError(`unrecognized flag: ${token}${hint}`)
      }
      positionals.push(token)
      continue
    }
    if (kind === "boolean") {
      flags.set(token, true)
      continue
    }
    const value = queue.shift()
    if (value === undefined) throw new UsageError(`${token} requires a value`)
    if (kind === "repeated") {
      const existing = repeated.get(token)
      if (existing === undefined) repeated.set(token, [value])
      else existing.push(value)
    } else {
      flags.set(token, value)
    }
  }
  return { positionals, flags, repeated }
}

function requirePositional(positionals: readonly string[], index: number, label: string): string {
  const value = positionals.at(index)
  if (value === undefined) throw new UsageError(`missing ${label}`)
  return value
}

function optionalStringFlag(flags: ReadonlyMap<string, string | true>, flag: string): string | undefined {
  const value = flags.get(flag)
  if (value === undefined) return undefined
  if (value === true) throw new UsageError(`${flag} requires a value`)
  return value
}

function requireStringFlag(flags: ReadonlyMap<string, string | true>, flag: string, label: string): string {
  const value = optionalStringFlag(flags, flag)
  if (value === undefined) throw new UsageError(`missing ${label}`)
  return value
}

/**
 * The commit-message flag (`-m`), declared "repeated" in a verb's flag spec:
 * repeated values join as paragraphs with a blank line, exactly as git joins
 * repeated -m (29414 for apply, 29417 for write/rm/mv). Every verb reads its
 * message through here so they all agree.
 */
function requireMessageFlag(repeated: RepeatedFlagValues): string {
  const values = repeated.get("-m")
  if (values === undefined || values.length === 0) throw new UsageError("missing -m <message>")
  return values.join("\n\n")
}

function describeAddress(address: string, at: string | undefined): string {
  return at === undefined ? address : `${address} at ${at}`
}

/**
 * Read all of stdin and decode it as UTF-8, failing loudly (naming the
 * subject, per gitomic's own {@link decodeUtf8}) rather than letting a
 * lenient decode silently replace invalid bytes with substitution
 * characters — gitomic v1 values are UTF-8 strings, never mangled ones.
 */
async function readStdin(stdin: CliStdin): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk))
  }
  return decodeUtf8(Buffer.concat(chunks), "stdin content")
}

/** Read one `write` pair's `<file>` from the local filesystem, failing loudly on either an unreadable file or invalid UTF-8. */
// --- trust -------------------------------------------------------------------

/** Print the declaration at the address's tip, then record its blob as trusted (the order the verb promises). */
async function runTrust(args: string[], stdout: CliWriter, source: AddressSource): Promise<number> {
  const { positionals } = extractFlags(args, {})
  const address = requirePositional(positionals, 0, "<address>")
  if (positionals.length > 1) throw new UsageError(`trust takes one <address>; got ${positionals.length} arguments`)
  using repository = await openAddressFor(address, source)
  const tip = await (await openReader(repository)).head()
  const declaration = await readRepositoryDeclaration(repository.repo, tip)
  if (declaration === undefined) {
    throw new Error(`${address} declares no ${CANDIDATE_CONFIG} at ${tip}; nothing to trust`)
  }
  stdout.write(`${CANDIDATE_CONFIG} ${declaration.blob} at ${tip} declares:\n`)
  for (const line of declaration.lines) stdout.write(`  ${line}\n`)
  const scope = { repo: repository.repo, ...(repository.url === undefined ? {} : { url: repository.url }) }
  const recorded = await trustDeclaration(scope, declaration.blob)
  stdout.write(`trusted: ${recorded.key} = ${declaration.blob} (${recorded.file} git config)\n`)
  return OK
}

// --- opening the address ---------------------------------------------------

/**
 * A write addressed to a checkout of a repository whose base declares `[publish]` lands on the checkout's local ref and
 * pushes nothing (hh, 2026-09-25: `gitomic apply /hh#main` held every km write for 17 minutes). It is refused as an addressing
 * error, exit 2, naming the one form that writes the remote. The declaration is read at the write's base, the commit the
 * gate reads too. A checkout is a path or a file:// URL to a non-bare repository; a bare repository is where writes land,
 * a URL to anything else is the remote, and a branch `[publish]` does not name is not refused.
 */
async function refuseCheckoutOfPublishedRepository(
  repository: OpenedAddress,
  store: { at(commit: Oid): Snapshot },
  base: Oid,
): Promise<void> {
  const checkout =
    repository.url === undefined
      ? repository.repo
      : repository.url.startsWith("file://")
        ? fileURLToPath(repository.url)
        : undefined
  if (checkout === undefined || !(await store.at(base).has(CANDIDATE_CONFIG))) return
  const publish = await readPublishDeclaration(repository.repo, base)
  const branch = repository.ref.replace(/^refs\/heads\//u, "")
  if (publish === undefined || publish.branch !== branch) return
  const bare = await runGit(["-C", checkout, "rev-parse", "--is-bare-repository"])
  if (bare.code !== 0) {
    throw new Error(`cannot tell whether ${checkout} is a checkout: ${bare.stderr.toString("utf8").trim()}`)
  }
  if (bare.stdout.toString("utf8").trim() === "true") return
  const declared = `${checkout} publishes through remote '${publish.remote}' (${CANDIDATE_CONFIG} [publish] at base ${base})`
  const configured = await runGit(["-C", checkout, "config", "--get", `remote.${publish.remote}.url`])
  if (configured.code === 1 && configured.stdout.length === 0) {
    throw new UsageError(
      `${declared}, but remote.${publish.remote}.url is not set in ${checkout}, so there is no address to name; ` +
        `configure it, then write with gitomic apply '<remote.${publish.remote}.url>#${publish.branch}' --base <oid> ` +
        "--writer '@seat' -m <message> put <path> <file>",
    )
  }
  if (configured.code !== 0) {
    throw new Error(
      `cannot read remote.${publish.remote}.url in ${checkout}: ${configured.stderr.toString("utf8").trim()}`,
    )
  }
  const url = configured.stdout.toString("utf8").trim()
  throw new UsageError(
    `${declared}, so a write addressed to the checkout would land on its local ${publish.branch} and push nothing. ` +
      `Write to the remote instead: gitomic apply '${url}#${publish.branch}' --base <oid> --writer '@seat' ` +
      "-m <message> put <path> <file>",
  )
}

/** An opened address: the store options, plus the URL when `repo` is a throwaway clone of a remote. */
type OpenedAddress = OpenOptions & Disposable & { readonly ref: string; readonly url?: string }

/** One CLI selection point; a failed local open never selects a remote. */
/** What a verb opens its address with: an injected backend, or the kept-copy directory for a URL address. */
type AddressSource = { readonly backend?: GitomicBackend; readonly cacheDir?: string; readonly stderr?: CliWriter }

async function openAddressFor(address: string, { backend, cacheDir, stderr }: AddressSource): Promise<OpenedAddress> {
  const { repo, ref } = parseAddressOrUsageError(address)
  const local = { repo, ref, ...(backend === undefined ? {} : { backend }), [Symbol.dispose]() {} }
  if (backend !== undefined) return local
  const drivePath = /^[A-Za-z]:[\\\\/]/.test(repo)
  const remote = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(repo) || (!drivePath && /^[^/\\\\:]+:/.test(repo))
  if (!remote) return local
  // Given a kept-copy directory, a refusal to open it (unwritable, foreign or non-bare) propagates:
  // never a silent fall back to a temporary clone.
  if (cacheDir !== undefined) {
    // Sweep before the open, so a copy whose source vanished is named by the clone that follows.
    await sweepDeadKeptCopies(cacheDir, (line) => (stderr ?? process.stderr).write(line))
  }
  const repository = await openRemoteRepository(repo, cacheDir === undefined ? {} : { cacheDir })
  if (cacheDir !== undefined) await maintainKeptCopy(repository.repo, stderr ?? process.stderr)
  return { ...repository, ref, url: repo, [Symbol.dispose]: () => repository[Symbol.dispose]() }
}

/** Each git command of a kept copy's upkeep stops after this; the command then runs on the copy as it is. */
export const KEPT_COPY_MAINTAIN_TIMEOUT_MS = 60_000

/**
 * The CLI owns the kept copies under its cache directory, so it is their maintainer (hh 33853, @chief 4824ecaa): before
 * a command reads a copy that needs it, it runs the shared non-pruning {@link maintainStore}. Git's own lock files keep
 * it to one maintainer per copy; a command that loses that race, times out, or meets any other refusal names the store
 * and the step in one stderr line and runs on the copy as it is, without waiting. It packs one batch of the loose
 * objects a fetch leaves behind (git's loose-objects task, hh 33875) inside the same bound, and prunes nothing. Only
 * the kept copy is touched, never the origin it was cloned from.
 */
async function maintainKeptCopy(repo: string, stderr: CliWriter): Promise<void> {
  const reason = keptStoreMaintenanceReason(repo)
  if (reason === undefined) return
  let result: StoreMaintenance
  try {
    result = await maintainStore(repo, { timeoutMs: KEPT_COPY_MAINTAIN_TIMEOUT_MS })
  } catch (error) {
    stderr.write(
      `gitomic: kept copy ${repo} not maintained (${reason}): ${(error instanceof Error ? error.message : String(error)).replace(/\s*\n\s*/gu, " | ")}; continuing\n`,
    )
    return
  }
  if (result.outcome === "maintained" || result.outcome === "empty") return
  const detail =
    result.outcome === "graph-disabled"
      ? `graph-disabled: ${result.reason}`
      : `${result.step} ${result.code === "timeout" ? `timed out after ${KEPT_COPY_MAINTAIN_TIMEOUT_MS} ms` : `failed (${result.code})`}: ${result.detail}`
  // One line, whatever git printed: its own stderr can span several.
  stderr.write(
    `gitomic: kept copy ${repo} not maintained (${reason}): ${detail.replace(/\s*\n\s*/gu, " | ")}; continuing\n`,
  )
}

const CACHE_DIR_HELP =
  "--cache-dir <dir> (or GITOMIC_CACHE_DIR): keep one bare repository per URL address in <dir>, created if absent,\n" +
  "so a URL is cloned once and later commands fetch only what changed. The copy is keyed by the URL text: another\n" +
  "spelling of the same remote makes a second copy. Without it, each command clones to a temporary directory.\n"

/**
 * The kept-copy directory for URL addresses: `--cache-dir <dir>` (removed from `args`), else `GITOMIC_CACHE_DIR`;
 * an empty variable is unset. It must be absolute: seats run from many working directories, and a relative one
 * would scatter copies. Unset: a temporary clone per command, removed on exit.
 */
function remoteCacheDir(args: string[], env: Readonly<Record<string, string | undefined>>): string | undefined {
  const at = args.indexOf("--cache-dir")
  let dir: string | undefined
  let origin = "GITOMIC_CACHE_DIR"
  if (at !== -1) {
    dir = args[at + 1]
    if (dir === undefined) throw new UsageError("--cache-dir requires a value")
    args.splice(at, 2)
    if (args.includes("--cache-dir")) throw new UsageError("--cache-dir may be given once")
    origin = "--cache-dir"
  } else {
    const fromEnv = env["GITOMIC_CACHE_DIR"]
    dir = fromEnv === "" ? undefined : fromEnv
  }
  if (dir === undefined) return undefined
  if (!isAbsolute(dir)) throw new UsageError(`${origin} must be an absolute path, got ${JSON.stringify(dir)}`)
  return dir
}

function parseAddressOrUsageError(address: string): Address {
  try {
    return parseAddress(address)
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error))
  }
}

// --- errors and exit codes --------------------------------------------------

class UsageError extends Error {
  override readonly name = "UsageError"
}

/** This runtime cannot do what the verb needs; another runtime can. Nothing was written. */
class RuntimeUnsupported extends Error {
  override readonly name = "RuntimeUnsupported"
}

/** Facts only (R8): kind, path, the anchor, what was found, the two commits. No owner, role, or remediation. */
function formatEditDoesNotApply(error: EditDoesNotApply): string {
  const expected = error.expected ?? "absent"
  const actual = error.actual ?? "absent"
  return (
    `${error.message}\n` +
    `kind=${error.kind} editIndex=${error.editIndex} path=${error.path} ` +
    `precondition=${error.preconditionType} expected=${expected} actual=${actual} ` +
    `base=${error.base} head=${error.head}\n`
  )
}

/** Preserve the standard combined-error shapes, including contextual history wrappers. */
function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  if (error instanceof AggregateError) return [error.message, ...error.errors.map(describeFailure)].join("\n")
  // TypeScript can supply a SuppressedError polyfill on Node versions without
  // the global constructor, so use its standard Error shape rather than instanceof.
  if (error.name === "SuppressedError" && "error" in error && "suppressed" in error) {
    return [error.message, describeFailure(error.error), describeFailure(error.suppressed)].join("\n")
  }
  if (
    error.cause instanceof Error &&
    (error.cause instanceof AggregateError || error.cause.name === "SuppressedError")
  ) {
    return `${error.message}\n${describeFailure(error.cause)}`
  }
  return error.message
}

/** Facts only: post-unknown readback state, observed/expected tips, candidate and base commits (#44116). */
function formatPublicationUnknown(error: PublicationUnknown): string {
  const fields: string[] = [`verified=${error.verified}`]
  if (error.attempt !== undefined) {
    if ("observed" in error.attempt && error.attempt.observed !== undefined) {
      fields.push(`observed=${error.attempt.observed ?? "absent"}`)
    }
    fields.push(`expected=${error.attempt.expected ?? "absent"}`)
    fields.push(`candidate=${error.attempt.candidate}`)
    fields.push(`base=${error.attempt.base}`)
  }
  return `gitomic: ${error.message}\n${fields.join(" ")}\n`
}

function reportError(error: unknown, stderr: CliWriter): number {
  if (error instanceof UsageError || error instanceof WholeFileReplaceError) {
    stderr.write(`gitomic: ${error.message}\n`)
    return USAGE_ERROR
  }
  if (error instanceof RelativeOnlyEditRefused) {
    stderr.write(`${error.message}\n`)
    return USAGE_ERROR
  }
  if (error instanceof EditDoesNotApply) {
    stderr.write(formatEditDoesNotApply(error))
    return PRECONDITION_REFUSED
  }
  if (error instanceof CandidateRefused) {
    stderr.write(`${error.message}\ncode=${error.code} base=${error.base} reasons=${JSON.stringify(error.reasons)}\n`)
    return CANDIDATE_REFUSED
  }
  if (error instanceof RuntimeUnsupported) {
    stderr.write(`gitomic: ${error.message}\nkind=runtime-unsupported\n`)
    return RUNTIME_UNSUPPORTED
  }
  if (error instanceof PublicationUnknown) {
    stderr.write(formatPublicationUnknown(error))
    return RUNTIME_ERROR
  }
  stderr.write(`gitomic: ${describeFailure(error)}\n`)
  return RUNTIME_ERROR
}

// The process entry never calls `process.exit`: past the kernel's pipe buffer a
// write is still pending when `main` returns, and exiting there hands the reader
// a truncated value with exit 0 (25382). @bearly/cli-process sets the exit code
// and lets stdout and stderr drain, and names an EPIPE from a reader that closed
// early as this command's failure (exit 1, RUNTIME_ERROR).
if (import.meta.main) {
  routeConsoleToStreams()
  await runCliProcess("gitomic", main)
}
