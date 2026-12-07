// The backend contract is Promise-returning, and mem answers from memory with nothing to await; an `async` method
// keeps a throw a rejection, as every other backend's is (hh 25615, @cto P4).
/* eslint-disable @typescript-eslint/require-await */
import {
  assertRefUpdates,
  commitIdents,
  commitParents,
  commitTimestamp,
  encodeCommit,
  encodeFiles,
  formatCommitMessage,
  GENESIS_MESSAGE,
  INITIAL_TIMESTAMP,
  isZeroOid,
  leaseConflict,
  objectOid,
  parseCommit,
  refUnderPrefix,
  TRANSACTION_SEARCH_LIMIT,
  transactionLookupExceeded,
  validateOid,
} from "./git-object.ts"
import type {
  BlobValue,
  CommitInput,
  CommitMeta,
  GitomicBackend,
  HistoryEdgeEvent,
  Oid,
  PublishResult,
  RefSwap,
  RefUpdate,
  TreeChange,
  TreeEntry,
  TreeListing,
} from "./types.js"
import { diffTreeListings } from "./types.ts"
import { rejectLegacyProvenance, validateRefNames } from "./options.ts"
import { assertGitPrefixMatched, assertTreePath, normalizePath, normalizePrefix } from "./path.ts"
import {
  historyEdgeParentBytes,
  historyEdgeRecordStartBytes,
  historyEdgesByteOverflow,
  historyEdgesRecordOverflow,
  normalizeHistoryEdgeByteCap,
  historySkip,
  normalizeHistoryEdgeRecordCap,
} from "./history-edges.ts"

type MemCommit = {
  oid: Oid
  content: Uint8Array
  /** Every parent in order; the first is the first-parent chain. Empty for a root. */
  parents: readonly Oid[]
  timestamp: number
  instance?: string
  seq?: number
  files: ReadonlyMap<string, BlobValue>
}

type MemRepo = {
  refs: Map<string, Oid>
  commits: Map<Oid, MemCommit>
  /** Every blob a commit of this repo names, by oid — what `readBlobs` answers from. */
  blobs: Map<Oid, BlobValue>
  /** The oid of each content already hashed, so a 20,000-file listing hashes each value once. */
  oidsByContent: Map<string, Oid>
}

function createInitialCommit(): MemCommit {
  const files = new Map<string, string>()
  const { tree } = encodeFiles(files)
  const commit = encodeCommit({ tree: tree.oid, timestamp: INITIAL_TIMESTAMP, message: GENESIS_MESSAGE })
  return {
    oid: commit.oid,
    content: commit.content,
    parents: [],
    timestamp: INITIAL_TIMESTAMP,
    files,
  }
}

const GENESIS_OID = createInitialCommit().oid

export function createMemBackend(): GitomicBackend {
  const repos = new Map<string, MemRepo>()

  const getRepo = (name: string): MemRepo => {
    let repo = repos.get(name)
    if (repo === undefined) {
      const initial = createInitialCommit()
      repo = { refs: new Map(), commits: new Map([[initial.oid, initial]]), blobs: new Map(), oidsByContent: new Map() }
      repos.set(name, repo)
    }
    return repo
  }

  const head = async (name: string, ref: string): Promise<Oid> => {
    const repo = getRepo(name)
    let oid = repo.refs.get(ref)
    if (oid === undefined) {
      oid = repo.commits.keys().next().value as Oid
      repo.refs.set(ref, oid)
    }
    return oid
  }

  /** The mem backend hashes like git: the same content is the same blob oid the shell backend reports. */
  const blobOid = (repo: MemRepo, content: BlobValue): Oid => {
    if (typeof content !== "string") {
      const oid = objectOid("blob", Buffer.from(content))
      repo.blobs.set(oid, Uint8Array.from(content))
      return oid
    }
    let oid = repo.oidsByContent.get(content)
    if (oid === undefined) {
      oid = objectOid("blob", Buffer.from(content, "utf8"))
      repo.oidsByContent.set(content, oid)
      repo.blobs.set(oid, content)
    }
    return oid
  }

  const readTree = async (name: string, commit: Oid, prefix?: string): Promise<TreeListing> => {
    const repo = getRepo(name)
    const found = repo.commits.get(commit)
    if (found === undefined) throw new Error(`unknown commit: ${commit}`)
    const normalizedPrefix = prefix === undefined ? "" : normalizePrefix(prefix)
    const listing = new Map<string, TreeEntry>()
    for (const [path, content] of found.files) {
      if (path.startsWith(normalizedPrefix)) listing.set(path, { oid: blobOid(repo, content), mode: "100644" })
    }
    assertGitPrefixMatched(listing.size, name, commit, normalizedPrefix)
    return listing
  }

  const readTreeExact = async (name: string, commit: Oid, path: string): Promise<TreeEntry | undefined> => {
    const repo = getRepo(name)
    const found = repo.commits.get(commit)
    if (found === undefined) throw new Error(`unknown commit: ${commit}`)
    const normalized = normalizePath(path)
    const content = found.files.get(normalized)
    if (content === undefined) return undefined
    return { oid: blobOid(repo, content), mode: "100644" }
  }

  // Mem holds every commit's files already, so the change is its two listings compared: parity, not a bound.
  const readTreeDiff = async (name: string, from: Oid, to: Oid): Promise<readonly TreeChange[]> =>
    diffTreeListings(await readTree(name, from), await readTree(name, to))

  const readBlobs = async (name: string, oids: readonly Oid[]): Promise<ReadonlyMap<Oid, BlobValue>> => {
    const repo = getRepo(name)
    const read = new Map<Oid, BlobValue>()
    for (const oid of new Set(oids)) {
      const content = repo.blobs.get(oid)
      if (content === undefined) throw new Error(`unknown blob: ${oid}`)
      read.set(oid, typeof content === "string" ? content : Uint8Array.from(content))
    }
    return read
  }

  const writeCommit = async (name: string, input: CommitInput): Promise<Oid> => {
    rejectLegacyProvenance(input)
    for (const path of input.changes.keys()) assertTreePath(path)
    const repo = getRepo(name)
    const parents = commitParents(input)
    const parent = repo.commits.get(input.parent)
    if (parent === undefined) throw new Error(`unknown parent commit: ${input.parent}`)
    for (const kept of parents.slice(1)) {
      if (!repo.commits.has(kept)) throw new Error(`unknown parent commit: ${kept}`)
    }
    const files = new Map(parent.files)
    for (const [path, content] of input.changes) {
      if (content === undefined) {
        files.delete(path)
      } else {
        files.set(path, typeof content === "string" ? content : Uint8Array.from(content))
        blobOid(repo, content)
      }
    }
    const { tree } = encodeFiles(files)
    const timestamp = commitTimestamp(parent.timestamp, input.time)
    const commit = encodeCommit({
      tree: tree.oid,
      parents,
      timestamp,
      ...commitIdents(input),
      message: formatCommitMessage(input.writer, input.instance, input.message, input.seq, input.trailers),
    })
    repo.commits.set(commit.oid, {
      oid: commit.oid,
      content: commit.content,
      parents,
      timestamp,
      instance: input.instance,
      seq: input.seq,
      files,
    })
    return commit.oid
  }

  const compareAndSwap = async (name: string, ref: string, next: Oid, expected: Oid): Promise<RefSwap> => {
    const repo = getRepo(name)
    const current = repo.refs.get(ref)
    // An all-zero expected means the ref must be absent: create-if-absent.
    if (isZeroOid(expected) ? current !== undefined : current !== expected) return "moved"
    if (!repo.commits.has(next)) throw new Error(`unknown next commit: ${next}`)
    repo.refs.set(ref, next)
    return "swapped"
  }

  // MULTI: check every lease first, then set every ref; nothing awaits in
  // between, so no other mem operation can interleave. A ref already at its
  // target is unchanged, as git's atomic push treats it; a delete is strict.
  const publish = async (name: string, updates: readonly RefUpdate[], remote?: string): Promise<PublishResult> => {
    if (remote !== undefined) throw new TypeError("the mem backend has no remotes; omit remote")
    const checked = assertRefUpdates(updates)
    const repo = getRepo(name)
    const lost = checked
      .map(({ ref, expect, oid }) => ({ ref, expect, oid, current: repo.refs.get(ref) }))
      .filter(({ expect, oid, current }) =>
        oid === null
          ? current !== expect
          : current === oid
            ? false
            : isZeroOid(expect)
              ? current !== undefined
              : current !== expect,
      )
    if (lost.length > 0) {
      throw leaseConflict(lost.map(({ ref, expect, current }) => ({ ref, expect, observed: current ?? "absent" })))
    }
    for (const { oid } of checked) {
      if (oid !== null && !repo.commits.has(oid)) throw new Error(`unknown commit to publish: ${oid}`)
    }
    const outcomes = checked.map(({ ref, oid }) => ({
      ref,
      outcome:
        oid === null
          ? ("deleted" as const)
          : repo.refs.get(ref) === oid
            ? ("unchanged" as const)
            : ("updated" as const),
    }))
    for (const { ref, oid } of checked) {
      if (oid === null) repo.refs.delete(ref)
      else repo.refs.set(ref, oid)
    }
    return { outcomes }
  }

  const findTransaction = async (
    name: string,
    tip: Oid,
    base: Oid,
    instance: string,
    seq: number,
  ): Promise<Oid | undefined> => {
    const commits = getRepo(name).commits
    let oid: Oid | undefined = tip
    let inspected = 0
    // Stop at `base`: the sought commit is its child, so nothing older can be it.
    while (oid !== undefined && oid !== base) {
      if (inspected >= TRANSACTION_SEARCH_LIMIT) throw transactionLookupExceeded(instance, seq)
      const commit = commits.get(oid)
      if (commit === undefined) throw new Error(`unknown commit: ${oid}`)
      inspected += 1
      if (commit.instance === instance && commit.seq === seq) return oid
      oid = commit.parents[0]
    }
    return undefined
  }

  const isAncestor = async (name: string, ancestor: Oid, descendant: Oid): Promise<boolean> => {
    const commits = getRepo(name).commits
    const seen = new Set<Oid>()
    const pending: Oid[] = [descendant]
    for (let oid = pending.pop(); oid !== undefined; oid = pending.pop()) {
      if (oid === ancestor) return true
      if (seen.has(oid)) continue
      seen.add(oid)
      const commit = commits.get(oid)
      if (commit === undefined) throw new Error(`unknown commit: ${oid}`)
      pending.push(...commit.parents)
    }
    return false
  }

  const listRefs = async (
    name: string,
    selection: string | readonly string[],
    remote?: string,
  ): Promise<ReadonlyMap<string, Oid>> => {
    if (remote !== undefined) throw new TypeError("the mem backend has no remotes; omit remote")
    const selected = typeof selection === "string" ? selection : validateRefNames(selection)
    if (typeof selected !== "string" && selected.size === 0) return new Map()
    const listed = [...getRepo(name).refs].filter(([ref]) =>
      typeof selected === "string" ? refUnderPrefix(ref, selected) : selected.has(ref),
    )
    return new Map(listed.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  }

  const readHistory = async (
    name: string,
    tips: readonly Oid[],
    options: {
      readonly exclude?: readonly Oid[]
      readonly limit?: number
      readonly allParents?: boolean
      readonly skip?: number
    } = {},
  ): Promise<CommitMeta[]> => {
    let skip = historySkip(options)
    const commits = getRepo(name).commits
    const exclude = new Set(options.exclude ?? [])
    const limit = options.limit ?? Number.POSITIVE_INFINITY
    const seen = new Set<Oid>()
    const read: CommitMeta[] = []
    // An explicit stack (never recursion): with `allParents` the whole ancestor closure is walked, otherwise the
    // first-parent chain is — the same order the previous single-parent loop emitted (#27099 slice 1).
    const walk = (start: Oid): void => {
      const stack: Oid[] = [start]
      while (stack.length > 0) {
        const oid = stack.pop() as Oid
        if (exclude.has(oid) || seen.has(oid) || read.length >= limit) continue
        const commit = commits.get(oid)
        if (commit === undefined) throw new Error(`unknown commit: ${oid}`)
        seen.add(oid)
        if (skip > 0) skip -= 1
        else read.push(parseCommit(oid, commit.content))
        if (options.allParents === true) for (const parent of commit.parents) stack.push(parent)
        else if (commit.parents[0] !== undefined) stack.push(commit.parents[0])
      }
    }
    for (const tip of tips) walk(tip)
    return read
  }

  const readHistoryEdges = async function* (
    name: string,
    tips: readonly Oid[],
    options: { readonly exclude?: readonly Oid[]; readonly maxBytes?: number; readonly maxRecords?: number } = {},
  ): AsyncIterable<HistoryEdgeEvent> {
    const maxBytes = options.maxBytes === undefined ? undefined : normalizeHistoryEdgeByteCap(options.maxBytes)
    const maxRecords = options.maxRecords === undefined ? undefined : normalizeHistoryEdgeRecordCap(options.maxRecords)
    const commits = getRepo(name).commits
    const exclude = new Set(options.exclude ?? [])
    const seen = new Set<Oid>()
    const stack: Oid[] = [...tips]
    let records = 0
    let bytes = 0
    // Charge the ONE canonical record (OID, each ` <parent>`, a newline) the SAME way the shell backend does, so the
    // same cap is the same wall on both. Each accepted token is charged BEFORE its event, mirroring the shell parser.
    const chargeBytes = (cost: number): void => {
      bytes += cost
      if (maxBytes !== undefined && bytes > maxBytes) throw historyEdgesByteOverflow(name, maxBytes, bytes)
    }
    while (stack.length > 0) {
      const oid = stack.pop()
      if (oid === undefined) break
      if (exclude.has(oid) || seen.has(oid)) continue
      const commit = commits.get(oid)
      if (commit === undefined) throw new Error("unknown commit: " + oid)
      seen.add(oid)
      records += 1
      chargeBytes(historyEdgeRecordStartBytes(oid))
      yield { kind: "commit", oid }
      for (const parent of commit.parents) {
        stack.push(parent)
        chargeBytes(historyEdgeParentBytes(parent))
        yield { kind: "parent", oid: parent }
      }
      // maxRecords counts COMPLETED commits, so it refuses before this record is closed by its end event.
      if (maxRecords !== undefined && records > maxRecords) throw historyEdgesRecordOverflow(name, maxRecords)
      yield { kind: "end" }
    }
  }

  const backend: GitomicBackend = {
    objectFormat: async () => "sha1",
    head,
    readCommit: (name, oid) =>
      Promise.resolve().then(() => {
        validateOid(oid)
        const found = getRepo(name).commits.get(oid)
        if (found === undefined) throw new Error(`cannot read commit ${oid} in ${JSON.stringify(name)}: unknown commit`)
        return parseCommit(oid, found.content)
      }),
    readTree,
    readTreeExact,
    readTreeDiff,
    readBlobs,
    writeCommit,
    compareAndSwap,
    findTransaction,
    isAncestor,
    listRefs,
    readHistory,
    readHistoryEdges,
    publish,
    fetchRefs: async () => {
      throw new TypeError("the mem backend has no remotes; fetchRefs needs a remote")
    },
    fetchedTip: async () => {
      throw new TypeError("the mem backend has no remotes; fetchedTip needs a remote")
    },
    // The initial commit every mem repo already holds IS the genesis.
    writeGenesis: async (name) => {
      getRepo(name)
      return GENESIS_OID
    },
  }
  return backend
}
