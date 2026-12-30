# Changelog

## Unreleased

- A write that changes nothing says so. The CLI names the unchanged paths on stderr, and its `--json` receipt gains
  `written` and `unchanged`; so does the library's `Committed` (`written: false` only when no commit was made). A path
  the repository's gate put back is named too. The exit code stays 0.
- The refusal of a `replace` that spans a whole file names a command that works; the old one gave `put` a `--base`.

## 0.13.0 — 2026-12-28

### Breaking

- On the shell and ISO backends, `head()` now requires an exact ref and refuses revisions
  such as `HEAD`, commit IDs and `<commit>:<path>`. Short branch names still work.
  Only `refs/heads/main` matches `main`, even when a tag has that name.

## 0.12.0 — 2026-12-28

### Breaking

- Writes, moves and removals now need the version you read (`--base` or `--expect`), or `--create` for a new file;
  without it they stop with exit code 2.

### Changed

- Give writes, moves and removals the version you read, or mark a new file for creation.
- In a multiline file, replace only the lines you changed.
- Use a literal path for history. List matching paths first when you have a pattern.
- Checkout recovery waits out short locks and preserves staged work it cannot verify.
- Readers can reuse a local copy and fetch several events in one Git command.

## 0.11.0 — 2026-12-08

Drafted 2026-10-28 and first published now; the 71 commits since the draft are summarised in the first Breaking entry and the last Added entry.

### Breaking

- Every `GitomicBackend` must implement `isAncestor` and `readHistory` (#40061); `readHistory` can skip to the commit at a first-parent depth.
- `GitomicBackend.readTreeDiff(repo, from, to)` is required (#29809): the paths
  whose entry, oid or mode, differs between two commits' trees, as `TreeChange`
  `{ path, from, to }` (a `TreeEntry` on each side, `undefined` where the path is
  absent), sorted by path, with neither tree listed. The shell backend runs one
  `git diff-tree -r -z --no-renames --no-abbrev --no-ext-diff` per pair, so what
  it holds grows with the change, not the tree; mem and iso compare the listings
  they hold. A status outside A, D, M and T, or a record that does not parse, is
  refused naming the record; a mode outside the listing vocabulary is refused by
  name, as `readTree` refuses it. Custom backends must implement it, and its
  answer must equal comparing the two `readTree` listings. A wrapper that
  projects `readTree` must project `readTreeDiff` too: spreading a backend passes
  it through unprojected.

### Changed

- `Reader.diff` reads one `readTreeDiff` instead of two whole listings (#29809)
  and validates only the entries it returns (27226: a verb validates the paths it
  exposes). A changed symlink or gitlink still refuses by name; an unchanged one
  no longer refuses the whole diff. The `Change[]` shape, the internal-path filter
  and the oid-only comparison are unchanged, so a mode-only change is still not a
  `Change`. A backend that projected `diff` through `readTree` alone now projects
  it through `readTreeDiff`.

### Added

- Since the October draft: `keptRepositoryName` (the kept copy's directory name); the actor reads its token from `<VARIABLE>` or the file `<VARIABLE>_FILE`; a reader can opt out of the snapshot blob memo; the journal records every offered ref with its candidate's receipt; each write reports its Git children and candidate reuse. Performance: buffered cat-file batch checks, reuse of the checked candidate tree, history reads decoded in slices, bounded cold named-ref admission, and fetches of only the named refs not already held. Kept Git processes read the repository config once and are reaped when their host ends; a transaction makes its backend calls one at a time.
- `gitomic log --stop-at <oid>` bounds a path-filtered read at a caller-supplied ancestor: the anchor commit is
  examined and the first-parent walk then ends, so a filter that matches nothing costs the distance to the anchor
  instead of the whole history (160.6 s and 100 pages on a 101,928-commit chain). An anchor that is not an ancestor
  fails before any paging, and one reachable only through a second parent fails after the walk naming the depth
  reached; both exit 1. Without the flag the walk is unchanged.

- `createShellBackend({ lifetime })`: who owns the processes a shell backend
  spawns. `"standalone"` (the default, unchanged) leads and holds a process
  group for each bounded command and for the history stream, forwards host
  signals to it and stops the group on a deadline, an overflow or an early
  return. `"inherit"` creates every child in the caller's own process group:
  Gitomic holds no group, forwards no signal and stops the direct child only, so
  a supervisor that already owns that group (a deadline-and-RSS attempt runner)
  charges, reaps and census-checks Git's helpers itself. POSIX group membership
  only: a descendant that calls setsid/setpgid leaves it, and the bare
  `runGit`/`runCommand`/`batchCheck` helpers have no backend and stay
  standalone. `sigterm: "drain"` with `"inherit"` is refused at construction.
  A stop signal that fails during a history-stream teardown is now reported as
  a `HistoryEdgesTeardown` whose `cause` is the walk's own failure, exactly as
  thrown, and whose `cleanup` is the failed stop; a failed stop in the bounded
  runner's deadline or overflow path settles the command instead of escaping as
  an uncaught timer error and keeps a standalone group held, and host signals
  forwarded to it, until its real close. `GitTimeout` says what the deadline
  stopped (`stopped: "group" | "child"`): the whole process group under
  standalone, only the command's own process under inherit.
- `repositoryCandidate({ inProcess })` runs a declared derive or check in the
  caller's process: `resolve(kind, command, context)` claims an exact declared
  command and returns an implementation that gets the spawned command's inputs
  as values; `"use"` lets it decide under the declared limit, `"shadow"` runs
  both, lets the declared command decide and reports both runs to `compare`.
  Declaration reading and trust are unchanged (27155). `resolve` may answer
  with a promise, so it can read the candidate's contents first. Under `"use"` an
  in-process throw or a rejected `resolve` fails the write naming the kind and
  the declared command, with the throw as its `cause`; under `"shadow"` the
  declared command decides and `compare` gets `{ error }`.
- `readCandidateCommands({ repo, ref?, url? }, base)`: the derive and check
  commands a write at `base` would run, read and trusted as `repositoryCandidate`
  reads and trusts them; `{}` with no declaration, the write's `{ refuse }` when
  it is untrusted or its keys refuse, and a throw for a fault reading the
  declaration or its trust, as in the gate (27155).
- `chainsUnder(prefix, { refs })` walks exactly the named refs under the prefix
  (local only; a name outside the prefix, or `refs` with `remote`, refuses before
  any read; an absent ref is omitted as `listRefs` omits it). One call is still
  one walk, so a caller that already listed the prefix bounds the commits one walk
  holds by passing the listing a slice at a time (28716).

### Changed

- `actorTrailersFromToken` accepts a colon in the session claim. A trailer line is `Key: value` and every
  reader takes the key up to the first colon, so a colon stays inside the one `Actor-Session` value; carriage
  return, line feed, NUL and the other control characters stay refused, since only a line break can forge a
  trailer. A Hab timer run's session is its run id, `<service>:<ms>`, and was refused, so every timer-run
  service write lost both trailers.

- A remote chain read fetches only what it does not already hold. The remote's answer is still taken
  fresh on every read — the `ls-remote` is unchanged and is what the read returns — and the
  `git fetch` is skipped when the oid just listed already sits at gitomic's private fetched ref. What
  the skip saves is network, not processes: a held read is `ls-remote` plus `rev-parse`, two
  processes, the same count a read cost before, and a moved or unheld tip adds the fetch and so costs
  three. Over a reader making twelve reads of one chain whose tip moves once, processes go 24 to 25
  and network operations 24 to 13. Nothing is cached: the skip is decided on equality with what was
  just listed, and a private ref whose commit cannot be read (an object that was pruned, or a ref
  naming a blob or a tree) does not count as held, so a damaged object store is still repaired by the
  fetch. A read that names `fetch:` extras keeps its unconditional fetch, because extras are never
  listed remotely. The new REQUIRED backend method `GitomicBackend.fetchedTip(repo, ref, remote)`
  answers it: the oid gitomic holds at its private ref for that remote, or `undefined` when it holds
  none or the commit cannot be read. The shell and iso backends implement it from the same
  private-name producer `fetchRefs` uses; the mem backend throws, exactly as it does for `fetchRefs`.
- Source CI uses Bun 1.4.3, the measured-good runtime for the shared CLI's early-close handling;
  the published CLI keeps its Node interpreter and Node `>=20` contract.
- The shell backend's `writeCommit` rebuilds only the directories a change
  touches (`ls-tree -z` top-down, `mktree -z --batch` bottom-up) instead of
  loading the parent's whole tree into a temporary index. The commit id is
  unchanged for every valid tree; a one-path commit on a 30,484-path tree went
  from 108 ms to 37 ms (27155). Handed a file and a directory with one name, it
  now refuses with `TreePathCollision` where the index route silently dropped
  one side. A rebuilt directory drops an empty subtree, as `write-tree` did; a
  directory the write does not touch keeps any empty subtree it already holds,
  which the index route dropped from the whole tree.
- Every backend's `writeCommit` refuses a path git cannot hold, by name, with
  the same check `normalizePath` uses: a backslash, empty, `.` or `..`
  components, a leading or trailing slash, NUL, and `.git` in every spelling
  `git fsck` flags as hasDotgit (any case; HFS+ ignorable code points such as
  `.g‌it`; NTFS trailing dots or spaces, a `:` stream suffix such as
  `.git::$INDEX_ALLOCATION`, and `git~1`). The shell index route silently
  ignored a `.git` path; a direct caller that never normalized now gets a
  `TypeError` naming the path (27155).

## 0.10.0 — 2026-10-03

### Breaking

- `GitomicBackend.listRefs` accepts `string | readonly string[]`: strings retain
  local and remote prefix behavior; arrays select exact full names locally only,
  omit absent refs, and list once per local Store attempt. Remote arrays and
  malformed/repeated names refuse before I/O; local empty arrays perform no I/O.
  Custom backends must implement the local array arm: a prefix-only implementation
  fails at its first array call. The external custom-backend population is unknown.
  This backend migration belongs in the next minor release on 0.x.

- `chainsUnder` refuses every chain it did not read to its root, not only one that
  ran out of budget below `limit` (27354). A chain that filled `limit` used to come
  back truncated with its oldest event still parented, so a caller could read it as
  complete and miss the oldest events; now `limit` bounds a chain that reached its
  root, and one that did not refuses by ref. `complete: true` — on `chainsUnder` and
  on `events({ at, complete: true })` — pages a chain of any length to its root in
  bounded `limit`-sized waves instead. A caller that wants one bounded page keeps it
  with `events({ at, limit })`.

- `GitomicBackend.readTreeExact(repo, commit, path)` is required (27226 part 2):
  the second tree entry point a Snapshot reads through. `get`, `oid` and `has`
  resolve one exact path with one scoped read — `git ls-tree -z --full-tree
  <commit> -- <path>` on the shell backend — instead of listing the whole tree.
  A path the tree does not hold answers `undefined`, and so does a directory,
  because a listing recurses trees away; a mode outside the listing vocabulary is
  refused by name, exactly as `readTree` refuses it. Custom backends must
  implement it, and its answer for a path `readTree` lists must be that path's
  entry byte for byte.

### Added

- A Snapshot has TWO entry points over ONE listing map (27226 part 2, @cto
  0f5c2039). `get`/`oid`/`has` take one scoped lookup per distinct path, memoised,
  so a reader naming n paths pays n small children and a repeat costs nothing;
  `keys(prefix)` still loads the whole listing once and keeps its `startsWith`
  contract, and once that listing is loaded every later exact read answers from it
  with no child. A batch caller that already knows its paths loads the listing once
  before reading them — km's authored land does — so a 300-path land is one
  listing and zero per-path children. The exact lookup never answers `keys`, and
  `keys` never assembles from partial lookups.

## 0.9.0 — 2026-09-30

### Added

- `shellBackend({ sigterm: "drain" })` lets a host drain already-running bounded Git commands on its first SIGTERM. The default remains `"forward"`; separate backends retain their own policy. Existing command deadlines still send TERM and then KILL after the existing grace period. SIGINT, SIGHUP and a second SIGTERM interrupt remaining commands.
- A draining host without another SIGTERM handler terminates by SIGTERM after its last bounded command settles. Hosts with their own handler retain control of their shutdown.

### Limits

- Deadlines belong to the parent process. Parent SIGKILL cannot run those deadlines or clean up Git descendants in separate process groups; external supervision must retain custody. Hab tracks this containment gap in [#26861](https://github.com/beorn/hh/blob/main/pm/@i/4-supervision/26861-escaped-descendant-custody.md).
- This release also includes the unpublished 0.6.0–0.8.0 changes below. Custom backends must adopt the `RefSwap` return contract introduced in 0.6.0.

## 0.8.0 — 2026-09-30

### Added

- `actorTrailersFromToken(raw, declaration)` and `parseActorTokenDeclaration(value, label?)`, exported from `gitomic`: the one decoder from an actor token (a compact JWS, decoded, never verified) to the `Actor-Session` and `Actor-Generation` trailers. The declaration names the variable and the two claims, so gitomic holds no issuer's names. An unreadable token answers `{ reason }` instead of trailers, naming the cause without quoting the token.
- `GitSignaled`, exported from `gitomic`: a native Git process interrupted by a signal rejects with its command, signal and captured stderr. The runner preserves the signal on both normal close and bounded commands whose helpers keep their pipes open, instead of inventing exit code 1. Ordinary numeric exit codes and live-command `GitTimeout` failures keep their existing behavior.

## 0.7.0 — 2026-09-26

### Added

- `CheckoutSyncOutcome` (and so `RemoteFirstProjectionOutcome`) gains `{ ok: false, kind: "index-locked", error, gitDetail, lockPath, lockAgeMs }`: a two-way merge that could not take the index lock another git process holds. It is chosen only from the failed merge's own stderr, at every `read-tree -m -u` site through one classifier; nothing was weighed or changed, and `lockAgeMs` tells a live holder's brief lock from a dead process's. Before, this read as `worktree-update-refused`, "an uncommitted local edit", listing unrelated dirt. A consumer switching exhaustively on the kind fails to compile until it places the new one; `gitomic project` exits 4 for it, as it did.

- `refreshKeptCopy({ repo, ref, remote, backend? })`: the one kept-copy refresh, exported. It reads `remote`'s tip without moving a ref, advances the kept `ref` to it (a ref another process moved is left alone; a held ref lock is waited out for about 200 ms, then named), and answers the tip. A remote Store's refresh runs the same function, so a caller keeping its own copy of the remote calls it instead of carrying a second implementation.

### Fixed

- The projection's local git runner pins `LC_ALL=C`, as the shell backend's runner does: `index-locked` is read from git's own stderr, and a translated git would read as the old dirt refusal.
- `projectRemoteFirstFastForward` and `projectCheckout` fetch through a private `refs/gitomic/fetch/<uuid>` ref with `--no-write-fetch-head`, released on every path, instead of writing the checkout's shared `FETCH_HEAD` and reading it back.

## 0.6.0 — 2026-09-25

### Changed (breaking for custom backends)

- `GitomicBackend.compareAndSwap` answers the new union `RefSwap` (`"swapped" | "moved" | "locked"`) instead of a boolean, and `GitomicBackend.compareAndSwapRemote` answers `{ landed: false } | { landed: true, kept: RefSwap }`. Callers that only want landed compare against `"swapped"`. A held ref lock is no longer indistinguishable from a lost lease. A backend or wrapper that returned `true`/`false` fails to typecheck until it answers the new shape.

### Added

- `Committed.kept` and `SequenceResult.kept`, typed `KeptCopy`: on a remote Store in either refresh mode, what its kept ref did after the publish landed — `"advanced"`, `"moved"` by another process, or `"locked"`. Absent when the publish touched no kept ref.

### Fixed

- A remote Store whose kept ref is locked (a `.lock` left by a Git process killed mid-update) retries for about 200 ms, then fails the refresh before any push, naming the lock file, instead of silently paying a refused lease and a fetch on every later write.

## 0.5.0 — 2026-09-25

### Added

- `Store.transactSequence` builds ordered content commits in one compare-and-swap attempt and publishes their final tip with optional side refs atomically. Each awaited step gets a fresh overlay, its own message, attribution and candidate gate; a rejected step leaves earlier steps intact. A lost lease replays the sequence against fresh tips, while a no-op step creates no commit.
- Event chains can `stage` commits before one atomic publication, and `transact` can decide from a bounded `from` tip without silently truncating the tail.
- Remote transactions can refresh after a rejected compare-and-swap to find an uncertain push's receipt before replay.

- `beside` on `Store.transact` (25312 E2a): a per-attempt function returning
  refs that land in the SAME atomic publish as the transaction's commit. It is
  called after the commit is written and before the compare-and-swap, with the
  commit, its base and the attempt's tree; a replay calls it again; a noop
  attempt never does. Any lost lease is a retry, unlike the events door's
  static `also`, which is final when lost. Needs a MULTI `publish` backend and
  refuses at the call otherwise. The `also`/`beside` validation is one
  function, `shapeRefUpdates`.
- `fetch` on `Store.transact`: refs whose tips every attempt reads in the SAME
  fetch as the store's ref (remote) or from the repository (local), handed to
  `update` (third argument) and `beside` as `tips`; a listed ref that does not
  exist yet is absent from the map, while the store's own ref stays strict. `fetchRefs`
  takes `{ absent: "omit" }`: a named ref the remote lacks is fetched as a
  pattern and left out instead of failing the whole fetch. `events({ at })`
  reads a chain at a tip already fetched, with no remote round trip.

- `authoredPaths` on `CheckoutSyncRequest` and `RemoteFirstProjectionRequest`
  (25350 S3): "paths whose checkout content IS this landing" — a write authored
  in the checkout lands files the caller already wrote. The projection proves
  every one first (the landing changed it, and the checkout holds the landed
  blob or is absent for a removal), then stages exactly those paths and never
  writes one, so a landing that also carries another writer's paths still ends
  clean. Any mismatch refuses as the new outcome `authored-mismatch`, naming the
  path and both blob oids, with nothing staged; a refused merge unstages them.

### Changed

- Commit times are the wall clock (25486). Every backend dated a commit one
  second after its parent, so a busy chain's dates fell hours behind the clock
  (316 STATE commits made over five hours carried five minutes of dates).
  `open` and `openEvents` take `clock?: () => number` (unix seconds, an
  integer; the wall clock by default), `CommitInput` carries `time`, and every
  backend writes the later of that time and the parent's plus one, so a chain
  never runs backwards. Pass a fixed or counting clock for deterministic
  commit ids across shell, iso and mem and across a retry; the genesis keeps
  its fixed time. A non-integer clock value or an unreadable parent time is a
  `TypeError` by name, replacing the silent `1` fallback. No CLI flag: the CLI
  is a wall-clock writer.

### Fixed

- A confirmed remote lease loss is distinguished from an uncertain push, and a chain-only rival is retried within the transaction budget.
- A fetch that loses the fetched-ref lock race to another fetch in the same
  repository waits 25-99 ms before retrying while the rival still holds the
  lock, and after its last attempt the error says how many times it lost,
  with git's error as its cause.

## 0.4.0 — 2026-09-24

### Removed

- `RemoteFirstProjectionRequest.preTransactTip` (25350 S2, 25436): deprecated and
  unread since 25393, whose first-parent walk against the index's tree id
  subsumes it; its in-repo callers are gone with it.

### Added

- The checkout lock (25350): `gitomic project` and `gitomic apply --checkout`
  hold `<git-common-dir>/km-state-write.lock` — the file hh's other checkout
  writers already take — for their whole checkout write, waiting 15 s
  (`--lock-timeout <ms>`) before exiting `5` with the lock path and the
  recorded holder. A parent holding the lock lends it to a child through
  `GITOMIC_CHECKOUT_LOCK_FD`. The Bun-only subpath `gitomic/checkout-lock`
  exports `holdCheckoutLock`, `checkoutLockPath`, `CHECKOUT_LOCK_NAME` and
  `CHECKOUT_LOCK_FD_ENV`; the root entry never imports it and still loads
  under Node.
- A runtime dependency, `@bearly/flock` (^0.1.1): the lock is flock(2) through
  `bun:ffi`, and Node has no flock API, so `project` and `apply --checkout`
  need Bun and exit `6` under Node, writing nothing; every other verb runs on
  either runtime.
- `editsFromCheckout(root, paths, base)` on the root entry (25350): the files a
  caller wrote in a checkout become edits against the snapshot it read — a
  present file a `put` under `put`'s own auto-read precondition, a missing one
  an `rm` anchored on its base oid; a path absent from both, or named twice,
  refuses. The CLI's `put` shares its file read and precondition.

- `batchCheck` checks ordered raw and peeled object names in one bounded Git
  process and reports missing objects or malformed batch answers explicitly.

### Fixed

- `gitomic project` and `gitomic apply --checkout` no longer report a checkout
  current, or merge over it, while its index holds an older tree than the tip
  (25393). Every projection first matches the index's tree id against the tip's
  first-parent history (no depth limit) and carries a match forward with the
  conditional two-way merge; a repaired projection reports `synchronized` with
  `repairedIndexFrom` on that variant only (CLI: `kind=synchronized … repaired-from=<oid>`), and an
  index matching no ancestor exits 4 (`dirt-unverifiable`), changing nothing.
  Reading the index never takes `.git/index.lock`: the common case compares
  with `diff-index --cached`, and only an index behind the tip has its tree id
  written from a copy of the index. The history walk reads in growing windows
  (256, 4,096, then 10,000 commits) and stops at the match, so a history longer
  than one process's output buffer no longer refuses.
- A local git command that does not run to completion (its output passed the
  buffer, it could not start, or a signal stopped it) is reported by its cause,
  such as `ENOBUFS`, never by its truncated output.

## 0.3.0 — 2026-09-23

### Fixed

- `createShellBackend({ gitExecutable })` uses one selected executable for all
  backend Git commands, including the version probe and repository resolver, so
  callers with a configured Git tool no longer fall back to an ambient `git`.

## 0.2.0 — 2026-09-22

### Added

- `GitomicBackend.readTree` and `readBlobs`, both REQUIRED members of the
  backend contract: one listing (path, mode, oid — no value read) and one
  batched read of blobs by oid. `transact` and `apply` read their base through
  them — whole-tree strict on shape, lazy on values — so a write fetches the
  blobs it names instead of decoding every blob of the tree on every attempt
  (0.9 s and 175 MB per write on a 19,670-blob tree, measured). `apply`
  prefetches its edit paths in one read; reads issued in one microtask
  coalesce into one read. Snapshot reads the same lazy base through
  `readTree(prefix)`, so `oid`, `has` and `keys` never read a blob. All four
  known implementers are updated (shell, mem, iso, and one out-of-tree wrapper
  that projects the shell listing); any other backend must add both members.

### Removed

- `GitomicBackend.readFiles`. Its two callers (transactions and Snapshot) read
  through `readTree` and `readBlobs`; a backend that wrapped `readFiles` to
  filter or observe reads wraps `readTree` instead.
- Author and committer as data (`Ident = { name, email }`). `open` and
  `openEvents` take a `committer`; `transact`, `apply`, and the events `transact`
  and `append` take a per-call `author`, which defaults to the committer.
  `CommitInput` carries both to every backend, and `CommitMeta` and `Event` read
  them back from the header. When neither is named, commits are byte-identical
  to before. An ident that git's `commit-tree` would rewrite is refused, and
  `identProblem` exposes the same check so callers can fall back first.
- Top-level `gitomic --help` and `gitomic -h` print the CLI usage and available
  verbs without opening a repository.
- `createShellBackend({ baseEnv })` snapshots an exact environment for every
  backend Git command, while `runGit(..., { env })` keeps overlay semantics.
- `danglingRefs` and `isMissingObjectFetchError` provide one dependency-free
  owner for missing local ref-object diagnosis, including actionable fetch
  errors from the shell backend.
- `gitomic/events`: an append-only event chain on one ref, driven by the same
  compare-and-swap loop as `transact` (`openEvents`, `listRefs`, `chainsUnder`).
  `Store.transact` and `openEvents` now share one loop (`src/engine.ts`): one
  CAS, one retry budget and one receipt search, not two.
- Four backend contract additions for event chains:
  - `CommitInput.parents`: the complete parent list; the first must equal
    `parent`, and the rest are kept commits. `CommitMeta.parents` reports every
    parent, and `CommitMeta.parent` stays as the first.
  - `allowEmpty`: an opt-in for commits that leave the tree unchanged. Only
    events use it; `transact` and `apply` still land nothing on an unchanged
    tree.
  - `trailers`: `CommitInput.trailers` writes caller trailers into the final
    block, ahead of gitomic's own, and `CommitMeta.trailers` reads them back in
    order. `Gitomic-*` keys are refused.
  - `listRefs`: every ref under a prefix, via `for-each-ref` locally or
    `ls-remote --refs` remotely.
- `GitomicBackend.readHistory` and `writeGenesis`, both optional. The first is a
  batched first-parent read over many tips; the second writes the canonical
  empty root an event chain starts from.
- MULTI: `GitomicBackend.publish(repo, updates, remote?)` moves many refs
  atomically, all or none: one `update-ref --stdin` transaction locally, one
  `git push --atomic` with a lease per ref remotely, check-all-then-set on mem.
  `expect` is a lease, not an assertion: each ref is updated, unchanged
  (already at oid) or a `Conflict` naming the ref, expect and observed tip, and
  the result lists every ref's outcome from git's per-ref report. `Conflict`
  gains `refs`, the refs whose lease was lost. `append` and `transact` take
  `also: [{ ref, expect, oid }]` to publish more refs with the event; a lost
  `also` lease is a `Conflict`, never a retry.
- `fetchRefs(prefixOrRefs, { repo, remote })` and `GitomicBackend.fetchRefs`:
  every ref under a prefix, or the named refs, in ONE `git fetch`, into the
  private namespace `refs/gitomic/fetched/<remote>/`. `chainsUnder` now reads a
  remote prefix: one fetch, then one walk.
- A leased delete in MULTI: `RefUpdate.oid` and `AlsoRef.oid` accept `null`,
  which deletes the ref at `expect` (a real id; a zero expect is a
  `TypeError`) in the same atomic publish, with the outcome `deleted`. A delete
  is strict: absent or elsewhere is a `Conflict` naming the observed value.
  Locally a `delete <ref> <expect>` line, remotely `:<ref>` with a lease; a
  lost remote lease costs one `ls-remote` to name the tip git did not report.
- An all-zero `expected` passed to `compareAndSwap` now means the ref must be
  absent (create-if-absent) on every backend. A remote swap that creates a ref
  missing locally no longer fails after the push has landed.

### Changed

- `Reader.log` reads the whole range in one process when the backend has
  `readHistory`. Without it, the per-commit walk is unchanged.
- The CLI's `log --json` records carry the new `parents` and `trailers` fields.
- `gitomic/events` publishes every event through `GitomicBackend.publish`, so a
  backend needs it to hold event chains. A remote chain reads through
  `fetchRefs` and no longer moves a local cache ref; `Store` is unchanged.

### Changed

- Transaction identity is now unique by construction instead of coordinated.
  Every `open` mints a UUID for that one live store and stamps it on each commit
  as a `Gitomic-Instance` trailer, beside a `Gitomic-Seq` counter that starts at
  zero and lives only in memory. `(instance, seq)` cannot collide with any other
  process, alive or dead, so retry deduplication needs nothing stored anywhere.
- `OpenOptions.writer` is now optional and purely a human-readable label for the
  audit trail (default `"gitomic"`). It may repeat across processes, restarts,
  and machines. Existing callers passing a writer keep working unchanged.
- `findTransaction` takes the transaction's base commit and its store instance:
  `findTransaction(repo, head, base, instance, seq)`. The search stops at `base`
  — nothing older can be the sought commit — so it reads only the commits that
  arrived during one publish attempt rather than a fixed near-tip batch, and
  still fails loudly when a chain runs past the horizon without reaching it.
- `CommitInput` carries `instance` beside `writer`, and is now exported.

### Removed

- The inflight commit pins under `refs/gitomic/inflight/`, with the hand-rolled
  loose-ref lockfile protocol (temp file, fsync, rename, directory fsync), the
  `.gitomic-keep` sentinel file, the ref-storage special case, and the combined
  publish-and-unpin ref transaction. A transaction now performs exactly one ref
  write: the publish. The pins guarded the window in which a completed commit is
  unreferenced; Git's default gc grace (`gc.pruneExpire = 2.weeks.ago`) covers
  that window instead. **Residual risk, now stated in the README rather than
  silently assumed:** an aggressive `gc.pruneExpire`, or `git gc --prune=now`
  running concurrently with a transaction, can reclaim the commit mid-flight —
  the publish then fails loudly on the missing object and never moves the ref.
  `createShellRuntime()` no longer returns `pinCommit`.
- The per-writer sequence ledger under `.gitomic/writers/`. Transactions no
  longer write bookkeeping into the tree they commit, and the retry path no
  longer reads the winner's whole tree to consult it. `.gitomic/` stays a
  reserved path namespace that callers cannot write.
- The writer lease refs under `refs/gitomic/writers/` and the backend's
  `acquireWriter` operation. The lease used a `kill(pid, 0)` liveness probe,
  so a stale lease plus a recycled process id could refuse every subsequent
  `open` permanently. Two live stores may now share a writer label; give
  simultaneous writers distinct labels so they do not share an inflight pin
  slot. Backends that wrap a built-in backend by spreading it are unaffected.

### Fixed

- A single blob that is not valid UTF-8 no longer makes an entire tree
  unreadable. The whole-tree read stopped eagerly decoding every blob, so
  `keys`, `has`, `set`, `delete` and `transact` all work in a tree that mixes
  text with an image, and an untouched binary blob rides into the next commit
  as the same object. Reading such a value still fails loudly and names the
  path — gitomic v1 values remain UTF-8 strings. `GitomicBackend.readFiles` may
  now return raw bytes for such an entry; a backend that only returns strings
  satisfies the signature unchanged.

## 0.1.0 — 2026-07-19

First implementation release.

### Added

- Atomic `open`, `head`, `at`, and `transact` core with a GitMap interface.
- Shell, isomorphic-git, and in-memory backends with object-ID equivalence.
- Filesystem, key-value, and unstorage adapters.
- Compare-and-swap replay, writer/sequence idempotency, and remote lease support.
- Generic versioned ownership-manifest parsing with caller-supplied path policy.
- Lease-free `openReader` snapshots and abortable local/remote ref-tip change streams.
- Prefix-scoped lazy Snapshot reads over the one backend read path, with loud
  low-level misses and whole-tree transaction strictness.

### Reliability

- Bounded transaction-receipt recovery with loud horizon failures in both Git backends.
- Durable object/ref writes, strict path and UTF-8 validation, and writer-generation ownership.
- Conformance coverage for concurrent writers, conflict semantics, README examples, packaging, and backend parity.
