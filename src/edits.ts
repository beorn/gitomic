import { objectOid, validateOid } from "./git-object.ts"
import { EditDoesNotApply, RelativeOnlyEditRefused } from "./errors.ts"
import { CANDIDATE_CONFIG } from "./candidate.ts"
import type { BlobValue, GitMap, Oid, Update } from "./types.js"

/**
 * The transaction map's internal hook that makes `to` keep the parent mode of `from` (an executable moved stays
 * executable). Symbol-keyed so it is not part of `GitMap`: only the move edit calls it, and a map without it moves
 * content only.
 */
export const KEEP_MODE_OF: unique symbol = Symbol("gitomic.keepModeOf")
export type ModeKeepingMap = GitMap & { readonly [KEEP_MODE_OF]?: (to: string, from: string) => void }

/** Opaque blob operations used by apply; GitMap's public value contract remains text-only. */
export const GET_RAW_VALUE: unique symbol = Symbol("gitomic.getRawValue")
export const SET_BYTES: unique symbol = Symbol("gitomic.setBytes")
type BlobEditMap = GitMap & {
  readonly [GET_RAW_VALUE]?: (path: string) => Promise<BlobValue | undefined>
  readonly [SET_BYTES]?: (path: string, content: Uint8Array) => void
}

/**
 * The paths an update will read, declared ahead of it so one attempt fetches
 * their values in ONE backend read instead of one per `await map.get`. Symbol-
 * keyed so it is not part of `Update`: `apply` sets it from its edit list, and
 * an update without it reads lazily as it goes.
 */
export const PREFETCH_PATHS: unique symbol = Symbol("gitomic.prefetchPaths")
export type PrefetchingUpdate = Update & { readonly [PREFETCH_PATHS]?: readonly string[] }

/** Every path an edit list reads before it writes: the anchor of each edit, both ends of a move. */
export function editPaths(edits: readonly Edit[]): readonly string[] {
  const paths = new Set<string>([CANDIDATE_CONFIG])
  for (const edit of edits) {
    if (edit.kind === "mv") {
      paths.add(edit.from)
      paths.add(edit.to)
    } else {
      paths.add(edit.path)
    }
  }
  return [...paths]
}

/**
 * The edits `apply` carries. Each names the anchor it was authored
 * against so it can re-check itself on a moved base (R44/R45).
 *
 * `expect` is the blob oid the author read at the base — the natural
 * `--base` per R46 ("the read's oid is the natural base"). `null` on a `put`
 * means the path must be ABSENT (a create). `append` carries no `--expect`
 * anchor but still requires its target to be PRESENT at the attempted tree:
 * an absent path is refused (`blob-present`) and never created, so a mistyped
 * path cannot silently land a stray file. `replace` checks that `oldText`
 * occurs exactly once in the path's content (`text-unique`).
 */
export type Edit =
  | { readonly kind: "put"; readonly path: string; readonly content: string; readonly expect: Oid | null }
  | { readonly kind: "put-bytes"; readonly path: string; readonly content: Uint8Array; readonly expect: Oid | null }
  | { readonly kind: "append"; readonly path: string; readonly content: string }
  | { readonly kind: "rm"; readonly path: string; readonly expect: Oid }
  | { readonly kind: "mv"; readonly from: string; readonly to: string; readonly expect: Oid }
  | { readonly kind: "replace"; readonly path: string; readonly oldText: string; readonly newText: string }

/**
 * #gate:gitomic-whole-file-replace — raised when `replace` matches an entire
 * multi-line file (including surrounding-whitespace-only differences) instead
 * of a targeted hunk, protecting against silent state loss from stale
 * whole-file drafts. Internal to gitomic's CLI exit mapping; library callers
 * observe `TypeError` (matching `replace old text cannot be empty`).
 */
export class WholeFileReplaceError extends TypeError {
  readonly path: string
  readonly head: Oid

  constructor(path: string, head: Oid) {
    super(
      `replace on ${path} spans the entire multi-line file at head ${head}; ` +
        `pass only the changed block to 'replace', or write the whole file with ` +
        `"gitomic apply <address> --base <the commit you read> -m <message> put ${path} <file>"`,
    )
    this.path = path
    this.head = head
  }
}

/** Whether `oldText` spans the whole of a multi-line file (a disguised whole-file `put`). */
function isWholeFileMultiLine(current: string, oldText: string): boolean {
  const withoutFinalNewline = current.endsWith("\n") ? current.slice(0, -1) : current
  if (!withoutFinalNewline.includes("\n")) return false
  return oldText === current || oldText.trim() === current.trim()
}

/** Count all positions where `search` begins in `text`, including overlapping occurrences. */
export function countOccurrences(text: string, search: string): number {
  if (search.length === 0) return 0
  let count = 0
  let pos = 0
  while ((pos = text.indexOf(search, pos)) !== -1) {
    count++
    pos += 1
  }
  return count
}

export type EditsDeclaration = {
  readonly relativeOnly: readonly string[]
}

/** Parse [edits] section of .gitomic.conf at `head`. */
export function parseEditsDeclaration(content: string, head: string): EditsDeclaration {
  const relativeOnly: string[] = []
  let inEdits = false
  const lines = content.split("\n")
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) continue
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const section = trimmed.slice(1, -1).trim().toLowerCase()
      inEdits = section === "edits"
      continue
    }
    if (!inEdits) continue
    const eq = trimmed.indexOf("=")
    if (eq < 0) {
      throw new Error(`${CANDIDATE_CONFIG} at ${head}: invalid [edits] entry ${JSON.stringify(trimmed)}`)
    }
    const key = trimmed.slice(0, eq).trim().toLowerCase()
    let value = trimmed.slice(eq + 1).trim()
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1)
    }
    if (key !== "relative-only") {
      throw new Error(`${CANDIDATE_CONFIG} at ${head}: unknown [edits] key '${key}'`)
    }
    if (value === "" || value.startsWith("/") || value.includes("..") || value.endsWith("/")) {
      throw new Error(`${CANDIDATE_CONFIG} at ${head}: invalid relative-only ${JSON.stringify(value)}`)
    }
    relativeOnly.push(value)
  }
  return { relativeOnly }
}

/** The git blob oid of some content, or `null` when the path is absent. */
function blobOid(content: string | undefined, algorithm: "sha1" | "sha256"): Oid | null {
  return content === undefined ? null : objectOid("blob", Buffer.from(content, "utf8"), algorithm)
}

async function currentOid(map: GitMap, path: string, algorithm: "sha1" | "sha256"): Promise<Oid | null> {
  const raw = (map as BlobEditMap)[GET_RAW_VALUE]
  if (raw !== undefined) {
    const content = await raw(path)
    if (content === undefined) return null
    return objectOid("blob", Buffer.from(content), algorithm)
  }
  return blobOid(await map.get(path), algorithm)
}

/**
 * Apply one edit list against the tree the transaction actually attempted.
 *
 * `base` is the commit the edits were authored against; `head` is the tip this
 * attempt is checking on (they differ once a concurrent writer has moved the
 * ref). Each edit re-checks its own precondition against `map`; the FIRST
 * failure throws {@link EditDoesNotApply}, which aborts the whole
 * transaction — never a three-way merge, never a partial apply. A caller
 * running this inside `store.transact` gets R45's replay for free: on a CAS
 * conflict `transact` re-reads the new tip and re-runs this function against
 * it, so a disjoint-path writer's change leaves every precondition here
 * holding and both writers land.
 */
export async function applyEdits(map: GitMap, base: Oid, head: Oid, edits: readonly Edit[]): Promise<void> {
  const conf = await map.get(CANDIDATE_CONFIG)
  let declaredRelativeOnly: ReadonlySet<string> = new Set()
  if (conf !== undefined) {
    const { relativeOnly } = parseEditsDeclaration(conf, head)
    if (relativeOnly.length > 0) {
      declaredRelativeOnly = new Set(relativeOnly)
      for (const edit of edits) {
        if (edit.kind === "put" || edit.kind === "put-bytes" || edit.kind === "rm") {
          if (declaredRelativeOnly.has(edit.path)) {
            throw new RelativeOnlyEditRefused(edit.path, edit.kind, head)
          }
        } else if (edit.kind === "mv") {
          if (declaredRelativeOnly.has(edit.to)) {
            throw new RelativeOnlyEditRefused(edit.to, edit.kind, head)
          }
          if (declaredRelativeOnly.has(edit.from)) {
            throw new RelativeOnlyEditRefused(edit.from, edit.kind, head)
          }
        }
      }
    }
  }
  const algorithm = validateOid(head).length === 64 ? "sha256" : "sha1"
  for (const [index, edit] of edits.entries()) {
    switch (edit.kind) {
      case "append": {
        const current = await map.get(edit.path)
        if (current === undefined) {
          throw new EditDoesNotApply(index, "append", "blob-present", edit.path, edit.path, "present", null, base, head)
        }
        map.set(edit.path, current + edit.content)
        break
      }
      case "put": {
        const current = await currentOid(map, edit.path, algorithm)
        if (current !== edit.expect) {
          throw new EditDoesNotApply(
            index,
            "put",
            edit.expect === null ? "blob-absent" : "blob-identical",
            edit.path,
            edit.path,
            edit.expect,
            current,
            base,
            head,
          )
        }
        map.set(edit.path, edit.content)
        break
      }
      case "put-bytes": {
        const current = await currentOid(map, edit.path, algorithm)
        if (current !== edit.expect) {
          throw new EditDoesNotApply(
            index,
            "put-bytes",
            edit.expect === null ? "blob-absent" : "blob-identical",
            edit.path,
            edit.path,
            edit.expect,
            current,
            base,
            head,
          )
        }
        const setBytes = (map as BlobEditMap)[SET_BYTES]
        if (setBytes === undefined) throw new TypeError("put-bytes requires a Gitomic byte-capable transaction map")
        setBytes(edit.path, edit.content)
        break
      }
      case "rm": {
        const current = await currentOid(map, edit.path, algorithm)
        if (current !== edit.expect) {
          throw new EditDoesNotApply(
            index,
            "rm",
            "source-identical",
            edit.path,
            edit.path,
            edit.expect,
            current,
            base,
            head,
          )
        }
        map.delete(edit.path)
        break
      }
      case "mv": {
        const sourceOid = await currentOid(map, edit.from, algorithm)
        if (sourceOid !== edit.expect) {
          throw new EditDoesNotApply(
            index,
            "mv",
            "source-identical",
            edit.from,
            edit.from,
            edit.expect,
            sourceOid,
            base,
            head,
          )
        }
        const destinationOid = await currentOid(map, edit.to, algorithm)
        if (destinationOid !== null) {
          throw new EditDoesNotApply(
            index,
            "mv",
            "destination-absent",
            edit.to,
            edit.to,
            null,
            destinationOid,
            base,
            head,
          )
        }
        // Source is present: its oid equalled a non-null expect. Copy raw bytes without decoding them.
        const raw = (map as BlobEditMap)[GET_RAW_VALUE]
        const source = raw === undefined ? await map.get(edit.from) : await raw(edit.from)
        if (source === undefined) {
          throw new Error(`move source ${JSON.stringify(edit.from)} vanished after its OID check`)
        }
        if (typeof source === "string") map.set(edit.to, source)
        else {
          const setBytes = (map as BlobEditMap)[SET_BYTES]
          if (setBytes === undefined) {
            throw new TypeError("moving a binary blob requires a Gitomic byte-capable transaction map")
          }
          setBytes(edit.to, source)
        }
        map.delete(edit.from)
        ;(map as ModeKeepingMap)[KEEP_MODE_OF]?.(edit.to, edit.from)
        break
      }
      case "replace": {
        if (edit.oldText.length === 0) {
          throw new TypeError("replace old text cannot be empty")
        }
        const current = await map.get(edit.path)
        if (current === undefined) {
          throw new EditDoesNotApply(index, "replace", "text-unique", edit.path, edit.path, "1", null, base, head)
        }
        const occurrences = countOccurrences(current, edit.oldText)
        if (occurrences !== 1) {
          throw new EditDoesNotApply(
            index,
            "replace",
            "text-unique",
            edit.path,
            edit.path,
            "1",
            String(occurrences),
            base,
            head,
          )
        }
        if (isWholeFileMultiLine(current, edit.oldText)) {
          if (declaredRelativeOnly.has(edit.path)) {
            throw new RelativeOnlyEditRefused(edit.path, "replace", head)
          }
          throw new WholeFileReplaceError(edit.path, head)
        }
        map.set(
          edit.path,
          current.replace(edit.oldText, () => edit.newText),
        )
        break
      }
    }
  }
}
