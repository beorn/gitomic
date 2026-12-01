// @failure 2026-12-01 (#38805): one buffered `git rev-list` history read is decoded in a single synchronous pass.
//          On the live state repo a 207k-commit chain held the event loop for 662 ms in one block; under a batch
//          of writes those blocks chained with no idle gap and a daemon `km.ping` was not read for 15.4 s.
// @level   l0
// @consumer the daemon's occupancy-lag `sync=` reading and #38805's 500 ms ping bound.
// @testonly none: the real decode over real rev-list bytes; a timer proves the loop is handed back.
import { describe, expect, test } from "vitest"
import { decodeHistoryOutput } from "../src/shell.ts"

const oid = (index: number): string => index.toString(16).padStart(40, "0")

/** One `git rev-list --format=%H%x00%P%x00%ct%x00%an%x00%ae%x00%cn%x00%ce%x00%B%x00` record. */
function revListBytes(commits: number): Uint8Array {
  const fields: string[] = []
  for (let index = 0; index < commits; index += 1) {
    fields.push(
      `\n${oid(index)}`,
      index === 0 ? "" : oid(index - 1),
      String(1_700_000_000 + index),
      "Author",
      "author@example.invalid",
      "Committer",
      "committer@example.invalid",
      `subject ${String(index)}\n`,
    )
  }
  return Buffer.from(fields.join("\0") + "\0", "utf8")
}

const COMMITS = 30_000

describe("#38805: the history decode hands the loop back between slices", () => {
  test("a macrotask runs while a large history decodes, and the records are unchanged", async () => {
    const bytes = revListBytes(COMMITS)
    let ranDuringDecode = false
    const timer = setTimeout(() => {
      ranDuringDecode = true
    }, 0)
    const commits = await decodeHistoryOutput(bytes)
    clearTimeout(timer)

    // The requirement: a timer (and so a socket reader) gets the loop while one long history is decoded.
    expect(ranDuringDecode, "no macrotask ran during the decode: the whole history was one synchronous pass").toBe(true)
    // The decode itself is unchanged: every record, in rev-list order, with its own fields.
    expect(commits).toHaveLength(COMMITS)
    expect(commits[0]?.oid).toBe(oid(0))
    expect(commits[0]?.parents).toEqual([])
    expect(commits[COMMITS - 1]?.oid).toBe(oid(COMMITS - 1))
    expect(commits[COMMITS - 1]?.parents).toEqual([oid(COMMITS - 2)])
    expect(commits[COMMITS - 1]?.message).toBe(`subject ${String(COMMITS - 1)}\n`)
  })

  test("a trailing record and a malformed field count are still refused", async () => {
    await expect(decodeHistoryOutput(Buffer.from(`${oid(1)}\0trailing-data`, "utf8"))).rejects.toThrow(
      /trailing history data|malformed history record/,
    )
  })
})
