import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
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
  /** hh #42690 C: `km daemon recover-checkout` undoing a journaled stage the checkout's ref has moved past. */
  | "recoverCheckout"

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

/** Appends one line for `write` under `gitCommonDir`; never throws, returns the WARN if emitted. */
export function journalIndexWrite(gitCommonDir: string, write: IndexWrite, at: Date = new Date()): string | undefined {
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
    return undefined
  } catch (cause) {
    return sayIndexJournalUnavailable(path, (cause as Error).message, write)
  }
}

/** Says once per process, on stderr, why `write` was not journaled for `target`; the write proceeds. */
export function sayIndexJournalUnavailable(target: string, reason: string, write?: IndexWrite): string | undefined {
  if (failureSaid) return undefined
  failureSaid = true
  const op = write === undefined ? "index-journal" : `${write.site}/${write.command}`
  const warning = `WARN gitomic index-journal: index write not journaled at ${target} (${op}): ${reason}; replay evidence missing for checkout recovery; check journal path and permissions at ${target} (said once; the write proceeds)`
  process.stderr.write(`${warning}\n`)
  return warning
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

/** One journal line as written by {@link journalIndexWrite}. */
export type IndexJournalLine = IndexWrite & {
  readonly schema: typeof INDEX_WRITES_SCHEMA
  readonly at: string
  readonly pid: number
  readonly ppid: number
  readonly argv: string
  /** How many paths the write named; `paths` holds at most INDEX_JOURNAL_PATHS_MAX of them. */
  readonly pathCount: number
  readonly paths: readonly string[]
}

/**
 * The newest day file of a checkout's journal (hh #42690 C, @cto 0fbd92d2). `absent` means gitomic never journaled a
 * write here (no directory, or no day file); `unreadable` names the file and the line or error, and is never read as
 * absent or empty: a reader that decides what to do from the journal must refuse on it.
 */
export type IndexJournalRead =
  | { readonly kind: "absent"; readonly dir: string }
  | { readonly kind: "unreadable"; readonly path: string; readonly error: string }
  | { readonly kind: "read"; readonly path: string; readonly lines: readonly IndexJournalLine[] }

/** Reads the newest day file under `<gitCommonDir>/gitomic/`, oldest line first. Never throws. */
export function readIndexJournal(gitCommonDir: string): IndexJournalRead {
  const dir = join(gitCommonDir, "gitomic")
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent", dir }
    return { kind: "unreadable", path: dir, error: (cause as Error).message }
  }
  const newest = names
    .filter((name) => DAY_FILE.test(name))
    .sort()
    .at(-1)
  if (newest === undefined) return { kind: "absent", dir }
  const path = join(dir, newest)
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (cause) {
    return { kind: "unreadable", path, error: (cause as Error).message }
  }
  const lines: IndexJournalLine[] = []
  const raw = text.split("\n")
  for (let index = 0; index < raw.length; index++) {
    const record = raw[index] ?? ""
    if (record === "" && index === raw.length - 1) break
    const problem = journalLineProblem(record)
    if (typeof problem === "string") return { kind: "unreadable", path, error: `line ${index + 1}: ${problem}` }
    lines.push(problem)
  }
  return { kind: "read", path, lines }
}

function journalLineProblem(record: string): IndexJournalLine | string {
  let parsed: unknown
  try {
    parsed = JSON.parse(record)
  } catch (cause) {
    return `not JSON (${(cause as Error).message}): ${record.slice(0, 120)}`
  }
  const line = parsed as Partial<Record<keyof IndexJournalLine, unknown>> | null
  if (line === null || typeof line !== "object") return "not an object"
  if (line.schema !== INDEX_WRITES_SCHEMA) return `schema ${JSON.stringify(line.schema)}, not ${INDEX_WRITES_SCHEMA}`
  if (typeof line.site !== "string" || typeof line.command !== "string") return "no site or command"
  if (typeof line.pid !== "number" || typeof line.pathCount !== "number") return "no pid or pathCount"
  if (!Array.isArray(line.paths) || !line.paths.every((path) => typeof path === "string")) return "paths not a list"
  for (const key of ["ref", "from", "to"] as const) {
    if (line[key] !== undefined && typeof line[key] !== "string") return `${key} not a string`
  }
  return parsed as IndexJournalLine
}
