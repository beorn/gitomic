# gitomic

Direct git commits, skip working copies — many writers, no merges, nothing lost.

> **0.x release.** The implementation and conformance suite are ready for use; the API may still change before 1.0.

## Nothing of ours in your files

Most "git as a database" designs keep their bookkeeping where you can see it: a dot-directory in your tree, a lock file per writer, a side ref you have to prune. You then live with it in every checkout, diff and `git status`.

gitomic keeps none. Your tree holds your data and nothing else:

```
$ git ls-tree -r --name-only main
notes/milk.md
$ git for-each-ref --format='%(refname)'
refs/heads/main
```

Check those commits out and `git status` is clean: there is no stray file of ours to ignore, and no ref of ours to prune.

- **No dot-directory.** Nothing to add to `.gitignore`.
- **No lock files, no lease refs.** Nothing to clean up after a crash, so a dead writer blocks nobody.
- **No config keys, no git notes.**
- **Bookkeeping rides in the commit message**, as trailers — where git already keeps metadata about a commit.

**Where it stops, exactly.** The commits are still gitomic's own, and they say so: author and committer `gitomic <gitomic@localhost>` unless you name your own (see [Author and committer](#author-and-committer)), timestamps that follow the store clock and increase from the parent, and `Gitomic-*` trailers. That is the audit trail, not a leak — but it does mean you can always tell a gitomic commit from one you made by hand. Three more traces:

- A failed or replayed transaction leaves unreferenced objects until git's next `gc`.
- Moving your ref adds a reflog entry wherever reflogs are on.
- On the `remote` path only, one `refs/gitomic/fetch/<uuid>` exists for the length of a single fetch call.

**Why it is like this.** An earlier version kept a counter per writer in a `.gitomic/` file. Over the entire life of the first deployment — 64 transactions — every process wrote exactly once, and that counter read zero in 64 cases out of 64. It bought nothing, so it is gone: identity is now a UUID minted per `open`, which cannot collide with anything, alive or dead.

## Install

> Install from npm; a git install resolves the TypeScript source and runs only under Bun.

```sh
npm install gitomic
```

The default `shell` backend runs on Node or Bun. Install `isomorphic-git` next to gitomic only when you use the optional `gitomic/iso` entry point. `@bearly/flock` serves only the native `gitomic/checkout-lock` entry point (see [Projecting a checkout](#projecting-a-checkout)); nothing else imports it.

`createShellBackend({ baseEnv })` replaces the environment inherited by that backend's Git commands; `runGit(args, { env })` overlays `env` on the current process environment. `createShellBackend({ gitExecutable })` selects the Git executable for every backend command, including its version check; a bare name resolves through that backend environment's `PATH`.

## Example

```ts
import { open } from "gitomic"

const store = await open({ repo: ".", ref: "main", writer: "worker-3" })

await store.transact(async (map) => {
  map.set("notes/milk.md", "buy milk")
  map.set("index.md", ((await map.get("index.md")) ?? "") + "milk\n")
}, "add note")
```

Two files, **one commit — both or neither**. Lose a race? The function re-runs on the winner's version — no merge. **That re-run is the contract:** compute only from the map — no clocks, network, or outer state.

The history is the audit log, in plain git:

```
$ git log --oneline -3
9f3c2ab (main) worker-3: add note
b81d0e7 worker-1: archive inbox
4c99a01 bjorn: reword index
```

**Where did the file go?** Normal git works file-side: edit working-copy files, stage, commit. gitomic turns that around — it builds the commit _object-side_, straight in git's database, and moves the branch to it; no working copy is in the loop. So it writes to the _branch_, never to files on disk. A checkout sees the new commits after `git pull`; read through the store (or `git show`) instead. Sharing a live checkout? Point gitomic at a bare repo, or at a ref your editor is not on.

In short: an unchanging map (the git tree), an overlay of pending writes, and a pointer that only moves if nobody moved it first.

## The problem

Several programs write the same files: agents, scripts, you in an editor.

- **Plain file writes** race — the last save wins, edits vanish.
- **Application lock files** guard one file at a time and keep no history.
- **A database** handles concurrency but takes your data out of files.

**[gitomic](https://github.com/beorn/gitomic)** is for anyone who wants **files as the source of truth** and **many writers at once** without those trade-offs. Built for fleets of AI agents sharing a repo — but nothing about it is agent-specific.

## API

```ts
const store = await open({
  repo: ".",                   // any path inside the repo
  ref: "main",                 // short names accepted
  writer: "worker-3",          // optional — label for the audit trail
  remote: "origin",            // optional — see below
  retryBudgetMs: 30_000,       // optional — how long to keep retrying a contended write (default)
})

type Update = (map: GitMap, base: string) => Promise<void>
type Committed = { oid: string; retries: number; kept?: "advanced" | "moved" | "locked"; written?: false; unchanged?: readonly string[] }
type CommitProvenance = { readonly actor: string; readonly session: string; readonly generation: number; readonly run?: string }

store.head(): Promise<string>            // newest commit id
store.at(commit?: string): Snapshot      // read-only view there — lazy
store.transact(fn: Update, message: string, options?: { readonly author?: Ident; readonly trailers?: readonly Trailer[]; readonly beside?: (attempt: BesideAttempt) => BesideRef[] | Promise<BesideRef[]>; readonly keeps?: readonly string[] }): Promise<Committed>
```

`writer` defaults to `gitomic`. A supplied label must be non-empty and single-line, with no control characters or `": "`: that separator delimits the writer in the stored commit subject. Invalid labels fail before the store opens. The same rule applies to `openEvents` and CLI `--writer`.

`transact` runs your update function and lands its writes as one commit, re-running it if another writer got there first. `message` is required — it becomes the commit message; say why, not what. The update function's second argument, `base`, is the commit oid it is running against on this attempt — a fresh tip on every re-run — so a precondition check can name the exact commit it refused on.

`transactSequence` keeps several ordered commits in one attempt and moves the ref only once:

```ts
const result = await store.transactSequence(async ({ step }) => {
  const first = await step(async (map) => map.set("one.md", "First"), "write one")
  const second = await step(async (map) => map.set("two.md", "Second"), "write two")
  return [first, second]
})
```

Each awaited `step` sees the prior successful step's tree and takes its own `author`, caller trailers and candidate gate. A thrown step leaves that step's overlay out; the caller may catch it and continue. A step that changes nothing makes no commit. The returned `value` is the callback's result, `oid` is the final published tip, and `retries` counts lost-lease replays. If another writer moves the ref, gitomic reruns the whole callback against fresh tips; derive each step from the attempt rather than retaining a stale map. `options.fetch` reads named refs with the attempt, and `options.beside` stages side refs once after the steps for the same atomic publish. The sequence requires a backend with multi-ref `publish` when it has side refs.

Write options no longer accept `provenance`; supplying that legacy field from JavaScript or JSON fails loudly with guidance to use Git's native author and caller-supplied `Actor-Session` / `Actor-Generation` trailers. `CommitMeta.provenance` remains a read-only historical field for older commits.

### Refs beside the commit

`transact` takes `beside`: a function the loop calls once per attempt, after
that attempt's commit is written and before the compare-and-swap, with
`{ next, base, map }` — the commit it will publish, the tip it was built on, and
the attempt's tree. It returns `[{ ref, expect, oid }]` (`expect: null` means
absent, `oid: null` deletes), and those refs land in the SAME atomic publish as
the commit, or nothing does. A replay calls it again against the new commit and
whatever tips it reads then; a noop attempt (nothing changed) never calls it.
Any lost lease — the store's ref or a beside ref — is a retry within the same
budget. This is the contrast with the events door's `also` (below): `also` is a
static list, so a lost `also` lease is final; `beside` is recomputed, so it is
just the next attempt. The budget's "another writer landed" extension reads the
store's ref only. `beside` needs a backend with MULTI `publish` (shell, iso,
mem); a non-empty `beside` on one without it refuses at the call, before any
attempt, and a store that never passes `beside` runs on every backend as before.

`fetch: ["refs/..."]` beside it names refs whose tips every attempt reads afresh
and hands to `update` (its third argument) and `beside` as `tips`, a map from
ref to id in which a ref that does not exist yet is simply absent. On a remote
store they ride the SAME `git fetch` as the store's ref, one process per attempt
and never one per ref; absence is tolerated for the listed refs only, while the
store's own ref stays strict. On a local store they are read together from the
repository in one exact-array `backend.listRefs` call per attempt. Custom
backends implementing `listRefs` must support both a string prefix and an array
of exact full ref names; prefix-only implementations must migrate. Exact arrays
omit absent refs, retain ref-name order, refuse malformed or repeated names
before I/O, and answer an empty array without I/O. This is a breaking backend
contract change. It refuses at the call for the store's own ref, a name outside
`refs/`, a repeat, or a backend that cannot read them. `fetchRefs` itself takes `{ absent: "omit" }` for the same tolerance, and
the events door's `events({ at })` reads a chain at such a fetched tip without
another round trip.

### A transaction that is a merge

`transact` takes `keeps`: commits this transaction keeps, written as extra
parents after the base, in order. That makes the commit a merge made by the
same leased, gated write as any other: the candidate, `beside`, the lease and
the retry are unchanged, and a retry runs `update` again on the new tip, so the
merged tree is recomputed against it. With `keeps` the commit lands even when
`update` leaves the tree unchanged, because the parents are the change; that is
how a merge records a commit and takes none of its content.

A keep the attempt's base already contains throws `AlreadyKept` (`code`
`already-kept`) before `update` runs, on every attempt. So a retry on a tip that
gained the commit, or a second call after a merge that already landed, writes
nothing and can never merge the same commit twice. Refused at the call: a
repeat, a value that is not an object id, and a backend without `isAncestor`
(shell, iso and mem have it). A keep that is not a commit in the repository is
refused on the attempt. gitomic does not compute the merged tree: `update`
writes whatever the merge should contain.

### Author and committer

Git records two people on every commit, and gitomic takes both as data:

```ts
type Ident = { readonly name: string; readonly email: string }

const store = await open({ repo, ref, writer: "km", committer: { name: "km", email: "km@example.invalid" } })
await store.transact(update, "close 42", { author: { name: "ada", email: "ada@example.invalid" } })
```

- The **committer** is who applied the commit: one per store, set at `open` (or `openEvents`).
- The **author** is who the commit acts for: one per call, on `transact`, `apply`, and the events `transact` and `append`. A call that names none has the committer as its author, which is git's own rule. Opaque caller trailers can record application metadata such as `Actor-Session` and `Actor-Generation`.
- Name neither and every byte is as before: author and committer `gitomic <gitomic@localhost>`.
- An event chain's genesis always keeps gitomic's identity, so every store computes the same empty root.
- Transactions never read the environment, git config, or a process to find an ident. The caller works it out and passes it; gitomic records it and never verifies it.
- The ident is copied when the call is submitted and stays fixed through every retry.
- `CommitMeta` and `Event` carry `author` and `committer`, read from the commit header. History written before idents were data reads back as `gitomic <gitomic@localhost>`.

**An ident git would change is refused, never changed.** git's `commit-tree` silently strips some characters, which would give the shell backend a different commit from `mem` and `iso` for the same input. So a name or email is refused, with a `TypeError` naming the field, when it:

- is empty or not a valid UTF-8 string;
- contains `<`, `>`, a newline, NUL or any other control character;
- begins or ends with a space or any of `. , : ; < > " \ '`. git 2.42 and later keep a trailing `.`, but 2.36 to 2.41 strip it, so it is refused while those stay supported.

`identProblem(ident)` returns the same reason as a string, or `undefined` when the ident is fine. Check an ident you did not choose (a user's git config) with it first, and fall back to your program's own ident instead of failing the write.

`resolveGitAuthor({ cwd?, env? })` resolves the author `git commit` would record, using native `git var GIT_AUTHOR_IDENT`. It returns a promise of `{ author: Ident }` or `{ problem: string }` for a missing or unusable identity. `cwd` selects the caller's repository (defaults to the current directory); `env` overrides the inherited environment as with `runGit`. Process failures reject. The helper writes no output and changes no repository state. Capture its result before submitting a transaction; on a problem, report it and use your program's own ident. The CLI uses this same resolver.

`actorTrailersFromToken(raw, declaration)` turns an actor token into the two caller trailers, `Actor-Session` and `Actor-Generation`. It decodes a compact JWS payload without verifying it, and reads only the two claims `declaration` names: `{ variable, sessionClaim, generationClaim }`, where `variable` is the environment variable the caller reads the token from. gitomic knows no issuer and no claim name. It returns `{ trailers }`, or `{ reason }` naming why the token is unreadable: over 8192 bytes, not three base64url segments, a non-canonical payload, a payload that is not a UTF-8 JSON object, a missing or wrong-type claim, or a session that is empty, has surrounding whitespace, or contains a carriage return, line feed, NUL or other control character. A colon is allowed: the value stays inside the one `Actor-Session` trailer, as a Hab timer run's `<service>:<ms>` id does. A reason never quotes the token. Record the write without the trailers and report the reason; a token never blocks or changes a write. `parseActorTokenDeclaration(value, label?)` reads a declaration from configuration: `undefined` for none, a `TypeError` naming `label` for a malformed one.

### Who wrote it

`writer` is a **label, not a lock**:

- It names the applying program. It leads the commit subject; it is not an identity and is not repeated in a trailer.
- It may repeat freely — across processes, restarts, and machines. Reuse `"indexer"` in fifty processes if that is what the audit trail should say.
- It defaults to `"gitomic"` when left out.
- gitomic never reads your environment or any agent naming convention to guess it.

Identity is minted, not declared. Every `open` mints a UUID for that one live store and stamps it on each commit, next to a counter that starts at zero:

```
worker-3: add note

Gitomic-Instance: 3f9d1c02-5b7a-4e18-9c44-0a2b6d8e1f30
Gitomic-Seq: 0
```

`(instance, seq)` is the receipt that keeps a retry from applying twice, and nothing else can mint it. So there is no lock to take, nothing to reclaim after a crash, and no way for two writers to collide by picking the same name. A store replaying after an unclear answer from git still holds its own UUID in memory, which is the only place it is ever needed; a process that died holds nothing, and left nothing behind. There is no `Store.close()`, and none is needed.

### Reading

Readers get the same exact snapshots without moving the selected application branch, including an unpublished local tip:

```ts
import { openReader } from "gitomic"

const reader = await openReader({ repo: ".", ref: "main" })
const revision = await reader.head()
const pinned = reader.at(revision)

for (const path of await pinned.keys("notes/")) {
  console.log(path, await pinned.get(path))
}

const controller = new AbortController()
for await (const change of reader.watch({
  after: revision,
  signal: controller.signal,
})) {
  console.log(`${change.from} -> ${change.to}`)
}
```

- `openReader` defaults `ref` to `main` and takes the same optional `remote` and `backend` as `open`.
- `head()` re-reads the chosen local or remote ref.
- Remote reads download objects through a private temporary fetch ref, which is removed after fetching. `head()`, unpinned `at()`, `log()` and `watch()` observe origin directly while preserving the local branch.
- `at(oid)` is a fixed, lazy snapshot. Leave the id out to pin the tip as of the moment you call it.
- `at(...).oid(path)` returns the git blob id of the content there, or `undefined` if absent — the natural `--expect` anchor for a later precondition write, and it answers even for a binary blob whose value cannot be decoded.
- `matchGlob(pattern, path)` filters `keys()` output by a pattern: `*` and `?` stay within one segment, `**` crosses directories, and everything else — `.`, `+`, `@` — is literal. It follows git's `:(glob)` pathspec rules, NFC-normalizing both sides.
- `watch({ after, signal })` yields ref-tip changes and stops promptly when the signal aborts. It looks once a second by default; `pollIntervalMs` is there for tests and latency-sensitive callers.

Snapshot reads are scoped by path prefix through `readTree(prefix)`, and a value is read by oid only when `get` asks for it, so unrelated blobs are never decoded and `oid`, `has` and `keys` never read a blob at all. A backend prefix read that matches nothing throws `GitPrefixNotFoundError` naming the prefix, repository, and commit; Snapshot turns that into its usual `undefined` / `false` / empty-array answers. Transactions read their base the same way: each path the update reads or writes, and each directory above a path it adds, is looked up exactly; `keys(prefix)` lists that prefix; and the entries under an added path are listed only when the base does not hold that path as a file. What a transaction reads, lists or changes must be a regular blob, and the tree it leaves must have no file over a directory; an entry it never touches (a symlink, a gitlink, a path in another directory) is neither read nor checked, and every backend carries it into the next commit unchanged. A value is read and decoded only when the transaction reads it, so a write costs the paths it names, not the size of the tree.

**History.** The same reader provides bounded history and blob-identity changes:

```ts
const commits = await reader.log({ from: revision, limit: 50 })
const changes = await reader.diff(olderRevision, revision)
```

`log({ from?, limit? })` returns newest-first, first-parent `CommitMeta` records. It pins one tip when `from` is omitted; `limit` defaults to 50 and must be a positive safe integer no greater than 1,024. Each record contains `oid`, `parent` (`null` at the root), the full `message`, the `author` and `committer` idents, and the committer's `timestamp` in seconds. Gitomic's own timestamps use the store clock, clamped to at least the parent's time plus one second. The `writer`, `instance`, and `seq` audit trailers are each `null` when absent; `provenance` is `null` when no attribution trailers are present. Malformed, duplicate, or partial provenance trailers fail loudly. These are recorded labels, not verified authorship.

`diff(from, to)` returns sorted `{ path, from, to }` records, with blob ids on either side and `null` for an absent path. Both commit endpoints must exist, even when they are equal. It compares the backend's file projection without decoding values, so binary changes work too; it does not report mode-only changes, text hunks, or inferred renames.

### Remote

**`remote`:** origin becomes the decider. The default `refresh: "always"` fetches before opening and each transaction. The push is a compare-and-swap (`--force-with-lease`), never a history rewrite, so it either fast-forwards or triggers a re-run. A remote Store uses its local ref as a cache of origin: `store.head()` and `store.at()` read the kept local tip until a refresh. An unpushed local-only tip may be replaced by origin's tip. Do not point a remote Store at a ref that carries unrelated local work. Remote Readers preserve that branch. Origin is, honestly, your server; leave it out for purely local stores.

**`refresh: "on-rejection"`:** opt in when the repository keeps a valid local ref and a leased push can arbitrate a stale base. `open` and the first attempt of each `transact` read that ref and its commit object locally, so an uncontended write uses one push and no fetch. An accepted push advances the Store's kept primary ref, including a transaction with `beside` refs; raw MULTI and its other refs retain their existing local-ref behavior. The kept ref is derived state: a push whose lease origin accepted has landed, whatever the kept ref did afterward, so a kept copy shared with another process (another Store, or the CLI with `--cache-dir`) never turns a landed write into a failure. If another process moved the kept ref first, the cache update is skipped and the next attempt re-reads it; a stale kept ref costs that attempt one refused lease and a refresh. A kept ref whose lock is held (`compareAndSwap` answers `"locked"`, typically a lock left by a Git process killed mid-update) is retried for about 200 ms at the refresh, then the refresh fails before any push, naming the lock file: remove it once no Git process is running there. Gitomic never removes a lock itself. In either refresh mode, a landed publish reports what its kept ref did in `Committed.kept`: `"advanced"`, `"moved"` by another process, or `"locked"`, which the next refresh reports. If a push rejects its lease or has an unknown outcome, Gitomic fetches before searching for the transaction receipt; a rejected write then replays on the winner under the existing retry budget. `store.head()` reads the kept local ref in both modes; a later leased push decides whether it was current. A missing or unreadable kept ref or object fails with the repository and ref named; Gitomic does not silently fetch it. The default remains `"always"` for existing callers. A caller that keeps its own copy of the same remote, such as a reader's base, refreshes it with `refreshKeptCopy({ repo, ref, remote, backend })`: the same fetch, advance and lock handling a Store's refresh runs, answering the remote tip.

**Uncertain publication.** If publishing returns `false` or throws, Gitomic checks this transaction's `(instance, seq)` receipt before doing anything again. A match returns the landed commit's id even if another writer has since advanced the tip. A recovered throw adds no retries; earlier contention still counts. A `false` result retains the existing contention count and replay behavior.

A push that git could not finish (a timeout or a failed run) throws `RemoteWriteOutcomeUnknown`, naming each ref and the object id it leased against as `updates`: the remote may or may not have moved. If publishing throws and no receipt is found, the outcome remains unknown: the update is not replayed, and the error preserves the publication cause with explicit guidance not to blindly retry. If receipt refresh or lookup also fails, an `AggregateError` preserves both causes. These errors are not `RetriesExhausted`. A separate `transact` call has a new receipt and can apply the write twice; establish the prior outcome before issuing it again.

An exact, complete native Git report of `[remote rejected]` for every requested ref is different: the remote explicitly refused this push. `PublicationRejected` carries the rejected `updates`, their `reasons` in the same order, and native `detail`. The attempt did not land and nothing was retried. This report is the authoritative negative check; no follow-up fetch is required. After resolving the refusal, the caller can deliberately submit a fresh transaction. Lease rejection keeps its existing contention behavior. A partial, mixed, malformed or `[remote failure]` report, timeout, or EOF text alone stays uncertain and follows receipt verification.

A negative receipt scan proves only absence in the history it inspected; it remains `PublicationUnknown` and never proves a retry safe. `PublicationUnknown.attempt`, when supplied by the transaction loop, names the `candidate`, its `base`, and the pre-push `expected` tip, plus `observed` after a successful refresh. An omitted `observed` means it was never read; `null` means the read found an absent event ref. The existing message, causes and `verified` values are unchanged. Both errors retain CLI exit 1; the diagnostic says whether the push was rejected or its publication remains unknown.

**Opening from a URL.** `await openRemoteRepository(source, options?)` opens a bare repository that native Git builds by cloning `source`. A filesystem source is also cloned; calling this function explicitly requests remote isolation.

```ts
import { open, openReader, openRemoteRepository } from "gitomic"

using repository = await openRemoteRepository("file:///srv/state.git")
const options = { ...repository, ref: "main" }
const store = await open(options)
const result = await store.transact(async (map) => map.set("note.md", "hello\n"), "write note")
const reader = await openReader(options)
console.log(await reader.at(result.oid).get("note.md"))
```

The owner returns `{ repo, remote: "origin" }` plus disposal. Keep it alive until every Store, Reader and receipt check using it finishes. Existing local repositories still go directly to `open` or `openReader` and remain caller-owned. This opener requires native Git and a writable directory; it does not use injected backends. Failed opening rejects with the source and native error. Cleanup errors also reject; simultaneous opening and cleanup failures retain both errors.

- **Without `cacheDir`** each open makes a temporary clone. Disposal removes only its allocated parent directory; it never removes the source. The returned `repo` is temporary storage, so do not save it as a repository identity.
- **With `cacheDir`** one bare repository per source is kept at `<cacheDir>/<sha256 of source>.git` and reused by every later open, so the source is cloned once rather than per open, and each Store or Reader refresh fetches only what changed. Disposal leaves it in place. It is built in a sibling `.tmp-<pid>-*` directory and renamed into place; an open that loses that race discards its own build, and the next open removes builds whose process no longer exists. A kept repository that records a different origin is refused, naming the origin it records.
- **`seed`** names a local repository whose objects build the repository (`git clone --local`), so building does not contact the source; the first refresh fetches whatever the seed lacks.

**Limits.** Every Git command that can wait on a remote is bounded: `timeoutMs` bounds the build (default 120 000), and `createShellBackend({ remoteTimeoutMs })` bounds each fetch and push (default 20 000). A bounded command leads its own process group. Past its limit the whole group gets SIGTERM, then SIGKILL after 2 s, a failed build's directory is removed, and the call rejects with `GitTimeout`, which names the command and the limit. A push that times out is an unknown publication like any other thrown push: its receipt is checked and it is never blindly replayed. `runGit(args, { timeoutMs })` uses the same bounded runner for callers that run their own Git commands.

`createShellBackend({ localTimeoutMs, absoluteDeadlineMs })` validates and snapshots both optional positive finite values. `localTimeoutMs` is a per-command default; `absoluteDeadlineMs` is an original ceiling expressed in this process's `performance.now()` clock. Each native command applies these rules in order:

| Case                             | Selected command limit                                                                                                      |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Both options omitted             | Existing behavior: no local default; existing remote, signing and diagnostic limits remain.                                 |
| No explicit limit                | `localTimeoutMs`, if supplied.                                                                                              |
| Explicit remote or signing limit | Explicit limit takes precedence over `localTimeoutMs`.                                                                      |
| Missing-object fetch diagnosis   | First select `min(30 000, localTimeoutMs)` when local is supplied; otherwise 30 000 ms.                                     |
| `absoluteDeadlineMs` supplied    | Cap every selected limit by `absoluteDeadlineMs - performance.now() - 2000`; use that remainder when no other limit exists. |

The 2000 ms reserve allows the existing process-group TERM/KILL escalation to finish before the absolute ceiling. A nonpositive remainder refuses **before spawn** with an error named `AbsoluteDeadlineExpired`, naming the deadline, current clock and command. Fetch surfaces this refusal unchanged without race retries or missing-object diagnosis; an absolute refusal during diagnosis also surfaces unchanged. Other diagnosis failures retain the original fetch error as the `AggregateError` cause. Held-lock fetch jitter waits at most 100 ms per retry, with at most two waits (200 ms total); a later command rechecks the original ceiling.

Never serialize a `performance.now()` timestamp between processes. A child process must convert a remaining duration once using its own monotonic clock. Streaming `readHistoryEdges` retains its own consumer-paced lifecycle and is excluded from this command ceiling; its repository resolution still uses the backend runtime. After a timed-out version or repository-resolution check, create a fresh backend to retry: these cached checks retain their rejected promise.

**Host signals.** By default, SIGINT, SIGTERM and SIGHUP sent to the host are forwarded to its bounded groups. `createShellBackend({ sigterm: "drain" })` lets that backend's running bounded commands finish after the first host SIGTERM, retaining their original deadlines. Other backends keep their own policy. A second SIGTERM, SIGINT or SIGHUP forwards immediately to all remaining groups. After the final draining group ends, Gitomic raises the deferred SIGTERM again if the host has no other SIGTERM handler; a host with its own graceful handler owns its exit. Unknown policy values are rejected at construction. A host killed with SIGKILL forwards nothing and loses its timers, so external supervision must contain its surviving Git helpers; a kept repository's abandoned build is removed by the next open. `createShellBackend({ lifetime: "inherit" })` opts out of all of this: every child is created in the caller's own process group, Gitomic holds no group and forwards no signal, and a deadline stops the direct child only, because the caller's supervisor owns that group and the Git helpers in it.

When Git itself dies of a native signal, the runner rejects with the exported `GitSignaled` error, carrying `command`, `signal` and captured `stderr`; it never invents a numeric exit code. This also holds when the Git process has exited but its helpers keep the output pipes open past a bound. An unexplained exit with neither a code nor a signal throws an error naming the command. Ordinary numeric exits retain their exact code, and a timeout that stops a still-running command remains `GitTimeout`. A signal alone does not establish that a publication failed; the existing receipt checks still determine its outcome.

**Kept processes.** The shell backend keeps one `cat-file --batch`, `hash-object --stdin-paths`, `mktree --batch` and `update-ref --stdin` open per repository, started on first use. Each local tip lookup runs a separate `for-each-ref` to resolve the exact name before the kept reader reads the object by id. Every backend a host process makes with the same Git executable, `lifetime`, `sigterm`, `keptIdleMs` and environment shares that one set, and requests to one process run in turn. A process closes after `keptIdleMs` without a request (default 30 000) and is replaced after 4,096 requests; one that died is replaced at the next request. A kept process reads the repository's configuration once, when it starts, as any Git process does, so a change written to that configuration reaches it only after it is replaced (idle close, 4,096 requests, or the backend's `close()`); a one-shot Git command read it afresh every time. A signal that ends a kept process fails the request in it with `GitSignaled`, as above; an exit with a code, or a process that never started, fails it with `GitProcessEnded`. Either way that request did not finish and what it changed is unknown until it is read again: a ref update is a compare-and-swap, so its retry is safe. The CLI closes the processes a command started before it answers; one it cannot close is a `GITOMIC_KEPT_PROCESS` warning beside the command's own result and exit code.

**Sharing `main` with a delivery queue** needs a strict path partition: gitomic owns its declared state paths and the queue owns code paths; neither writes the other's. The ref only fast-forwards. The queue never rebases or rewrites already-published gitomic commits — if its candidate is stale, it must rebuild on the current tip. Without all three, use a separate ref.

### Reading raw commits

`readRawCommits(repo, oids, { maxBytes, timeoutMs, run? })` reads deduplicated commit OIDs into a map of exact Buffers. Both bounds are required: `maxBytes` is a positive integer limiting cumulative raw payload bytes, and `timeoutMs` is the positive per-command deadline. Metadata preflight plans batches of at most 65,536 OIDs and 8 MiB of native output. Missing objects, non-commit types, identity or framing mismatches, and exceeded bounds reject with the affected object or command. This shell helper does not decode commit metadata or change refs. The optional `run` seam uses `RunGitOptions`; omitting it uses the native runner.

### Running a command

`runCommand(command, args, options)` exposes the existing shell runner for a non-Git executable. It takes `RunGitOptions` (`input`, `env`, and optional `timeoutMs` and `maxBytes`) and returns `{ stdout: Buffer, stderr: Buffer, code: number }`. It invokes the executable directly without a shell and prints neither stream. Check `code`: a normal nonzero exit returns its exact code and captured output. A missing executable rejects with the native process error, including `ENOENT`; native signals reject with `GitSignaled`.

`maxBytes` optionally bounds combined stdout and stderr bytes. It must be a positive integer. Overflow stops the command group and rejects only after the command exits; the error names the command, cap and observed bytes. Omitting it preserves uncapped output behavior.

Supply `timeoutMs` when the command must be bounded; omitting it imposes no deadline. A timeout rejects with `GitTimeout` and uses the same process-group stop behavior described above. The environment inherits `process.env`, with `env` overrides, `GIT_TERMINAL_PROMPT=0`, and `LC_ALL=C`. Callers must remove credentials that their child process should not inherit and avoid logging sensitive arguments or output.

### The map

```ts
type GitMap = {
  get(path: string): Promise<string | undefined> // sees your own pending writes
  set(path: string, content: string): void // instant, in-memory
  delete(path: string): void // instant, in-memory
  has(path: string): Promise<boolean>
  keys(prefix?: string): Promise<string[]> // paths under a prefix; omit for all
}

type Snapshot = Pick<GitMap, "get" | "has" | "keys"> & {
  oid(path: string): Promise<string | undefined> // the blob id there — your --expect anchor
} // what at() returns — reads only
```

Paths are git tree paths — forward slashes, no leading slash:

- Public paths and prefixes normalize to Unicode NFC, and `keys` returns full canonical paths, sorted.
- Every path in the scope you read or write must be NFC, valid UTF-8, free of file/directory collisions, and a regular blob. Bad path bytes, symlink entries and gitlinks fail loudly rather than being replaced, followed, or skipped; an entry outside that scope is carried into the next commit unchanged.
- A written path keeps its mode: an executable (100755) stays executable when it is changed, appended to, or moved by `apply`. A new path is 100644. A move done by hand inside `transact` (`get` then `set` then `delete`) carries content only.
- `GitMap` values remain strict UTF-8 strings. `apply` accepts opaque bytes through `put-bytes`; `rm` and `mv` can then act on that blob by oid without decoding it. A tree holding a blob that is _not_ valid UTF-8 still works: the entry counts for `keys` and `has`, and a transaction that never touches it carries it into the next commit as the same blob. Reading that one value through `get` fails and names the path.
- Unpaired JavaScript surrogates always fail on write.
- `at()` takes only a full lowercase 40- or 64-hex commit id and pins it when called. A well-formed but missing id throws on first read.
- `refs/gitomic/` and the `.gitomic/` tree path are reserved. Gitomic uses only temporary remote-fetch refs under the former, writes nothing under the latter, and refuses application writes to either.

### The `apply` door — edits with preconditions

`transact` is the general form: your function, any logic, one commit. When the writes are a plain LIST of edits with per-path preconditions — the shape a CLI, an HTTP handler, or another process hands you — `apply` lands them without a callback:

```ts
import { apply, type Edit } from "gitomic"

// Read the blob ids you are anchoring on, then land the whole list as one commit.
const base = await store.head()
const oldNote = await store.at(base).oid("notes/old.md")
if (oldNote === undefined) throw new Error("notes/old.md is gone")

const edits: Edit[] = [
  { kind: "put", path: "notes/today.md", content: "buy milk", expect: null }, // create: must be ABSENT
  { kind: "put-bytes", path: "images/pixel.png", content: pngBytes, expect: null }, // raw bytes
  { kind: "append", path: "log.md", content: "bought milk\n" }, // target must already exist
  { kind: "rm", path: "notes/old.md", expect: oldNote }, // remove exactly this blob
]
const { oid } = await apply(store, base, edits, "sync notes")
```

`apply(store, base, edits, message)` lands the whole list as ONE all-or-nothing commit. `base` is the commit the edits were read against; the natural anchor for each `expect` is `store.at(base).oid(path)` — the git blob oid there, or `undefined` when the path is absent. Each edit re-checks its own precondition against the tree the commit actually attempts, so when a concurrent writer has moved the ref `apply` replays against the new tip for free (the same contract `transact` gives a callback). The FIRST edit whose precondition fails throws `EditDoesNotApply` — naming the edit index, the path, the oid it expected and the one it found, and both commits — and lands nothing. A `put` or `put-bytes` with `expect: null` demands the path be ABSENT (a create); `append` carries no `--expect` anchor but still requires its target to be PRESENT at the attempted tree — an absent path is refused (`blob-present`) and never created, so a mistyped path cannot silently land a stray file. Edits apply in order against the same attempted tree, so a later one can depend on an earlier one — `rm dest` then `mv src dest` frees the destination inside a single commit.

A file and its descendant cannot coexist in a Git tree. Before writing the candidate commit or publishing any ref, gitomic rejects that shape with `TreePathCollision` (`code: "tree-path-collision"`), naming the `file` and `descendant`. This shared check behaves identically across shell, iso and mem backends; remove one side in the same transaction. The shell backend's `writeCommit` refuses that shape itself too, so a caller that writes a commit directly gets the same `TreePathCollision` instead of a tree with one side dropped.

### Ownership manifests

`parseOwnershipManifest(raw, { label?, acceptPath })` parses a version-1 path/source declaration into sorted paths and an exact source-object mapping. It rejects malformed git paths, duplicates, schema drift, and any path your policy declines. gitomic owns this mechanism; it does not choose your state partition.

## Events

`gitomic/events` keeps an append-only chain of events on one ref, with the
same compare-and-swap, receipts and retry budget as `transact`. It is one
engine with two doors: `transact` treats the tree at the tip as its state,
while `openEvents` treats the chain.

```ts
import { openEvents } from "gitomic/events"

const events = await openEvents({ repo: "./state.git", ref: "refs/events/orders/42", writer: "checkout" })

// Append at an exact tip, like XADD with an id. null means "the chain must not exist yet".
await events.append([{ type: "opened", title: "order 42 opened", props: [["Amount", "19.00"]] }], {
  expect: null,
})

// Or decide from the whole chain and let a race re-run the decision on the winner's events.
await events.transact(
  (chain) => (chain.some((event) => event.type === "paid") ? [] : [{ type: "paid" }]),
  "record the payment once",
)

for (const event of await events.events()) console.log(event.type, event.title, event.props)
```

**An event is an empty-tree commit.** Its first parent is the previous event.
Any further parents are the commits it **keeps**: `keeps: [oid]` makes a
commit reachable from the chain, and an event can link to the commit it is
about. The first event's first parent is the **genesis**, one fixed empty root
commit (`initial`, time 946684800) that is byte-identical on every backend.
That keeps a first-parent walk on the chain instead of wandering into a kept
commit's history. An absent ref reads as `head() === null` and no events.

The message is `writer: title` (the title defaults to the type), then the content paragraphs, then one trailer
block: your `props` in order (duplicates kept), then `Event: <type>`, then
gitomic's own `Gitomic-*` trailers. gitomic reads and writes those keys but
never interprets your values: it has no fold, no status and no kinds.
`Event` and `Gitomic-*` are reserved: a prop spelled either way is refused,
never silently overwritten.

`props` are event metadata exposed on `Event`; commit `trailers` are separate
Git metadata. For attribution, pass the native `author` and caller trailers
(`Actor-Session`, `Actor-Generation`) on event inputs or the write options.

| Call                                                                    | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openEvents({ repo, ref, writer?, remote?, backend?, retryBudgetMs? })` | Open one chain.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `head()`                                                                | The tip, or `null` when the chain does not exist.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `events({ from?, since?, at?, limit?, complete?, order? })`             | Events after `from`, oldest first by default; `limit` defaults to 50, at most 1024. `since` is an inclusive integer unix-second commit-time bound: the walk stops at the first older event. Every backend clamps commit time to at least its parent's time plus one, so this returns every event at or after `since`. Genesis is not an event and never ends the walk at this time bound. `complete: true` pages in `limit`-sized waves until `from`, genesis, or the first event older than `since`, instead of returning one bounded page. |
| `transact(decide, message, { also?, from? })`                           | Page every event after `from` (or from genesis) at one selected tip before deciding, then write by compare-and-swap; on a race, re-read the complete winner history and re-run `decide`. An unreachable boundary refuses before `decide`; no partial chain is passed to it.                                                                                                                                                                                                                                                                  |
| `append(inputs, { expect, also? })`                                     | Write at exactly `expect`; a moved tip throws `Conflict`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `stage(inputs, { expect, author? })`                                    | Write event commits locally without moving a ref; return their `head`, events and a single-use `publish({ also? })` handle.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `watch({ signal, pollIntervalMs? })`                                    | Yield each batch of new events; a jump of over 1024 throws.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `listRefs(prefix, { repo, remote? })`                                   | Every ref under a prefix and its tip: `for-each-ref`, or `ls-remote --refs` against a remote.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `chainsUnder(prefix, { repo, remote?, limit?, complete?, refs? })`      | Every chain under a prefix, read in one walk; with `remote`, one fetch first. A chain the walk did not read to its root is refused by ref; `complete: true` continues those chains in bounded `limit`-sized waves instead. `refs` (full names under the prefix, local only) walks exactly those refs, so a caller that already listed the prefix can bound what one walk holds by passing it a slice at a time.                                                                                                                              |
| `fetchRefs(prefixOrRefs, { repo, remote })`                             | Every ref under a prefix, or the named refs, with their objects, in one `git fetch`.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

`stage` lets a caller use a new event's OID while preparing other chains. Its
`publish` moves the staged chain and every `also` ref in one leased publish.
It makes one attempt: a lost lease throws `Conflict`, and the caller must stage
again from the new tip. A second publish on the same handle refuses. Staging
does not read a remote or publish any ref.

**Reads are batched.** On the shell backend, reading a 50-event chain takes
two git processes, every chain under a prefix takes two with exactly one
walk, and an append takes three: read the parent, write the commit, swap the
ref. Tests count these. A publish is one process, local or remote; `fetchRefs`
is one; `chainsUnder` against a remote is two, a fetch and a walk. A chain
longer than the walk's wave is the only one that adds a process per wave, and
only for `complete: true`.

A remote chain read skips its fetch when the oid the remote just listed already
sits at gitomic's private fetched ref. The read still asks the remote every time
and returns that answer, and the skip is decided on equality with what was just
listed, never on a local ref alone, so nothing is served from a cache. What the
skip saves is network, not processes: a held read is `ls-remote` plus `rev-parse`,
two processes, the same count a read cost before, and a moved or unheld tip adds
the fetch and so costs three. Over a reader making twelve reads of one chain
whose tip moves once, processes go 24 to 25 and network operations 24 to 13. A
read that names `fetch:` extras keeps its unconditional fetch, because extras are
never listed remotely.

**MULTI: many refs, all or none.** `append` and `transact` take
`also: [{ ref, expect, oid }]`: more refs that land in the SAME atomic publish
as the event (`expect: null` means absent). Locally that is one
`update-ref --stdin` transaction; against a remote, one `git push --atomic`
with a lease per ref. The backend method is `publish(repo, updates, remote?)`.

`expect` is a lease, not an assertion. Per ref, three outcomes: updated (was at
expect, now at oid), unchanged (already at oid; not touched, not locked),
Conflict (at neither; the message names the ref, expect and the observed tip).
`expect` = create (absent) with the ref already at oid is unchanged; at another
oid, Conflict. Publishing the same list twice succeeds twice. A publish that
lands returns every ref's outcome, taken from git's own per-ref report; if any
lease is lost, nothing lands. A lost `also` lease throws `Conflict` and is never
retried; a lost chain lease is the usual race. A failure that is not a per-ref
rejection (network, auth, a missing remote) is an ordinary error, never a
`Conflict`. Remote unchanged is "as advertised at push time, not locked"; local
unchanged is verified inside the transaction. A local ref lock another writer
holds at publish time is waited out (50, 150, 450, then 1350 ms, re-running the whole
transaction each time) before anything is decided from it: a rival that created
the ref at oid meanwhile reads as unchanged, one that left another oid is a
Conflict naming that oid, and only a lock that outlives the window is a
Conflict observed `locked`.

**A null `oid` deletes.** `{ ref, expect, oid: null }` removes `ref` in the same
atomic publish, leased at `expect`, which must be a real id. A delete is strict:
the ref must be at `expect`, and absent or anywhere else is a `Conflict` naming
the observed value (`absent` when missing). There is no unchanged delete; a
caller that may have deleted already asks its own state first. So each landed
ref reports `updated`, `unchanged` or `deleted`. Dropping a branch while an
event keeps its last head is one publish: `append([{ type: "cancelled", keeps:
[head] }], { expect, also: [{ ref, expect: head, oid: null }] })`, and the kept
commit stays readable after the branch is gone. Remotely, git does not report
the tip behind a refused lease, so a lost lease costs one `ls-remote` to name
it, after git's refusal and never instead of it.

**Remote reads never use a local ref as a cache.** In remote mode, reads go
through `fetchRefs`: one `git fetch` into gitomic's private namespace
`refs/gitomic/fetched/<remote>/` (the remote's name, or `url-` and the URL in
base64url). That namespace is gitomic's own bookkeeping, like a pin ref, never
an application ref; its prune is confined to it by the refspec. A remote
publish therefore leaves every local ref where it was.

If you know Redis, this is the one screen:

| Redis                   | gitomic                         |
| ----------------------- | ------------------------------- |
| `KEYS` / `SCAN`         | `listRefs`                      |
| `GET` / `SET` + `WATCH` | `at` / `transact`               |
| `XADD` / `XRANGE`       | `append` / `events`             |
| `SUBSCRIBE`             | `watch`                         |
| `MULTI`                 | `also` on `append` / `transact` |
| `EXPIRE`                | none                            |

## The full tour

The whole map, in one update function:

```ts
await store.transact(async (map) => {
  for (const path of await map.keys("inbox/")) {
    const dest = path.replace("inbox/", "archive/")
    if (await map.has(dest)) continue
    const content = await map.get(path)
    if (content === undefined) throw new Conflict(`missing ${path}`)
    map.set(dest, content)
    map.delete(path)
  }
}, "archive inbox")
```

However many files move, they land as one commit — all or none.

`Conflict` enforces invariants — the thing CRDTs cannot do:

```ts
import { Conflict } from "gitomic"

await store.transact(async (map) => {
  const owner = await map.get("locks/deploy")
  if (owner && owner !== "worker-3") throw new Conflict(`taken by ${owner}`)
  map.set("locks/deploy", "worker-3")
}, "take deploy lock")
```

Two writers race this; exactly one wins. The loser's re-run _sees_ the winner's lock and gives up — `Conflict` reaches your caller. (`transact` also reports `RetriesExhausted` when its time budget expires, `TreePathCollision` for an impossible tree shape, `CandidateRefused` when a candidate check refuses, and `PublicationUnknown` when publication cannot be established. The `apply` door above adds `EditDoesNotApply`.)

Same store, other faces. The rule: `asX(store)` re-views the store as interface X, read-only where a write would dodge the transaction; `withX(fn)` wraps your update function so X-shaped calls stay transactional:

```ts
import { withFs, asFs, asKv, asUnstorage } from "gitomic/adapters"

await store.transact(
  withFs(async (fs) => {
    // node:fs calls, still transactional
    await fs.writeFile("notes/today.md", note)
  }),
  "add note",
)

const files = asFs(store) // read-only node:fs view of the tip; writes throw
await asKv(store).set("index.md", text, "edit") // one call = one commit
const storage = createStorage({ driver: asUnstorage(store) })
```

The zero-dependency `shell` backend is the default. Pick another one explicitly:

```ts
import { createIsoBackend } from "gitomic/iso"
import { createMemBackend } from "gitomic/mem"

const fast = await open({ repo: ".", ref: "main", writer: "worker-3", backend: createIsoBackend() })
const test = await open({ repo: "my-test", ref: "main", writer: "test", backend: createMemBackend() })
```

`iso` reads objects through `isomorphic-git`, then builds and durably writes canonical objects in-process, keeping ref CAS native. `mem` builds canonical git objects entirely in memory and needs neither a repository nor the `git` program.

A custom backend implements `GitomicBackend`: `objectFormat`, `head`, `readTree`, `readBlobs`, `readCommit`, `writeCommit`, `compareAndSwap`, `findTransaction`, plus the optional remote pair. `compareAndSwap` answers `"swapped"`, `"moved"` (the ref was not at `expected`) or `"locked"` (its ref lock was held); `compareAndSwapRemote` answers `{ landed: false }` for a refused lease, or `{ landed: true, kept }` with what the local ref did. `readTree` returns raw tree entries (path, mode, oid), including symlinks and gitlinks, without reading values. Consumers exposing a path can reuse `assertRegularBlob(path, mode, "blob")`, which rejects unsupported modes and non-NFC paths before values are read; `readBlobs` returns the named blobs by oid in one read. `readCommit` supplies the `CommitMeta` record described above. `writeCommit` receives your `writer` label and the store's `instance` and `seq`, and must record all three so `findTransaction` can recognize `(instance, seq)` later. It receives caller trailers and native author/committer identities as commit metadata. Historical `CommitMeta.provenance` is read-only. `fetchRemote` must return the remote OID without moving the selected application ref; downloads and private temporary fetch refs are permitted. Store refresh updates the cache separately. Custom implementations must honor this behavior even though the method signature is unchanged.

`backend.objectFormat(repo)` returns `"sha1"` or `"sha256"` without reading a ref or an object. Reuse one shell backend: it caches this repository property per Git directory. The memory backend uses SHA-1; iso reports the actual repository format but still refuses unsupported SHA-256 object operations.

`objectOid(type, bytes, algorithm)` hashes canonical Git object bytes in-process. For a blob, pass `"blob"`, its exact `Buffer`, and the repository's format. The algorithm defaults to `"sha1"`; callers preparing repository preconditions should pass the detected format explicitly.

## Command line

The `gitomic` binary is the file-level door from a shell: read and write a ref by address, from anywhere, with no checkout.

```sh
$ gitomic read 'repo#main' notes/milk.md                       # print a path's content
$ gitomic ls   'repo#main' 'notes/**'                          # matching paths, one per line
$ gitomic grep 'repo#main' 'TODO' '*.md'                       # path:line for every match
$ gitomic write 'repo#main' -m edit  notes/milk.md=./milk.md   # one put, one commit
$ gitomic rm   'repo#main' -m drop   notes/old.md
$ gitomic mv   'repo#main' -m 'file it'  inbox/a.md archive/a.md
$ gitomic apply 'repo#main' -m batch  put new.md ./new.txt  rm old.md
```

**Address.** One argument, `<repo>#<ref>` — a repo path or URL, then the ref (default `main` with no `#`). QUOTE it in the shell: `#` is a glob operator under zsh's `extended_glob`, and `?` (a legal ref character) is one in every POSIX shell.

URL and scp-style addresses use `openRemoteRepository` for the command's lifetime. With `GITOMIC_CACHE_DIR` set, that open passes it as `cacheDir`, so each URL is cloned once into a kept bare repository there and every later command fetches only what changed; unset or empty, each command makes a temporary clone and removes it on exit. A temporary clone sets `gc.auto=0`, so one left behind by a killed process never starts a background gc. Explicit relative paths (`./` or `../`), absolute paths and drive paths stay local. A local-open failure never falls back to a remote. For example, `gitomic read 'file:///srv/state.git#main' note.md` needs no checkout in the current directory. Native Git handles the selected transport and its credentials. Cleanup failures produce a nonzero exit and diagnostics; a write may already have published, in which case its stdout receipt still identifies the landed commit.

**Origin.** `gitomic origin --repo <path>` prints the repository configured `origin` URL and one newline, then exits. `--repo` is required and explicit: there is no current-directory inference, no alternate-remote selection, no GitHub-replica fallback, and nothing is written. A missing, empty, unreadable or invalid repository or origin exits nonzero with a diagnostic naming the problem. Callers append `#main` and use the result as the repo half of any other verb address.

**Read verbs** open an immutable snapshot, pinned at `--at <oid>` or the tip:

| verb                                                                       | prints                                                               |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `read <addr> <path> [--at <oid>]`                                          | the path's exact content                                             |
| `ls <addr> [<glob>] [--at <oid>]`                                          | matching paths, sorted, one per line                                 |
| `grep <addr> <pattern> [<glob>] [--at <oid>]`                              | `path:line` for every line matching the JS regex `pattern`           |
| `log <addr> [<path>] [--at <oid>] [--stop-at <oid>] [-n <count>] [--json]` | full commit id and first message line; JSON: `CommitMeta[]`          |
| `diff <addr> --base <oid> [--at <oid>] [<glob>] [--json]`                  | `A`, `D`, or `M`, a tab, then the path; JSON: `{ path, from, to }[]` |

`read` on an absent path fails loudly (exit 1); `ls`/`grep` matching nothing print nothing and exit 0; `grep` skips a non-UTF-8 blob with a note on stderr rather than failing the whole scan.

For `log`, `--at` selects the starting commit; `-n` defaults to 50 and accepts 1–1,024. A glob counts matching commits, using first-parent blob changes and all paths at a root commit. Literal-file filters compare the existing exact-path blob identities instead of expanding whole trees; wildcard filters keep the whole-tree comparison. The filtered scan pages along the first-parent chain, 1,024 commits at a time, until `-n` matches are found or the chain ends; a filtered read of a path that matches nothing therefore walks the whole history rather than refusing at a window. Bounding that walk is the caller's job: `--stop-at <oid>` names a known-good ancestor that is examined and then ends the walk, so a no-match read costs the distance to the anchor, not the distance to the root. An anchor that is not an ancestor of the starting commit fails before any paging, and one reachable only through a second parent fails after the walk, because the walk follows first parents; both are exit 1 with a message naming the anchor and the depth walked. Stdout remains the complete result, and a short result names the address, starting commit, filter, inspected count and exclusions on stderr.

For `diff`, `--base` is required and `--at` selects the other endpoint, defaulting to one pinned tip. The optional glob narrows the blob-identity changes described under Reading. No changed paths means success with empty plain output or `[]` in JSON, but a missing endpoint is an error, including when both ids are equal.

Both commands calculate their complete result before writing stdout. Use `--json` for full commit messages and lossless paths. Malformed arguments exit 2; backend or history-data failures exit 1, with context on stderr and no partial result on stdout.

**Write verbs** open the store and land ONE commit per invocation:

| verb                                                                                        | edit(s)                                                                           |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `write <addr> -m <msg> [--json] [--expect <path>=<oid>]… [--create <path>]… <path>=<file>…` | one `put` per `<path>=<file>` (`-` is stdin)                                      |
| `rm <addr> -m <msg> [--json] [--expect <path>=<oid>]… <path>…`                              | one `rm` per path                                                                 |
| `mv <addr> -m <msg> [--json] <from> <to>`                                                   | one `mv`                                                                          |
| `apply <addr> -m <msg> [--base <oid>] [--json] <clause>…`                                   | one edit per `put`/`put-bytes`/`append`/`rm`/`mv` clause, in order, as one commit |

Every precondition is the git BLOB oid `ls`/a prior write reports — never a raw hash of the file's bytes. Unless `--expect <path>=<oid>` names it (or `--create`, a strict create), a path's precondition is auto-read the moment the command starts — present means "replace exactly this", absent means a create — and re-checked against whatever tree the commit actually attempts, so the auto-read stays race-safe. `put-bytes <path> <file> [--expect <oid> | --create]` reads raw bytes from a local file; `-` stdin is not supported. `apply` clauses apply in order against one pinned base (`--base <oid>`, default the tip), so `rm to.md` then `mv from.md to.md` frees the destination inside one commit while the reverse order refuses. A path spelled like a clause keyword is written `./put` — git's own path form, which the CLI strips (a gitomic path never begins with `./`).

`--writer <label>` labels the audit trail on any write verb. `--author "Name <email>"` records who acted; without it the author is the ident `git commit` would record (`git var GIT_AUTHOR_IDENT`), and gitomic stays the committer. When no ident resolves, the write still lands, authored by the committer, with a note on stderr. `--trailer Key=Value` (repeatable) adds trailers ahead of gitomic's own; a `Gitomic-*` key is refused (exit 2). `--json` replaces the bare-oid line with a one-line receipt — the output contract for a script: A write that creates a directory the base tree did not hold names the shallowest new directory on stderr — everything beneath it is implied — one line per invocation — `gitomic: minted a new directory: <path>`, or `gitomic: minted new directories: <a>, <b>` for several — and an ordinary edit prints nothing. Every path argument is repository-root relative, so the notice is what tells you a path composed from a deeper cwd landed a new copy at the root instead of editing the file you meant.

```sh
$ gitomic write 'repo#main' -m edit a.md=./a --json
{"oid":"9f3c2ab…","retries":0,"written":true,"unchanged":[],"report":[]}
```

A write that changes nothing still exits 0, so a repeated write is safe: `"written"` is then `false` and `oid` is the tip as it stood. `"unchanged"` lists the paths the command named that stayed as they were, because the content was already there or because the repository's gate put it back; stderr names them too, with and without `--json`.

**The repository's gate.** Every write verb runs the gate the repository declares in `.gitomic.conf` at the root of its tree, read from the write's base commit and never from the write itself (git-config syntax):

```ini
[candidate]
	derive = <command>   # exit 0 prints {"put": {path: content}, "rm": [path]}; exit 1 refuses (stdout lines are reasons)
	check = <command>    # exit 0 lands (stdout lines are the report); exit 1 refuses (stdout lines are the reasons)
	timeoutMs = 30000
```

Each command runs through `sh -c` with `GITOMIC_REPO`, `GITOMIC_BASE` and `GITOMIC_CANDIDATE` (the unpublished candidate commit) set, and the changed paths on stdin, NUL-separated. Derive runs before check and its edits land in the same commit. Either command's exit 1 refuses with its stdout lines verbatim; without those lines, the refusal says "refused without a reason" and includes the last eight stderr lines. Any other nonzero exit says "could not run"; exceeding the time limit also refuses. A derive refusal ends the attempt before check runs. A write that changes `.gitomic.conf` must change nothing else. A landed write's report goes to stderr as `report: <line>`, or into the `--json` receipt. The library takes the same gate as `transact`'s `candidate` option (`repositoryCandidate({ repo })`). Pass `onStep(step, ms)` to learn where a gated write's time goes: it is called as each step ends (`declaration`, `trust`, `gitDir`, `materialize`, and `deriveSpawn`/`derive`, `checkSpawn`/`check` for each command until its process started and for its whole run). It measures only and changes no verdict, as long as it does not throw: a throwing `onStep` fails the write. Pass `inProcess: { mode, resolve, compare }` to run a declared command in the caller's own process: gitomic still reads and trusts the declaration, then hands `resolve(kind, command, context)` each exact declared command (it may answer with a promise, so it can read the candidate's contents first; a rejection is handled like an in-process throw), and a returned function gets the spawned command's inputs as values (`gitDir`, `base`, `candidate`, `changed`) and returns its `{ code, stdout, stderr }`; `undefined` runs the command as declared. Under `"use"` the in-process run decides, under the declared limit; under `"shadow"` both run, the declared command decides, and `compare` sees both runs (an in-process throw arrives as `{ error }`). Under `"use"` an in-process throw, or a rejected `resolve`, fails the write as an error naming the kind and the declared command, with the throw as its `cause`; it is a fault of the gate, never a refusal. Under `"shadow"` a rejected `resolve` leaves the declared command to decide and reaches `compare` as `{ error }`. The work cannot be killed, so a caller claims only what it can bound. `readCandidateCommands({ repo, ref?, url? }, base)` returns the `{ derive?, check? }` a write at `base` would run, read and trusted as the gate reads and trusts them, so a caller prepares only commands a write would run; a base with no declaration returns `{}`, an untrusted declaration or one whose `[candidate]` keys refuse returns the `{ refuse }` a write would get, and a fault reading the declaration or its trust throws, as it does in the gate.

**Trust.** Nothing a repository declares runs until you have trusted that exact declaration, the way direnv allows an `.envrc` by its hash. A write whose base `.gitomic.conf` is not the trusted blob exits `4`, runs nothing, and names the blob and the command to run:

```console
$ gitomic trust 'repo#main'
.gitomic.conf 3f9a1c… at 81b2e0… declares:
  candidate.check=/opt/checks/state.sh
trusted: gitomic.trust = 3f9a1c… (local git config)
```

`trust` prints the declaration first, then records its blob in unversioned git config: `gitomic.trust` in a path repository's own config, or `gitomic.<url>.trust` in your global config for a URL address, whose throwaway clone keeps none. Any later edit of the file is a new blob, and writes refuse until you trust it again. Read verbs never need trust. The library records the same entry with `readRepositoryDeclaration` and `trustDeclaration`.

Trust pins the declaration's text, not the scripts it names. A trusted `check = sh ./check.sh` runs whatever `check.sh` the repository holds later; direnv has the same property. Name commands by absolute paths outside the repository to close it: hh's STATE declaration names checks in CODE `main` (`/hh/dev/tools/…`), so no STATE commit can change the code that judges it.

**Publishing through a remote.** A repository whose checkout is only a projection of a remote says so in the same file:

```ini
[publish]
	remote = origin   # the remote writes land at
	branch = main     # optional; default main
```

A write verb addressed to a checkout of it (a path, or a `file://` URL, to a non-bare repository) whose base declares `[publish]` for the addressed branch exits `2` and writes nothing, since it would land on the checkout's local ref and push nothing. The refusal names the address to use, read from the checkout's `remote.<remote>.url`: `gitomic apply '<url>#main' --base <oid> --writer '@seat' -m <message> put <path> <file>`; when that remote is not configured, it says so. A bare repository, a URL to one, and a branch `[publish]` does not name are written as before. The section is data and runs nothing, but it is part of the declaration, so adding it changes the blob and needs `gitomic trust` again.

### Projecting a checkout

`worktreeByteDifferences(root, baseEnv?)` observes raw checkout bytes against HEAD, independently of the index and clean filters. It returns sorted evidence rows `{ path, head, worktree }`: each side is `{ oid, mode }` or `"absent"`; `worktree` can also be `"type-mismatch"`. Ignored untracked paths are excluded. Cached paths also supply staged additions in repositories with HEAD; an index-only addition absent from the checkout has no raw difference. Unborn repositories report cached and nonignored untracked sources against an absent HEAD. A path disappearing during the scan is reported, and unexpected read or parse failures throw naming the repository/path. Executable bits are compared only when `core.fileMode` is true. Symlinks compare their target bytes; gitlink directories have no file bytes and are skipped, while absent or non-directory gitlinks report a type mismatch. The scan reads all tracked file bytes, hashes with the repository's SHA-1/SHA-256 format in process, and changes no index, ref or checkout file. An empty array means the queried file bytes and applicable modes match HEAD and there are no nonignored untracked sources. `worktreeDirtyPaths` retains Git's filtered, index-aware projection custody semantics.

`synchronizeCheckoutToCommit({ baseEnv })`, `worktreeDirtyPaths(root, baseEnv)`,
`checkedOutRef(root, baseEnv)` and `isBareRepository(root, baseEnv)` accept an
exact environment for their native Git children. Omit it to inherit the current
process environment. When supplied, it replaces that environment; include
`PATH` and any configuration Git needs. Private overlays, including scratch
`GIT_INDEX_FILE`, take precedence. Callers remove credentials from their own
environment before passing it; Gitomic knows no application credential names.

**Decision 2 — retained sources.** The library owns `sourceRef?: string` on `RemoteFirstProjectionRequest` and `ProjectCheckoutRequest`. It defaults to the destination `ref`; an explicit value must be fully qualified under `refs/` and is refused before Git runs otherwise. Set `remote` to a retained repository path and `sourceRef` to its retained ref to project a durable local commit without advancing origin. This proves local durability, not remote publication. Existing callers still fetch their destination branch, but a requested commit now must be that fetched tip or its ancestor: an object merely present in the checkout is refused. Superseded receipts prove the local tip against the same fetched oid. The existing checkout lock, fast-forward CAS, dirt preservation and outcome kinds remain the contract.

Writes land object-side, so a checkout of the written branch goes stale. `gitomic project <path>` fetches the branch (`--remote`, default `origin`; `--ref`, default `main`) and fast-forwards the checkout's index and working tree to it, preserving unrelated dirt; `apply --checkout <path>` does the same right after its write. One stdout line names the outcome: `kind=<kind> local=<oid> to=<oid>`.

Both verbs hold the **checkout lock**, `<git-common-dir>/km-state-write.lock`, so linked worktrees and the main checkout serialize on one file; `apply --checkout` takes it before it records the checkout's dirt and keeps it through the projection. They wait 15 s for another holder (`--lock-timeout <ms>`), then exit `5` naming the lock and, when the lock records it, the holder's pid and argv. A parent that already holds the lock passes its descriptor to a child `gitomic` as an inherited fd named by `GITOMIC_CHECKOUT_LOCK_FD`; the child adopts it instead of waiting on its own parent.

The lock uses the shared `@bearly/flock` native binding on Linux and macOS under Bun or Node 24. Both runtimes contend on the same kernel lock; an unavailable native binding refuses with exit `6` before writing and names its loading failure. The library exposes the lock at the subpath `gitomic/checkout-lock` (`holdCheckoutLock`, `checkoutLockPath`, `CHECKOUT_LOCK_NAME`, `CHECKOUT_LOCK_FD_ENV`); the root `gitomic` entry never imports it. The library's projection functions run under the caller's lock and never take it.

A caller that writes files in the checkout and lands them object-side builds its edits with `editsFromCheckout(root, paths, base)` from the root entry: each named path present in the checkout becomes a `put` of its UTF-8 content, anchored as the CLI's `put` anchors it (the path's oid at `base`, or a create), and each missing one an `rm` of its oid at `base`. A path absent from both, or named twice, refuses. Hold the checkout lock around the build, the `apply` and the projection that follows.

Product output — content, paths, matches, the oid or receipt — goes to stdout; narration and errors to stderr. The exit codes are the whole contract, and nothing fails silently:

| code | meaning                                                                                                                                                                           |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | ok                                                                                                                                                                                |
| `1`  | a runtime/data error — a read miss, invalid UTF-8, a backend failure, `RetriesExhausted`; the subject names itself                                                                |
| `2`  | a usage error — unknown verb, a missing or malformed argument or flag, a bad address, a write to a `[publish]` checkout                                                           |
| `3`  | a CAS precondition refusal (`EditDoesNotApply`), reported facts-only on stderr: the kind, path, expected and actual oids, and both commits — never an owner, role, or remediation |
| `4`  | the repository's gate refused the write (`CandidateRefused`): its reasons, then one line `code=candidate-refused base=<oid> reasons=<JSON array>`; the ref does not move          |
| `5`  | the checkout lock stayed busy past the wait — transient; nothing was written, then one line `kind=checkout-lock-busy path=<path>`                                                 |
| `6`  | `project` or `apply --checkout` cannot load the native checkout lock: nothing was written; the loading failure precedes `kind=runtime-unsupported`                                |

`read --log` and `commit <checkout>` are not in this version.

## When to use it

**Use it for:**

- Many writers, one clean history — no merge server, no application-data locks
- An audit trail on every change — who, why, and linear order, via plain `git log`
- Matching snapshot reads from anywhere — no checkout needed
- Plain git underneath: log it, push it, back it up

**Not for:**

- High write rates — low tens of commits/sec on the default `shell` backend (it spawns `git`), around a hundred on the in-process `iso` backend; not telemetry
- Code — replayed writes are not re-tested; keep code in review and CI
- Merging two _offline_ writers — CRDT territory. (Solo offline is fine; remote work can queue and replay on reconnect.)
- Side effects — the update function may re-run

## Alternatives & prior art

- **SQLite** — better for relational or high-rate data; files stop being files.
- **CRDTs** (Automerge, Yjs) — merge freely, but cannot enforce "only one may claim this."
- **Same idea elsewhere** — Gerrit NoteDb, git-bug, Irmin, Jujutsu. Datomic inspired the name and the philosophy.

## How it works

1. Writes build files straight into git's object database — many files, one commit.
2. Landing = move the ref to the new commit, only if nobody moved it first. Writers can be separate processes — the ref swap is atomic in every backend.
3. Lose the race? The update function re-runs on the winner's version — no merges. Retries back off by a random, roughly doubling delay (≤150ms; the jitter stops lockstep). Contention is bounded by TIME, not a fixed attempt count: a transaction keeps retrying for `retryBudgetMs` (default 30s), and the budget RESETS every time the ref advances — a writer landing means the race is making progress — so a healthy burst is never abandoned, while a transaction that makes no progress for the whole budget fails with `RetriesExhausted`. Writers in one process queue locally.
4. Commits carry who, why, and a receipt no other process can mint, so a retry cannot apply twice. When git's answer is unclear, recovery looks for that receipt among the commits that arrived since the one this transaction was built on, and fails loudly rather than walking the whole history.

Commit times are the wall clock, never earlier than the parent's plus one second, so `git log` and every reader that ages work by commit time see when a commit was made and a chain never runs backwards. Pass `clock` (unix seconds, an integer) to `open` or `openEvents` for deterministic ids: under one injected clock every backend produces the same commit id for the same input, and a retry the same id. The genesis keeps its fixed time on every backend.

The test suite runs 3 writers × 100 sustained writes and a 12-writer burst, checking that 300 of 300 land exactly once on one linear tip.

## Durability and trust

No repository or machine-wide git config is required. The shell backend needs git 2.36 or newer, supports SHA-1 and SHA-256 repositories, and passes `core.fsync=loose-object,reference` plus `core.fsyncMethod=fsync` on its own object and ref writes. The iso backend is SHA-1 only (use `shell` for SHA-256); it writes each loose object to a temporary file in the same directory, fsyncs it, renames it into place, then fsyncs the directory. Its ref compare-and-swap still uses git 2.36+. The `mem` backend also emits canonical SHA-1 objects.

**The one durability assumption, stated rather than hidden.** A finished commit is unreferenced for the moment between being written and the compare-and-swap that adopts it. gitomic does not pin it — that pin was the last thing it kept in your repo. It relies instead on git's default gc grace (`gc.pruneExpire = 2.weeks.ago`), which covers a millisecond-wide gap with room to spare. **The residual risk:** a repo set to an aggressive `gc.pruneExpire`, or anyone running `git gc --prune=now` or `git prune --expire=now` **at the same time as** a transaction, can reclaim that commit mid-flight. gitomic then fails the landing loudly on the missing object — it never moves the ref to something that is not there — but the transaction does not land. Do not schedule aggressive pruning against a repo that is being written.

gitomic is built for cooperating processes inside a trusted perimeter. Its path checks, CAS, receipt scan and audit trailers catch accidents. They are **not a security boundary**: a hostile process that can rewrite the repository or forge a writer label gets past all of them. Use filesystem and process isolation, and remote authorization, for that.

## Status

Three backends ship in v1:

- `shell` — shells out to git 2.36+; zero package dependencies; durability config is per invocation
- `iso` — optional; [isomorphic-git](https://isomorphic-git.org) reads objects through a Node-compatible filesystem while gitomic builds and durably writes them in-process; native CAS stays library-owned; an equivalence suite keeps all three backends bit-identical
- `mem` — in memory, no git program; instant unit tests against the same API

Run `bun run bench` to measure locally. On the development host the hardened 20-commit benchmark measured 9.56 commits/s for `shell` and 71.63 for `iso` (7.49×); absolute numbers depend heavily on filesystem and process-spawn cost.

Planned: offline queue with replay on reconnect · field-level claims · multi-ref transactions · lazy remote object fetching (URL opening currently creates a full bare clone).

MIT © Bjørn Stabell
