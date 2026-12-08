// Stands in for `git update-ref --stdin` in kept-processes.test.ts's crash test. It runs the real one, passes the
// transaction through, and SIGKILLs the writer that started it (its parent) at the step CRASH_STEP names:
//   objects  as the transaction arrives, before Git reads it: every object is written and no ref work has begun;
//   prepare  once Git has prepared it, so the ref is locked, with `commit` held back;
//   commit   once Git has committed it, before the writer reads that answer;
//   none     never: the writer's retry runs through it unharmed.
// Then it ends Git's stdin, as the dead writer's pipe would: Git aborts a transaction that was never committed and
// releases its locks. What it reads, what Git answers and how Git ended go to CRASH_LOG.
import { spawn } from "node:child_process"
import { appendFileSync } from "node:fs"

const step = process.env.CRASH_STEP
const log = process.env.CRASH_LOG
const realGit = process.env.CRASH_REAL_GIT
if (!step || !log || !realGit) throw new Error("CRASH_STEP, CRASH_LOG and CRASH_REAL_GIT are required")

const writer = process.ppid
const git = spawn(realGit, process.argv.slice(2), { stdio: ["pipe", "pipe", "inherit"] })
let crashed = false
const crash = (at) => {
  if (crashed) return
  crashed = true
  process.kill(writer, "SIGKILL")
  appendFileSync(log, `killed ${at}\n`)
  git.stdin.end()
}

let asked = ""
process.stdin.on("data", (chunk) => {
  appendFileSync(log, `in ${JSON.stringify(String(chunk))}\n`)
  if (step === "objects") return crash("objects")
  asked += chunk
  for (let newline = asked.indexOf("\n"); newline >= 0; newline = asked.indexOf("\n")) {
    const line = asked.slice(0, newline)
    asked = asked.slice(newline + 1)
    if (crashed || (step === "prepare" && line === "commit")) continue
    git.stdin.write(`${line}\n`)
  }
})
process.stdin.on("end", () => git.stdin.end())

let answered = ""
git.stdout.on("data", (chunk) => {
  answered += chunk
  for (let newline = answered.indexOf("\n"); newline >= 0; newline = answered.indexOf("\n")) {
    const line = answered.slice(0, newline)
    answered = answered.slice(newline + 1)
    appendFileSync(log, `out ${line}\n`)
    if (step === "prepare" && line === "prepare: ok") crash("prepare")
    else if (step === "commit" && line === "commit: ok") crash("commit")
    else if (!crashed) process.stdout.write(`${line}\n`)
  }
})
// The writer keeps this process's stdin open between transactions, so Git's end is this stand-in's end: a refused
// transaction ends Git, and the writer must see this process end as it would see Git's.
git.on("close", (code, signal) => {
  appendFileSync(log, `git exited ${code} ${signal}\n`)
  process.exit(code ?? 1)
})
