import { objectOid } from "./git-object.ts"
import { assertRegularBlob, assertTreeShape, isGitPrefixNotFoundError, isPublicPath, normalizePath } from "./path.ts"
import type { BlobValue, GitomicBackend, Oid, TreeEntry, TreeListing } from "./types.js"
import { assertUtf8, decodeUtf8 } from "./utf8.ts"

/**
 * The base tree one transaction attempt or one Snapshot reads: scoped on SHAPE, lazy on VALUES.
 *
 * Only the paths a reader or a write touches are read from the tree (42107): an exact path, a prefix a `keys` asks
 * for, the ancestors of a path a write adds and the entries under it. Each is exposed where it is touched, so a
 * symlinked, gitlinked or colliding entry refuses the read or the write that meets it, and an untouched part of the
 * tree is never read. A VALUE is fetched only when a read asks for it — the update's `get`, the candidate's
 * `readBase`, or `apply`'s prefetch of its edit paths — and it is UTF-8-validated at that read, never for the blobs
 * the write does not touch. Reads issued in one microtask coalesce into one `readBlobs`; a value is memoised by oid.
 *
 * A transaction's base is created inside one attempt and never outlives it: a CAS replay builds a new one on the new
 * parent, so no memoised entry or value crosses parents. A Snapshot keeps ONE base for its whole life, pinned at its
 * one commit, over the one map `createSnapshotBase` grows (27226 part 2). A value or entry memoised at one commit can
 * never go stale; a read that failed is not memoised, so a later read of the same path asks the backend again.
 */
export type LazyBase = {
  readonly listing: TreeListing
  readonly algorithm: "sha1" | "sha256"
  has(path: string): boolean
  /** The blob oid at `path` from the listing — no value read, so it answers for a binary blob too. */
  oid(path: string): Oid | undefined
  /** The public paths of the listing, unsorted. */
  publicPaths(): string[]
  /** The stored value at `path`, decoded and validated at this read; `undefined` when absent. */
  get(path: string): Promise<string | undefined>
  /** Internal raw value for an OID-anchored move; no public GitMap byte read. */
  raw(path: string): Promise<BlobValue | undefined>
  /** Fetch the values of every listed path among `paths` in one read, so later `get`s answer from memory. */
  prefetch(paths: Iterable<string>): Promise<void>
  /** Whether writing `content` at `path` (or deleting it, `undefined`) changes the tree. Decided from the listing. */
  isChange(path: string, content: BlobValue | undefined): boolean
}

type Waiter = { readonly path: string; resolve(value: BlobValue): void; reject(error: unknown): void }

/**
 * THE policy site for the entries a read or a write exposes: every one must be a regular blob and the paths must be a
 * tree, refused by name before any value can be read. Each verb calls it with the paths it exposes, a write with the
 * base entries it touches (index.ts), so a symlink or gitlink refuses what meets it and nothing else (42107, 27226).
 *
 * One predicate decides a supported mode: assertRegularBlob in path.ts, called from here and from that verb site,
 * never a second mode test (27226, @cto acb610e6).
 */
export function assertExposed(listing: TreeListing, paths: readonly string[]): void {
  assertTreeShape(paths)
  for (const path of paths) {
    const entry = listing.get(path)
    if (entry !== undefined) assertRegularBlob(path, entry.mode, "blob")
  }
}

/**
 * The tree access of one Snapshot: ONE listing map that answers BOTH of a reader's questions, at the same commit
 * (27226 part 2, @cto 0f5c2039).
 *
 * `keys(prefix)` is the listing question. It loads `readTree` of that string prefix once and keeps it ("" is the
 * whole tree), so the listing answers every later `keys` and every exact path under that prefix, and its
 * `startsWith` contract is exactly what it always was: every backend's `readTree` takes a string prefix (42107).
 *
 * `get`/`oid`/`has` are the exact-path question. Each distinct path costs ONE scoped lookup (`readTreeExact`, one
 * directory read on the shell backend's kept `cat-file`) memoised into that same map, so a repeat costs nothing; a
 * path the tree does not hold is remembered as absent too. The exact lookup NEVER answers `keys`, and `keys` never
 * assembles from partial lookups — the map holds a subset of one whole listing, never a different tree.
 *
 * The base that reads VALUES is the ordinary LazyBase over that same live map, so the blob memo, the batching and
 * the read-error wrapping are the one implementation, not a second. Each verb validates the paths it exposes with
 * `assertExposed`, so a whole-tree refusal is not charged to a one-path read (27226), and the
 * one `assertRegularBlob` predicate still decides acceptability at both entry points.
 */
export type SnapshotBase = LazyBase & {
  /** Resolve the exact path through the one map; the first ask costs one scoped lookup, a repeat nothing. */
  resolveExact(path: string): Promise<void>
  /**
   * Load every entry whose path starts with `prefix` (a string prefix, as `readTree` takes it; "" is the whole tree)
   * into the one map, so a `keys` under it and every exact path under it answer with no further read; a prefix
   * nothing matches loads nothing (42107). A loaded prefix answers every longer prefix it starts.
   */
  listPrefix(prefix: string): Promise<void>
}

export function createSnapshotBase(
  backend: GitomicBackend,
  repo: string,
  commit: Oid,
  retention: BlobRetention = {},
): SnapshotBase {
  const entries = new Map<string, TreeEntry>()
  const base = createLazyBase(backend, repo, commit, entries, retention)
  const resolved = new Set<string>()
  const exact = new Map<string, Promise<void>>()
  let whole: Promise<void> | undefined
  const loadWhole = (): Promise<void> => {
    if (whole !== undefined) return whole
    const read = (async () => {
      for (const [path, entry] of await backend.readTree(repo, commit)) entries.set(path, entry)
    })()
    whole = read
    // A failed listing is not an answer: a later ask lists again.
    read.catch(() => {
      if (whole === read) whole = undefined
    })
    return read
  }
  // ONE in-flight scoped lookup per normalized path, held beside the answers it lands in. A path is marked
  // resolved only when its read lands, so concurrent first asks for the same path share the pending read instead
  // of each starting one (27226 part 2 re-review 4af05dc2). A rejected read leaves the map, so a later ask reads
  // again: an error is not an answer, and it is not a resolved path either.
  const loadExact = (normalized: string): Promise<void> => {
    const pending = exact.get(normalized)
    if (pending !== undefined) return pending
    const read = (async () => {
      const entry = await backend.readTreeExact(repo, commit, normalized)
      if (entry !== undefined) entries.set(normalized, entry)
      resolved.add(normalized)
    })()
    exact.set(normalized, read)
    read.catch(() => {
      if (exact.get(normalized) === read) exact.delete(normalized)
    })
    return read
  }
  // One read per prefix, held like an exact lookup's: a prefix already loaded, or the whole listing, answers every
  // path and every longer prefix under it, and a rejected read leaves the map so a later ask reads again. The backends
  // refuse a non-empty prefix that matches nothing with the named prefix-not-found error: here that part of the tree
  // is empty, which is an answer, so only that error is read as one.
  const prefixes = new Map<string, Promise<void>>()
  const covering = (path: string): Promise<void> | undefined => {
    if (whole !== undefined) return whole
    for (const [prefix, read] of prefixes) if (path.startsWith(prefix)) return read
    return undefined
  }
  const loadPrefix = (prefix: string): Promise<void> => {
    if (prefix === "") return loadWhole()
    const covered = covering(prefix)
    if (covered !== undefined) return covered
    const read = (async () => {
      let listing: TreeListing
      try {
        listing = await backend.readTree(repo, commit, prefix)
      } catch (error) {
        if (isGitPrefixNotFoundError(error)) return
        throw error
      }
      for (const [path, entry] of listing) entries.set(path, entry)
    })()
    prefixes.set(prefix, read)
    read.catch(() => {
      if (prefixes.get(prefix) === read) prefixes.delete(prefix)
    })
    return read
  }
  return {
    ...base,
    async listPrefix(prefix) {
      await loadPrefix(prefix)
    },
    async resolveExact(path) {
      const normalized = normalizePath(path)
      const covered = covering(normalized)
      if (covered !== undefined) return covered
      if (resolved.has(normalized)) return
      await loadExact(normalized)
    },
  }
}

/**
 * How a base keeps the blob values it reads (#35061, @cto ruling on the km materialisation spike). `retainBlobValues`
 * defaults to `true`, the documented memo: a blob read once is answered from the memo for this base's lifetime, so a
 * repeat costs nothing. With `false` NOTHING is memoised: every `get`/`raw` re-reads its blob from the backend, and a
 * second read of the same path is a second backend read - visible cost by contract, never a silent one. Nothing else
 * changes: the exact-read, immutable revision, validation, retry and error semantics are the same either way.
 */
export type BlobRetention = { readonly retainBlobValues?: boolean }

/** A lazy base over a listing already read: values fetched by oid on demand. */
export function createLazyBase(
  backend: GitomicBackend,
  repo: string,
  parent: Oid,
  listing: TreeListing,
  retention: BlobRetention = {},
): LazyBase {
  const algorithm = parent.length === 64 ? "sha256" : "sha1"
  const retainBlobValues = retention.retainBlobValues ?? true
  const memo = new Map<Oid, Promise<BlobValue>>()
  let pending: Map<Oid, Waiter[]> | undefined

  const unreadable = (oid: Oid, path: string, error: unknown): Error =>
    new Error(
      `cannot read Git blob at ${JSON.stringify(path)} (${oid}) in ${JSON.stringify(repo)} at commit ${parent}: ` +
        `${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  const settle = (oid: Oid, waiters: readonly Waiter[], read: ReadonlyMap<Oid, BlobValue>): void => {
    const value = read.get(oid)
    for (const waiter of waiters) {
      if (value === undefined) {
        memo.delete(oid)
        waiter.reject(
          new Error(
            `backend returned no blob ${oid} for Git blob at ${JSON.stringify(waiter.path)} in ${JSON.stringify(repo)} at commit ${parent}`,
          ),
        )
      } else {
        waiter.resolve(value)
      }
    }
  }
  const flush = async (batch: Map<Oid, Waiter[]>): Promise<void> => {
    let read: ReadonlyMap<Oid, BlobValue>
    try {
      read = await backend.readBlobs(repo, [...batch.keys()])
    } catch (error) {
      // The backend names the oid it could not read; the reader wants the PATH that asked. A batch of several oids
      // is re-read one oid at a time, so a present blob resolves and only the lost one rejects, naming its own
      // path, repo and commit with the backend's error as the cause. A rejected value leaves the memo, so a later
      // read of that path asks again instead of inheriting this failure.
      for (const [oid, waiters] of batch) {
        let alone: ReadonlyMap<Oid, BlobValue> | undefined
        try {
          alone = batch.size === 1 ? undefined : await backend.readBlobs(repo, [oid])
        } catch (own) {
          memo.delete(oid)
          for (const waiter of waiters) waiter.reject(unreadable(oid, waiter.path, own))
          continue
        }
        if (alone === undefined) {
          memo.delete(oid)
          for (const waiter of waiters) waiter.reject(unreadable(oid, waiter.path, error))
          continue
        }
        settle(oid, waiters, alone)
      }
      return
    }
    for (const [oid, waiters] of batch) settle(oid, waiters, read)
  }

  const request = (oid: Oid, path: string): Promise<BlobValue> =>
    new Promise<BlobValue>((resolve, reject) => {
      if (pending === undefined) {
        const batch = new Map<Oid, Waiter[]>()
        pending = batch
        // Every read issued before this microtask runs joins the same `readBlobs`.
        queueMicrotask(() => {
          pending = undefined
          void flush(batch)
        })
      }
      const waiters = pending.get(oid)
      const waiter: Waiter = { path, resolve, reject }
      if (waiters === undefined) pending.set(oid, [waiter])
      else waiters.push(waiter)
    })

  const stored = (path: string): Promise<BlobValue> | undefined => {
    const entry = listing.get(path)
    if (entry === undefined) return undefined
    let value = memo.get(entry.oid)
    if (value === undefined) {
      value = request(entry.oid, path)
      if (retainBlobValues) memo.set(entry.oid, value)
    }
    return value
  }

  return {
    listing,
    algorithm,
    has: (path) => listing.has(path),
    oid: (path) => listing.get(path)?.oid,
    publicPaths: () => [...listing.keys()].filter(isPublicPath),
    async get(path) {
      let value: BlobValue | undefined
      try {
        value = await stored(path)
      } catch (error) {
        // The memo is keyed by oid, so a shared promise was named after the first path that asked; this read names
        // its own path, with the backend's error (not the other path's wrapper) as the cause.
        const cause = error instanceof Error && error.cause !== undefined ? error.cause : error
        throw unreadable(listing.get(path)?.oid ?? "?", path, cause)
      }
      if (value === undefined) return undefined
      // The one UTF-8 check a write performs: on the value it reads, at the read.
      if (typeof value === "string") {
        assertUtf8(value, `Git blob at ${JSON.stringify(path)}`)
        return value
      }
      return decodeUtf8(value, `Git blob at ${JSON.stringify(path)}`)
    },
    async raw(path) {
      try {
        return await stored(path)
      } catch (error) {
        const cause = error instanceof Error && error.cause !== undefined ? error.cause : error
        throw unreadable(listing.get(path)?.oid ?? "?", path, cause)
      }
    },
    async prefetch(paths) {
      const reads: Promise<BlobValue>[] = []
      for (const path of paths) {
        const value = stored(normalizePath(path))
        if (value !== undefined) reads.push(value)
      }
      // A prefetch only warms the memo; a value that fails to decode is refused by the read that asks for it.
      await Promise.allSettled(reads)
    },
    isChange(path, content) {
      const entry = listing.get(path)
      if (content === undefined) return entry !== undefined
      const bytes = Buffer.from(content)
      return entry === undefined || entry.oid !== objectOid("blob", bytes, algorithm)
    },
  }
}
