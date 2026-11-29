// Run under Bun (and under strace) by tree-durability.test.ts: one real commit through the shell backend, then its
// compare-and-swap and readback, printed as one JSON line so the parent can map the trace to the objects written.
//
//   bun tree-durability-witness.ts <bare-repo> <parent-commit> <ref>
import { createShellBackend } from "../../src/index.js"

const [repo, parent, ref] = process.argv.slice(2)
if (repo === undefined || parent === undefined || ref === undefined) {
  throw new Error("usage: tree-durability-witness.ts <bare-repo> <parent-commit> <ref>")
}

const shell = createShellBackend()
// Twelve new directories over six depths, so the commit writes a tree file per directory and the witness can ask about
// each one: a shallow change would leave the root tree alone and prove nothing about the depth the bug showed in.
const changes = new Map<string, string>([
  ["a/b/c/d/e/f/leaf.md", "a leaf six directories down\n"],
  ["a/b/c/d/e/g.md", "a sibling at depth five\n"],
  ["x/y/z/one.md", "depth three\n"],
  ["x/y/z/two.md", "depth three, second entry\n"],
  ["m/n.md", "depth one\n"],
  ["p/q/r/s.md", "depth three under p\n"],
])
const commit = await shell.writeCommit(repo, {
  parent,
  changes,
  time: 1_795_980_000,
  writer: "dev-14",
  instance: "tree-fsync-witness",
  seq: 1,
  message: "durability witness",
})
const cas = await shell.compareAndSwap(repo, ref, commit, "0".repeat(40))
const readback = await shell.head(repo, ref)
process.stdout.write(JSON.stringify({ commit, cas, readback }) + "\n")
