// Run under Bun by kept-processes.test.ts: one commit through the shell backend, then its compare-and-swap onto
// refs/heads/main, printed as one JSON line. `gitExecutable` is a wrapper whose `update-ref --stdin` may kill this
// process at a chosen step of the ref transaction (fixtures/kept-crash-update-ref.mjs). The input is fixed, so a
// second run writes the same commit id: that run is the retry.
//
//   bun kept-crash-witness.ts <bare-repo> <parent-commit> <git-executable>
import { createShellBackend } from "../../src/index.js"

const [repo, parent, gitExecutable] = process.argv.slice(2)
if (repo === undefined || parent === undefined || gitExecutable === undefined) {
  throw new Error("usage: kept-crash-witness.ts <bare-repo> <parent-commit> <git-executable>")
}

const shell = createShellBackend({ gitExecutable })
const commit = await shell.writeCommit(repo, {
  parent,
  changes: new Map<string, string>([
    ["a/b/c.md", "written before the crash\n"],
    ["a/d.md", "a sibling one level up\n"],
    ["e.md", "at the root\n"],
  ]),
  time: 1_795_980_000,
  writer: "dev-14",
  instance: "kept-crash-witness",
  seq: 1,
  message: "kept crash witness",
})
const cas = await shell.compareAndSwap(repo, "refs/heads/main", commit, parent)
process.stdout.write(`${JSON.stringify({ commit, cas })}\n`)
