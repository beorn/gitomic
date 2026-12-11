/**
 * @failure hh #42693: live 2026-12-09 05:40Z a landing was staged into /hh's real index over an older HEAD and no log
 *          named the writer. gitomic now journals each of its real-index writes; these rows hold its bounds.
 * @ruling @cto eecd120f (#42693): argv capped near 512 characters, paths by name only, 14 days kept and pruned by the
 *         writer, a failure said once on stderr and never blocking the write.
 * @level l1 - temp directories; no git
 * @testonly none
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test, vi } from "vitest"
import {
  INDEX_JOURNAL_ARGV_MAX,
  INDEX_JOURNAL_PATHS_MAX,
  indexWritesPath,
  journalIndexWrite,
  pruneIndexJournal,
  readIndexJournal,
} from "../src/index-journal.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) {
    chmodSync(root, 0o755)
    rmSync(root, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
})

function commonDir(): string {
  const root = mkdtempSync(join(tmpdir(), "gitomic-index-journal-"))
  roots.push(root)
  return root
}

const lines = (path: string): Record<string, unknown>[] =>
  readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>)

describe("#42693: the real-index write journal", () => {
  test("one line names the process, site, commits and paths; argv and paths are capped", () => {
    const dir = commonDir()
    const at = new Date("2026-12-09T05:40:00Z")
    const argv = process.argv
    process.argv = ["bun", "x".repeat(2000)]
    try {
      const paths = Array.from({ length: INDEX_JOURNAL_PATHS_MAX + 7 }, (_, n) => `p/${n}.md`)
      journalIndexWrite(
        dir,
        { site: "projectFetchedCommit", command: "read-tree -m -u", ref: "refs/heads/main", from: "a", to: "b", paths },
        at,
      )
    } finally {
      process.argv = argv
    }
    const [line] = lines(indexWritesPath(dir, at))
    expect(line).toMatchObject({
      schema: "index-writes/1",
      pid: process.pid,
      ppid: process.ppid,
      site: "projectFetchedCommit",
    })
    expect(line).toMatchObject({ ref: "refs/heads/main", from: "a", to: "b", pathCount: INDEX_JOURNAL_PATHS_MAX + 7 })
    expect((line?.["paths"] as string[]).length).toBe(INDEX_JOURNAL_PATHS_MAX)
    expect((line?.["argv"] as string).length).toBe(INDEX_JOURNAL_ARGV_MAX + 1)
  })

  test("the first write of a day prunes day files older than 14 days and keeps the rest", () => {
    const dir = commonDir()
    const journal = join(dir, "gitomic")
    mkdirSync(journal, { recursive: true })
    for (const day of ["2026-11-20", "2026-11-25", "2026-11-26", "2026-12-08"]) {
      writeFileSync(join(journal, `index-writes.${day}.jsonl`), "{}\n")
    }
    writeFileSync(join(journal, "lease-rejections.2026-11-01.jsonl"), "{}\n")
    journalIndexWrite(
      dir,
      { site: "stageAuthoredPaths", command: "update-index --add --remove" },
      new Date("2026-12-09T00:00:01Z"),
    )
    expect(existsSync(join(journal, "index-writes.2026-11-20.jsonl"))).toBe(false)
    expect(existsSync(join(journal, "index-writes.2026-11-25.jsonl"))).toBe(true)
    expect(existsSync(join(journal, "index-writes.2026-12-08.jsonl"))).toBe(true)
    expect(existsSync(join(journal, "lease-rejections.2026-11-01.jsonl"))).toBe(true)
    expect(pruneIndexJournal(journal, new Date("2026-12-09T00:00:01Z"))).toEqual([])
  })

  test("a journal that cannot be written emits one WARN with journal, op, missing replay evidence, and permissions check", async () => {
    const dir = commonDir()
    chmodSync(dir, 0o500)
    const said = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    const first = journalIndexWrite(dir, { site: "carryIndexTo", command: "read-tree -m -u" })
    const second = journalIndexWrite(dir, { site: "carryIndexTo", command: "read-tree -m -u" })
    const notices = said.mock.calls.map(([text]) => String(text)).filter((text) => text.includes("not journaled"))
    expect(notices).toHaveLength(1)
    expect(first).toBe(notices[0]?.trim())
    expect(second).toBeUndefined()
    expect(notices[0]).toMatch(/^WARN gitomic index-journal: index write not journaled at /u)
    expect(notices[0]).toContain("carryIndexTo/read-tree -m -u")
    expect(notices[0]).toContain("replay evidence missing for checkout recovery")
    expect(notices[0]).toContain(`check journal path and permissions at ${dir}`)
    expect(notices[0]).toContain("(said once; the write proceeds)")
    // Both failure branches share the single WARN formatter and once-per-process gate.
    vi.resetModules()
    const fresh = await import("../src/index-journal.ts")
    const unavailable = fresh.sayIndexJournalUnavailable("/repo", "git common dir unreadable", {
      site: "stageAuthoredPaths",
      command: "update-index",
    })
    expect(unavailable).toMatch(
      /^WARN gitomic index-journal: index write not journaled at \/repo \(stageAuthoredPaths\/update-index\): git common dir unreadable; replay evidence missing for checkout recovery; check journal path and permissions at \/repo/u,
    )
    expect(fresh.journalIndexWrite(dir, { site: "carryIndexTo", command: "read-tree -m -u" })).toBeUndefined()
  })
})

describe("#42690 C: reading the journal back", () => {
  test("absent without a day file; the newest day file's lines in order; a broken line is unreadable, naming it", () => {
    const dir = commonDir()
    expect(readIndexJournal(dir)).toMatchObject({ kind: "absent" })
    const day1 = new Date("2026-12-08T23:59:00Z")
    const day2 = new Date("2026-12-09T00:01:00Z")
    journalIndexWrite(dir, { site: "carryIndexTo", command: "read-tree -m -u" }, day1)
    journalIndexWrite(
      dir,
      { site: "stageAuthoredPaths", command: "update-index", from: "a", to: "b", paths: ["x"] },
      day2,
    )
    journalIndexWrite(dir, { site: "projectFetchedCommit", command: "read-tree -m -u", from: "a", to: "b" }, day2)
    const read = readIndexJournal(dir)
    if (read.kind !== "read") throw new Error(JSON.stringify(read))
    expect(read.path).toBe(indexWritesPath(dir, day2))
    expect(read.lines.map((line) => line.site)).toEqual(["stageAuthoredPaths", "projectFetchedCommit"])
    expect(read.lines[0]).toMatchObject({ from: "a", to: "b", paths: ["x"], pathCount: 1 })
    writeFileSync(indexWritesPath(dir, day2), '{"schema":"index-writes/1","site":"stag', { flag: "a" })
    const broken = readIndexJournal(dir)
    expect(broken).toMatchObject({ kind: "unreadable", path: indexWritesPath(dir, day2) })
    if (broken.kind !== "unreadable") throw new Error("unreachable")
    expect(broken.error).toMatch(/^line 3: not JSON/u)
  })
})
