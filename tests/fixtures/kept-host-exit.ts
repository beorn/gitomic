// Run under Bun by kept-processes.test.ts: one read through a kept `cat-file --batch`, then the end of the script
// without close(). The host must exit on its own well before the idle close (two minutes here), and the kept process
// must end on its stdin's EOF rather than outlive it.
//
//   bun kept-host-exit.ts <bare-repo> <git-executable>
import { createShellBackend } from "../../src/index.js"

const [repo, gitExecutable] = process.argv.slice(2)
if (repo === undefined || gitExecutable === undefined) {
  throw new Error("usage: kept-host-exit.ts <bare-repo> <git-executable>")
}

const head = await createShellBackend({ gitExecutable, keptIdleMs: 120_000 }).head(repo, "refs/heads/main")
process.stdout.write(`${JSON.stringify({ head })}\n`)
