import * as nodeFs from "node:fs"

import { readBlob, readCommit, readObject, readTree, resolveRef } from "isomorphic-git"
import type { FsClient } from "isomorphic-git"

import {
  commitIdents,
  commitParents,
  commitTimestamp,
  encodeBlob,
  encodeCommit,
  encodeTreeEntries,
  formatCommitMessage,
  GENESIS_MESSAGE,
  INITIAL_TIMESTAMP,
  parseCommit,
  TRANSACTION_SEARCH_LIMIT,
  transactionLookupExceeded,
  transactionMatches,
  validateOid,
} from "./git-object.ts"
import type { GitObject, GitTreeObjectEntry } from "./git-object.js"
import { createDurableObjectWriter } from "./iso-durable.ts"
import { rejectLegacyProvenance } from "./options.ts"
import { assertGitPrefixMatched, assertTreePath, normalizePath, normalizePrefix } from "./path.ts"
import { createShellRuntime } from "./shell.ts"
import { assertTreeEntryMode, diffTreeListings } from "./types.ts"
import type {
  BlobValue,
  CommitInput,
  GitomicBackend,
  Oid,
  TreeChange,
  TreeEntry,
  TreeEntryMode,
  TreeListing,
} from "./types.js"
import { decodeBlob } from "./utf8.ts"

type BlobEntry = {
  kind: "blob" | "commit"
  mode: TreeEntryMode
  oid: Oid
}

type TreeNode = {
  kind: "tree"
  entries: Map<string, TreeNode | BlobEntry>
}

export function createIsoBackend(options: { fs?: FsClient } = {}): GitomicBackend {
  const fs = options.fs ?? nodeFs
  const objectWriter = createDurableObjectWriter(fs)
  const cache = {}
  const shellRuntime = createShellRuntime()
  const shell = shellRuntime.backend
  const resolveCommonGitDir = shellRuntime.resolveGitDir
  const refStorage = shellRuntime.refStorage
  const resolveGitDir = async (repo: string): Promise<string> => {
    const gitdir = await resolveCommonGitDir(repo)
    if ((await shellRuntime.objectFormat(repo)) !== "sha1") {
      throw new Error("iso backend supports SHA-1 repositories only; use the shell backend for SHA-256")
    }
    return gitdir
  }

  /**
   * Prove a tree object's bytes round-trip: re-encoding its entries (trees as the encoder's own `40000`, non-trees at
   * the real mode Git reported) must reproduce the object id it was read from. This is the UTF-8 and canonical Git
   * tree-order check (27226); it says nothing about whether a mode is ACCEPTABLE, which is decided where an entry is
   * exposed. `label` is the commit a refusal names, as `readTree` names it.
   */
  const assertCanonicalTree = (
    entries: readonly { type: string; mode: string; path: string; oid: string }[],
    treeOid: Oid,
    label: Oid,
  ): void => {
    const canonicalEntries = entries.map((entry): GitTreeObjectEntry => {
      if (entry.type === "tree") return { mode: "40000", path: entry.path, oid: entry.oid }
      return { mode: assertTreeEntryMode(entry.mode, entry.path, label), path: entry.path, oid: entry.oid }
    })
    if (encodeTreeEntries(canonicalEntries).oid !== treeOid) {
      throw new Error(`Git tree ${treeOid} contains path bytes that are not valid UTF-8 or canonical Git tree order`)
    }
  }

  const loadTree = async (gitdir: string, oid: Oid, commit: Oid, prefix = "", readPrefix = ""): Promise<TreeNode> => {
    const result = await readTree({ fs, gitdir, oid, cache })
    if (readPrefix === "") assertCanonicalTree(result.tree, oid, commit)
    const entries = new Map<string, TreeNode | BlobEntry>()
    await Promise.all(
      result.tree.map(async (entry) => {
        const path = prefix === "" ? entry.path : `${prefix}/${entry.path}`
        const intersects =
          readPrefix === "" ||
          path.startsWith(readPrefix) ||
          (entry.type === "tree" && readPrefix.startsWith(`${path}/`))
        if (!intersects) return
        if (entry.type === "tree") {
          entries.set(entry.path, await loadTree(gitdir, entry.oid, commit, path, readPrefix))
        } else {
          entries.set(entry.path, {
            kind: entry.type,
            mode: assertTreeEntryMode(entry.mode, path, commit),
            oid: entry.oid,
          })
        }
      }),
    )
    return { kind: "tree", entries }
  }

  // Named apart from isomorphic-git's `readTree`/`readBlob` imported above, which `loadTree` and this batch read call.
  const listTree = async (repo: string, oid: Oid, prefix?: string): Promise<TreeListing> => {
    const normalizedPrefix = prefix === undefined ? "" : normalizePrefix(prefix)
    const gitdir = await resolveGitDir(repo)
    const { commit } = await readCommit({ fs, gitdir, oid, cache })
    const root = await loadTree(gitdir, commit.tree, oid, "", normalizedPrefix)
    const listing = new Map<string, TreeEntry>()
    const visit = (node: TreeNode, prefix: string): void => {
      for (const [name, entry] of node.entries) {
        const path = prefix === "" ? name : `${prefix}/${name}`
        if (entry.kind === "tree") visit(entry, path)
        else if (path.startsWith(normalizedPrefix)) {
          // Every non-tree entry, blob or commit (a gitlink), with the mode Git reported — see shell.ts readTree.
          listing.set(path, { oid: entry.oid, mode: entry.mode })
        }
      }
    }
    visit(root, "")
    assertGitPrefixMatched(listing.size, repo, oid, normalizedPrefix)
    return listing
  }

  /**
   * Resolve ONE exact path by walking the tree from its root: isomorphic-git has no scoped tree read, so this reads
   * one tree object per path component instead of the whole tree and its canonical check runs at each level. A missing
   * component answers `undefined`, as does a final entry that is a tree — `listTree` recurses trees away, so a
   * directory is not a listing member. A non-tree entry's mode is narrowed through the same `assertTreeEntryMode`
   * boundary `listTree` uses.
   */
  const readTreeExact = async (repo: string, oid: Oid, path: string): Promise<TreeEntry | undefined> => {
    const normalized = normalizePath(path)
    const gitdir = await resolveGitDir(repo)
    const { commit } = await readCommit({ fs, gitdir, oid, cache })
    const parts = normalized.split("/")
    let treeOid = commit.tree
    for (let index = 0; index < parts.length; index += 1) {
      const result = await readTree({ fs, gitdir, oid: treeOid, cache })
      assertCanonicalTree(result.tree, treeOid, oid)
      const entry = result.tree.find((candidate) => candidate.path === parts[index])
      if (entry === undefined) return undefined
      if (index === parts.length - 1) {
        if (entry.type === "tree") return undefined
        return { oid: entry.oid, mode: assertTreeEntryMode(entry.mode, normalized, oid) }
      }
      if (entry.type !== "tree") return undefined
      treeOid = entry.oid
    }
    return undefined
  }

  // isomorphic-git has no tree-to-tree diff, so the change is the two listings compared: parity with shell, not its
  // bound; a walk pruned at equal subtree oids can come later on evidence (#29809).
  const readTreeDiff = async (repo: string, from: Oid, to: Oid): Promise<readonly TreeChange[]> =>
    diffTreeListings(await listTree(repo, from), await listTree(repo, to))

  const readBlobBatch = async (repo: string, oids: readonly Oid[]): Promise<ReadonlyMap<Oid, BlobValue>> => {
    const gitdir = await resolveGitDir(repo)
    const read = new Map<Oid, BlobValue>()
    await Promise.all(
      [...new Set(oids)].map(async (oid) => {
        let blob: Uint8Array
        try {
          blob = (await readBlob({ fs, gitdir, oid, cache })).blob
        } catch (cause) {
          throw new Error(
            `cannot read blob ${oid} in ${JSON.stringify(repo)}: ${cause instanceof Error ? cause.message : String(cause)}`,
            { cause },
          )
        }
        read.set(oid, decodeBlob(blob))
      }),
    )
    return read
  }

  /** The mode of `path`'s blob entry in the parent tree, or `undefined` when there is none. */
  const parentMode = (root: TreeNode, path: string): string | undefined => {
    let node: TreeNode | undefined = root
    const parts = path.split("/")
    const filename = parts.pop()
    for (const part of parts) {
      const next: TreeNode | BlobEntry | undefined = node.entries.get(part)
      node = next?.kind === "tree" ? next : undefined
      if (node === undefined) return undefined
    }
    const entry = filename === undefined ? undefined : node.entries.get(filename)
    return entry?.kind === "blob" ? entry.mode : undefined
  }

  const applyChange = (
    root: TreeNode,
    path: string,
    content: BlobValue | undefined,
    oid?: Oid,
    mode: "100644" | "100755" = "100644",
  ): void => {
    const parts = path.split("/")
    const filename = parts.pop()
    if (filename === undefined) throw new TypeError(`invalid git tree path: ${JSON.stringify(path)}`)
    let node = root
    const ancestors: { parent: TreeNode; name: string; child: TreeNode }[] = []
    for (const part of parts) {
      const parent = node
      const existing = node.entries.get(part)
      if (existing === undefined) {
        const child: TreeNode = { kind: "tree", entries: new Map() }
        node.entries.set(part, child)
        node = child
      } else if (existing.kind === "tree") {
        node = existing
      } else {
        throw new TypeError(`path component is not a tree: ${part}`)
      }
      ancestors.push({ parent, name: part, child: node })
    }
    if (content === undefined) {
      node.entries.delete(filename)
      for (const ancestor of ancestors.reverse()) {
        if (ancestor.child.entries.size !== 0) break
        ancestor.parent.entries.delete(ancestor.name)
      }
      return
    }
    const existing = node.entries.get(filename)
    if (existing?.kind === "tree") throw new TypeError(`path is a tree: ${path}`)
    if (oid === undefined) throw new Error(`missing prepared blob for ${JSON.stringify(path)}`)
    node.entries.set(filename, {
      kind: "blob",
      mode,
      oid,
    })
  }

  const writeCommit = async (repo: string, input: CommitInput): Promise<Oid> => {
    rejectLegacyProvenance(input)
    for (const path of input.changes.keys()) assertTreePath(path)
    const gitdir = await resolveGitDir(repo)
    const parents = commitParents(input)
    const parentResult = await readCommit({ fs, gitdir, oid: input.parent, cache })
    // shell's commit-tree refuses a missing parent; an object writer would not,
    // so check the kept commits exist before writing anything that names them.
    for (const kept of parents.slice(1)) await readCommit({ fs, gitdir, oid: kept, cache })
    const root = await loadTree(gitdir, parentResult.commit.tree, input.parent)
    const objects = new Map<Oid, GitObject>()
    const blobs = new Map<string, Oid>()
    for (const [path, content] of input.changes) {
      if (content === undefined) continue
      const blob = encodeBlob(Buffer.from(content))
      objects.set(blob.oid, blob)
      blobs.set(path, blob.oid)
    }
    // Each changed path keeps its parent entry's mode (a move keeps its source's), read before any change applies.
    const modes = new Map<string, "100644" | "100755">()
    for (const [path, content] of input.changes) {
      if (content === undefined) continue
      modes.set(path, parentMode(root, input.modeSources?.get(path) ?? path) === "100755" ? "100755" : "100644")
    }
    for (const [path, content] of input.changes) applyChange(root, path, content, blobs.get(path), modes.get(path))
    const tree = encodeTreeNode(root, objects)
    const timestamp = commitTimestamp(parentResult.commit.committer.timestamp, input.time)
    const commit = encodeCommit({
      tree,
      parents,
      timestamp,
      ...commitIdents(input),
      message: formatCommitMessage(input.writer, input.instance, input.message, input.seq, input.trailers),
    })
    objects.set(commit.oid, commit)
    // Durably written but unreferenced until the publish adopts it. No pin ref
    // guards that window; see the residual-risk note on the shell backend's
    // `writeCommit` and the reference docs/reference.md durability section.
    await objectWriter.writeObjects(gitdir, objects.values())
    return commit.oid
  }

  const findTransaction = async (
    repo: string,
    tip: Oid,
    base: Oid,
    instance: string,
    seq: number,
  ): Promise<Oid | undefined> => {
    const gitdir = await resolveGitDir(repo)
    let oid: Oid | undefined = tip
    let inspected = 0
    // Stop at `base`: the sought commit is its child, so nothing older can be it.
    while (oid !== undefined && oid !== base) {
      if (inspected >= TRANSACTION_SEARCH_LIMIT) throw transactionLookupExceeded(instance, seq)
      const { commit } = await readCommit({ fs, gitdir, oid, cache })
      inspected += 1
      if (transactionMatches(commit.message, instance, seq)) return oid
      oid = commit.parent[0]
    }
    return undefined
  }

  return {
    ...shell,
    head: async (repo, ref) => {
      const gitdir = await resolveGitDir(repo)
      return (await refStorage(repo)) === "files" ? resolveRef({ fs, gitdir, ref }) : shell.head(repo, ref)
    },
    readTree: listTree,
    readTreeExact,
    readTreeDiff,
    readBlobs: readBlobBatch,
    readCommit: async (repo, oid) => {
      validateOid(oid)
      const gitdir = await resolveGitDir(repo)
      // Require original bytes. Verified at isomorphic-git 1.38.10, index.cjs:
      // :4292 decodes UTF-8 non-fatally, :4409 normalizes payload, :5934 peels
      // tags, :5961 returns parsed metadata/signing payload, not original bytes.
      // tests/shell.test.ts's "reads ordinary/root metadata and walks the first
      // parent of a real merge" parity journey fails with typed readCommit.
      // oxlint-disable-next-line typescript/no-deprecated -- the typed reader cannot preserve this contract
      const result = await readObject({ fs, gitdir, oid, format: "content", cache })
      if (result.type !== "commit" || !(result.object instanceof Uint8Array)) {
        throw new Error(`cannot read commit ${oid} in ${JSON.stringify(repo)}: object is not a commit`)
      }
      return parseCommit(oid, result.object)
    },
    writeCommit,
    findTransaction,
    writeGenesis: async (repo) => {
      const gitdir = await resolveGitDir(repo)
      const objects = new Map<Oid, GitObject>()
      const emptyTree = encodeTreeEntries([])
      objects.set(emptyTree.oid, emptyTree)
      const genesis = encodeCommit({ tree: emptyTree.oid, timestamp: INITIAL_TIMESTAMP, message: GENESIS_MESSAGE })
      objects.set(genesis.oid, genesis)
      await objectWriter.writeObjects(gitdir, objects.values())
      return genesis.oid
    },
  }
}

function encodeTreeNode(node: TreeNode, objects: Map<Oid, GitObject>): Oid {
  const entries: GitTreeObjectEntry[] = []
  for (const [path, entry] of node.entries) {
    if (entry.kind === "tree") {
      if (entry.entries.size === 0) continue
      entries.push({ mode: "40000", path, oid: encodeTreeNode(entry, objects) })
      continue
    }
    // A path the write touches was admitted as a regular blob where the transaction exposed it, and is written 100644
    // or 100755; an untouched entry is carried with the mode Git has, as the shell writer carries it (42107).
    entries.push({ mode: entry.mode, path, oid: entry.oid })
  }
  const tree = encodeTreeEntries(entries)
  objects.set(tree.oid, tree)
  return tree.oid
}
