import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"

/**
 * The journal of gitomic's writes to a checkout's REAL index (hh #42693, @cto eecd120f). Live 2026-12-09 05:40Z
 * something staged a landing into /hh's index over an older HEAD and no log named the writer. Every real-index write
 * gitomic makes (staging authored paths, a checkout merge, a rollback) appends one JSON line here BEFORE it runs, so
 * a recurrence names the process, its argv, the call site, the ref, the commits and the paths.
 *
 * Reading a quiet journal (decided on #42693 before any recurrence): it covers ONLY gitomic's writers. A stage with no
 * line in its window was written outside gitomic (a raw git in the checkout), and the next step is a process-level
 * trace, not more gitomic code.
 *
 * Bounds: files are per UTC day under `<git common dir>/gitomic/`; the first write of a day prunes day files older
 * than INDEX_JOURNAL_KEEP_DAYS; argv is capped at INDEX_JOURNAL_ARGV_MAX characters; paths are names only, at most
 * INDEX_JOURNAL_PATHS_MAX of them plus their count. It is diagnostic: a write that fails is said once per process on
 * stderr and never blocks the index write it records.
 */
export const INDEX_WRITES_SCHEMA = "index-writes/1"
export const INDEX_JOURNAL_KEEP_DAYS = 14
export const INDEX_JOURNAL_ARGV_MAX = 512
export const INDEX_JOURNAL_PATHS_MAX = 50

/** The call site that writes the index, named as the function that runs the git command. */
export type IndexWriteSite =
  | "stageAuthoredPaths"
  | "unstageAuthoredPaths"
  | "carryIndexTo"
  | "synchronizeCheckoutToCommit"
  | "projectFetchedCommit"
  | "restoreCheckoutToRef"
  | "projectCheckoutWithSetAside"

export type IndexWrite = {
  readonly site: IndexWriteSite
  /** The git command about to run, without its paths (those are in `paths`). */
  readonly command: string
  readonly ref?: string | undefined
  readonly from?: string | undefined
  readonly to?: string | undefined
  readonly paths?: readonly string[] | undefined
}

const DAY_FILE = /^index-writes\.(\d{4}-\d{2}-\d{2})\.jsonl$/u
let failureSaid = false

/** The day file a write at `at` belongs to. */
export function indexWritesPath(gitCommonDir: string, at: Date): string {
  return join(gitCommonDir, "gitomic", `index-writes.${at.toISOString().slice(0, 10)}.jsonl`)
}

/** Appends one line for `write` in the checkout whose common git dir is `gitCommonDir`. Never throws. */
export function journalIndexWrite(gitCommonDir: string, write: IndexWrite, at: Date = new Date()): void {
  const path = indexWritesPath(gitCommonDir, at)
  const argv = process.argv.join(" ")
  const paths = write.paths ?? []
  const line = {
    schema: INDEX_WRITES_SCHEMA,
    at: at.toISOString(),
    pid: process.pid,
    ppid: process.ppid,
    argv: argv.length > INDEX_JOURNAL_ARGV_MAX ? `${argv.slice(0, INDEX_JOURNAL_ARGV_MAX)}…` : argv,
    site: write.site,
    command: write.command,
    ...(write.ref === undefined ? {} : { ref: write.ref }),
    ...(write.from === undefined ? {} : { from: write.from }),
    ...(write.to === undefined ? {} : { to: write.to }),
    pathCount: paths.length,
    paths: paths.slice(0, INDEX_JOURNAL_PATHS_MAX),
  }
  try {
    const dir = join(gitCommonDir, "gitomic")
    const firstOfDay = !existsSync(path)
    mkdirSync(dir, { recursive: true })
    appendFileSync(path, `${JSON.stringify(line)}\n`, "utf8")
    if (firstOfDay) pruneIndexJournal(dir, at)
  } catch (cause) {
    if (failureSaid) return
    failureSaid = true
    process.stderr.write(
      `gitomic: index write not journaled at ${path}: ${(cause as Error).message} (said once; the write proceeds)\n`,
    )
  }
}

/** Says once per process, on stderr, that the journal cannot be written for `repoRoot`; the write proceeds. */
export function sayIndexJournalUnavailable(repoRoot: string, reason: string): void {
  if (failureSaid) return
  failureSaid = true
  process.stderr.write(
    `gitomic: index writes in ${repoRoot} not journaled: ${reason} (said once; the write proceeds)\n`,
  )
}

/** Removes day files older than INDEX_JOURNAL_KEEP_DAYS before `at`; returns the names removed. */
export function pruneIndexJournal(dir: string, at: Date): string[] {
  const cutoff = new Date(at.getTime() - INDEX_JOURNAL_KEEP_DAYS * 86_400_000).toISOString().slice(0, 10)
  const removed: string[] = []
  for (const name of readdirSync(dir)) {
    const day = DAY_FILE.exec(name)?.[1]
    if (day === undefined || day >= cutoff) continue
    // raw-delete-allow: this journal's own expired day file, pruned by the code that writes it (@cto eecd120f)
    rmSync(join(dir, name), { force: true })
    removed.push(name)
  }
  return removed
}
