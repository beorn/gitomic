# gitomic

Many programs can write the same git repository at once without losing anyone's changes.

```sh
npm install gitomic
```

Runs on Node 20+ or Bun. Needs git 2.36 or newer.

## The problem

Several programs write the same files: AI agents, scripts, and you in an editor.

- **Plain file writes** race. The last save wins, and the other edits are gone.
- **Lock files** guard one file at a time, keep no history, and leave stale locks behind when a writer crashes.
- **A database** handles many writers, but your data stops being files.
- **Git branches and merges** keep history, but a conflict needs a person to resolve it.

## What gitomic does

You write a function that reads and changes files. gitomic saves all of its changes as **one commit** on a branch: every change, or none.

If another writer saved first, gitomic **runs your function again** on their version. There is no merge and no conflict to fix.

```ts
import { open } from "gitomic"

const store = await open({ repo: ".", ref: "main", writer: "worker-3" })

await store.transact(async (map) => {
  map.set("notes/milk.md", "buy milk")
  map.set("index.md", ((await map.get("index.md")) ?? "") + "milk\n")
}, "add note")
```

Inside the function, `map.get`, `map.has` and `map.keys` read files (and see your own unsaved changes); `map.set` and `map.delete` change them in memory until the commit. `transact` returns `{ oid, retries }`: the new commit's id, and how many times your function re-ran. The commit message is `<writer>: <message>`.

The history is ordinary git, so it is also your audit log:

```
$ git log --oneline -3
9f3c2ab (main) worker-3: add note
b81d0e7 worker-1: archive inbox
4c99a01 bjorn: reword index
```

## Two rules

1. **Your function may run more than once.** Each run starts fresh on the latest version; changes from an earlier run are thrown away. Compute only from the files it reads. Do not read the clock, call the network, or change anything outside it.
2. **gitomic writes to the branch, not to files on disk.** It builds each commit directly in git's object store and moves the branch to it. Files in a checkout of that branch do not change until someone runs `git pull` there, so a person editing that checkout would be working on an old version. Point gitomic at a bare repository, or at a branch nobody edits by hand.

## It leaves nothing of its own in your repository

There is no hidden folder to ignore, no lock files, and no extra branches to clean up. gitomic records who wrote a commit, and why, in the commit message, where git already keeps that information.

## What else is in the package

| You want to                                                              | Use                                                                                  |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Read files at one commit, with no checkout                               | `openReader` or `store.at(commit)`                                                   |
| Apply a list of edits that each check the file first                     | `apply`                                                                              |
| Keep an append-only log of events on one branch                          | `openEvents` from `gitomic/events`                                                   |
| Share a repository on a server, with the server deciding who saved first | `open({ remote: "origin" })`                                                         |
| Do the same from a shell                                                 | the `gitomic` command: `gitomic write 'repo#main' -m "edit" notes/milk.md=./milk.md` |
| Run tests without git                                                    | the in-memory backend, `gitomic/mem`                                                 |

The [reference](https://github.com/beorn/gitomic/blob/main/docs/reference.md) covers each of these, every command-line option, and the durability details.

## When not to use it

- **High write rates.** Expect tens of commits per second with the default backend, which runs `git`, and about a hundred with the optional `gitomic/iso` backend.
- **Program source code.** When your function re-runs on someone else's version, the result is committed without running your tests. Keep source code in review and CI.
- **Two writers working offline.** gitomic cannot merge their changes later. That needs a CRDT, such as Automerge or Yjs.
- **Protection against a hostile program.** gitomic catches accidents between programs that trust each other. Anything that can rewrite the repository can get past it, so use file permissions and server-side access control for security.

## How it works

1. Your changes are written straight into git's object store as one new commit.
2. The branch moves to that commit only if nobody moved it since your function started. git does this move atomically.
3. If someone did, your function runs again on the new version, after a short random wait. The 30-second retry limit restarts whenever any writer saves, so a busy branch never gives up while work is landing. If 30 seconds pass with no writer saving, `transact` throws `RetriesExhausted` and nothing of yours is saved.
4. Each commit carries a receipt, so a retry never saves the same change twice.

The test suite runs 3 writers making 100 writes each, and checks that all 300 land exactly once on one straight history.

## Prior art

Gerrit NoteDb, git-bug, Irmin and Jujutsu also store data in git. Datomic inspired the name.

## Status

Version 0.x: the implementation and its test suite are ready to use, and the API may still change before 1.0. See the [CHANGELOG](CHANGELOG.md).

MIT © Bjørn Stabell
