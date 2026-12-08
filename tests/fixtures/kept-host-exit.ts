// Run under Bun by kept-processes.test.ts: one read through a kept `cat-file --batch`, then the end of the script
// without close(). The host must exit on its own well before the idle close (two minutes here), and only once its kept
// process has ended and been reaped, so none is left behind it.
//
//   bun kept-host-exit.ts <bare-repo> <git-executable> [standalone|inherit]
import { createShellBackend } from "../../src/index.js"

const [repo, gitExecutable, lifetime = "standalone"] = process.argv.slice(2)
if (repo === undefined || gitExecutable === undefined) {
  throw new Error("usage: kept-host-exit.ts <bare-repo> <git-executable> [standalone|inherit]")
}
if (lifetime !== "standalone" && lifetime !== "inherit") throw new Error(`unknown lifetime ${lifetime}`)

const head = await createShellBackend({ gitExecutable, keptIdleMs: 120_000, lifetime }).head(repo, "refs/heads/main")
process.stdout.write(`${JSON.stringify({ head })}\n`)
