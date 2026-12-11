import type { Oid, RefUpdate } from "./types.js"

/** The proposed Git tree contains a file and one of that file's descendants. */
export class TreePathCollision extends Error {
  readonly file: string
  readonly descendant: string
  override readonly name = "TreePathCollision"
  readonly code = "tree-path-collision" as const

  constructor(file: string, descendant: string, options?: ErrorOptions) {
    super(
      `Git tree path collision: ${JSON.stringify(file)} is both a file and a directory prefix for ${JSON.stringify(descendant)}; delete one side in the same transaction`,
      options,
    )
    this.file = file
    this.descendant = descendant
  }
}

export class Conflict extends Error {
  override readonly name = "Conflict"
  /** Refs that moved during acquisition or whose publish lease was lost; empty otherwise. */
  readonly refs: readonly string[]
  /**
   * Whether a ref sits at a value this transaction did not lease (true), rather than a lock its holder will release
   * (false). A stale lease cannot be won by publishing the same expectation again.
   */
  readonly stale: boolean
  /** Where each lost lease's ref actually sat when the publish was refused (null: absent); held locks are not listed. */
  readonly observed: ReadonlyMap<string, Oid | null>

  constructor(
    message?: string,
    options?: ErrorOptions & {
      refs?: readonly string[]
      stale?: boolean
      observed?: ReadonlyMap<string, Oid | null>
    },
  ) {
    super(message, options)
    this.refs = options?.refs ?? []
    this.stale = options?.stale ?? false
    this.observed = options?.observed ?? new Map()
  }
}

export class RetriesExhausted extends Error {
  readonly retries: number
  /** The time budget the transaction was given to land within, in milliseconds. */
  readonly budgetMs: number
  override readonly name = "RetriesExhausted"

  constructor(
    retries: number,
    /** The time budget the transaction was given to land within, in milliseconds. */
    budgetMs: number,
    options?: ErrorOptions,
  ) {
    super(
      `transaction did not land within its ${budgetMs}ms retry budget (${retries} CAS attempts); ` +
        `raise retryBudgetMs or reduce writer contention`,
      options,
    )
    this.retries = retries
    this.budgetMs = budgetMs
  }
}

/**
 * A round that would republish the commit the previous round already failed to land, onto a tip that did not move.
 * Nothing of this transaction is on the ref, and replaying the same publish can only lose the same lease again, so the
 * loop refuses at once instead of spending its time budget. A definite no: nothing landed, and a retry with the same
 * plan cannot succeed.
 */
export class TransactionMadeNoProgress extends Error {
  readonly label: string
  /** The tip the previous round published onto and this round reads again. */
  readonly tip: Oid | null
  /** The commit both rounds tried to publish. */
  readonly candidate: Oid
  /** How many contended publishes this transaction had lost when the repeat was refused. */
  readonly retries: number
  override readonly name = "TransactionMadeNoProgress"
  /** Stable machine key; the same string across every backend and release. */
  readonly code = "transaction-made-no-progress" as const

  /** The beside lease that can never be won, when that is why: the ref sits at `actual`, never at `expect`. */
  readonly lease: { readonly ref: string; readonly expect: Oid | null; readonly actual: Oid | null } | undefined

  constructor(
    label: string,
    tip: Oid | null,
    candidate: Oid,
    retries: number,
    options?: ErrorOptions & {
      readonly lease?: { readonly ref: string; readonly expect: Oid | null; readonly actual: Oid | null }
    },
  ) {
    const short = (oid: Oid | null) => (oid === null || /^0+$/u.test(oid) ? "absent" : oid.slice(0, 8))
    const lease = options?.lease
    super(
      lease === undefined
        ? `transaction to ${label} made no progress: round ${retries + 1} would republish ${candidate} onto ${tip ?? "an absent ref"} again, ` +
            `where the previous round lost its lease and the tip did not move; nothing landed, and the same plan cannot succeed`
        : `transaction to ${label} made no progress: lease on ${lease.ref} expects ${short(lease.expect)} but the ref is at ` +
            `${short(lease.actual)}; the caller's lease is stale, nothing landed, and round ${retries + 1} would lease it the same way`,
      options,
    )
    this.lease = lease
    this.label = label
    this.tip = tip
    this.candidate = candidate
    this.retries = retries
  }
}

/**
 * A push whose run git could not finish, so whether the remote refs moved is unknown. The refs and the object ids
 * each push leased against are kept as `updates`, so a caller can inspect them before any retry.
 */
export class RemoteWriteOutcomeUnknown extends Error {
  override readonly name = "RemoteWriteOutcomeUnknown"
  readonly updates: readonly { readonly ref: string; readonly expect: Oid | null }[]

  constructor(updates: readonly { readonly ref: string; readonly expect: Oid | null }[], options?: ErrorOptions) {
    const leases = updates.map(({ ref, expect }) => `${ref} expected ${expect}`).join("; ")
    super(
      `remote write outcome is unknown for ${leases}; inspect the remote refs at their expected object ids before retrying`,
      options,
    )
    this.updates = updates.map(({ ref, expect }) => ({ ref, expect }))
  }
}

function formatPublicationReadback(
  verified: "no-receipt" | "unverified",
  verificationError: unknown,
  attempt:
    | {
        readonly candidate: Oid
        readonly base: Oid
        readonly expected: Oid | null
        readonly observed?: Oid | null
      }
    | undefined,
): string {
  if (verified === "unverified") {
    const detail = verificationError instanceof Error ? verificationError.message : String(verificationError)
    if (attempt !== undefined && attempt.observed !== undefined) {
      return `Ref readback failed at tip ${attempt.observed ?? "absent"}: ${detail}.`
    }
    return `Ref readback failed: ${detail}.`
  }
  if (attempt !== undefined && attempt.observed !== undefined) {
    const observed = attempt.observed ?? "absent"
    const expected = attempt.expected ?? "absent"
    if (attempt.observed === attempt.expected) {
      return `Readback saw tip ${observed} (unchanged from expected ${expected}; remote push may still be finishing); transaction absent as of readback.`
    }
    return `Readback saw tip ${observed} (advanced from expected ${expected} by another writer); transaction absent as of readback.`
  }
  return "Readback found no receipt; transaction absent as of readback."
}

/** A publish threw and its transaction receipt could not prove that it landed. */
export class PublicationUnknown extends AggregateError {
  readonly label: string
  readonly verified: "no-receipt" | "unverified"
  readonly attempt?:
    | {
        readonly candidate: Oid
        readonly base: Oid
        readonly expected: Oid | null
        readonly observed?: Oid | null
      }
    | undefined
  override readonly name = "PublicationUnknown"

  constructor(
    label: string,
    cause: unknown,
    verified: "no-receipt" | "unverified",
    verificationError?: unknown,
    attempt?:
      | {
          readonly candidate: Oid
          readonly base: Oid
          readonly expected: Oid | null
          readonly observed?: Oid | null
        }
      | undefined,
  ) {
    super(
      verified === "unverified" ? [cause, verificationError] : [cause],
      `Transaction publication to ${label} is unknown; do not blindly retry. ` +
        `${formatPublicationReadback(verified, verificationError, attempt)} ` +
        `Cause: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    )
    this.label = label
    this.verified = verified
    this.attempt = attempt
  }
}

/** The remote explicitly refused every requested update in this push. Nothing was retried. */
export class PublicationRejected extends Error {
  readonly updates: readonly RefUpdate[]
  /** The remote's per-ref reasons, in the same order as updates. */
  readonly reasons: readonly string[]
  readonly detail: string
  override readonly name = "PublicationRejected"

  constructor(
    updates: readonly RefUpdate[],
    /** The remote's per-ref reasons, in the same order as updates. */
    reasons: readonly string[],
    detail: string,
  ) {
    super(
      `Publication to ${updates.map(({ ref, expect, oid }) => `${ref} (candidate ${oid ?? "delete"}, expected ${expect ?? "absent"})`).join(", ")} was rejected: the attempt did not land; nothing was retried. ` +
        `A fresh transaction can be submitted after resolving the rejection. ${detail}`,
    )
    this.updates = updates
    this.reasons = reasons
    this.detail = detail
  }
}

/** The edit kinds `apply` carries. */
export type EditKind = "put" | "put-bytes" | "append" | "rm" | "mv" | "replace"

/**
 * Which precondition an edit failed. `put` and `rm` check the path's blob is
 * identical to the base's (`blob-identical`, or `blob-absent` for a create);
 * `mv` checks the source is identical (`source-identical`) AND the destination
 * is absent (`destination-absent`); `replace` checks the old text occurs exactly
 * once (`text-unique`); `append` checks its target is present (`blob-present`)
 * and refuses an absent path rather than creating one.
 */
export type PreconditionType =
  | "blob-identical"
  | "blob-absent"
  | "blob-present"
  | "source-identical"
  | "destination-absent"
  | "text-unique"

/**
 * A single edit could not be applied against the tree the transaction actually
 * attempted: the base moved under the edit's own path between authoring and
 * landing. The whole `apply` refuses — never a three-way merge, never a partial
 * apply — and this error names, as machine-branchable fields, exactly which
 * edit failed which precondition and the two commits between which it moved.
 * Facts only: no owner, role, routing, or remediation prose.
 *
 * For `text-unique`, `expected` holds `"1"` and `actual` holds the occurrence
 * count as decimal text, or `null` when the path is absent.
 */
export class EditDoesNotApply extends Error {
  /** Position of the failing edit in the `apply` list (0-based). */
  readonly editIndex: number
  readonly kind: EditKind
  readonly preconditionType: PreconditionType
  /** The path whose precondition failed (the destination path for `destination-absent`). */
  readonly path: string
  /**
   * What the precondition is anchored on. At the file level this equals
   * `path`; U2's node layer anchors on a node identity, extending this shape
   * without changing it.
   */
  readonly anchor: string
  /**
   * The content the precondition names — the expected git blob oid,
   * "1" for text-unique, "present" for blob-present, or `null` for "absent".
   */
  readonly expected: string | null
  /** What was actually there at the attempted tree — a git blob oid, decimal count for text-unique, or `null` for "absent". */
  readonly actual: string | null
  /** The commit the edit was authored against. */
  readonly base: string
  /** The commit the precondition was actually checked on (the attempted tree's tip). */
  readonly head: string
  override readonly name = "EditDoesNotApply"
  /** Stable machine key; the same string across every backend and release. */
  readonly code = "edit-does-not-apply" as const

  constructor(
    /** Position of the failing edit in the `apply` list (0-based). */
    editIndex: number,
    kind: EditKind,
    preconditionType: PreconditionType,
    /** The path whose precondition failed (the destination path for `destination-absent`). */
    path: string,
    /**
     * What the precondition is anchored on. At the file level this equals
     * `path`; U2's node layer anchors on a node identity, extending this shape
     * without changing it.
     */
    anchor: string,
    /**
     * The content the precondition names — the expected git blob oid,
     * "1" for text-unique, "present" for blob-present, or `null` for "absent".
     */
    expected: string | null,
    /** What was actually there at the attempted tree — a git blob oid, decimal count for text-unique, or `null` for "absent". */
    actual: string | null,
    /** The commit the edit was authored against. */
    base: string,
    /** The commit the precondition was actually checked on (the attempted tree's tip). */
    head: string,
    options?: ErrorOptions,
  ) {
    const expectedDesc = preconditionType === "text-unique" ? "1 occurrence of old text" : (expected ?? "absent")
    const actualDesc = actual ?? "absent"
    super(
      `edit-does-not-apply: ${kind} ${path} failed ${preconditionType}; ` +
        `expected ${expectedDesc}, found ${actualDesc} at head ${head} (authored against ${base})`,
      options,
    )
    this.editIndex = editIndex
    this.kind = kind
    this.preconditionType = preconditionType
    this.path = path
    this.anchor = anchor
    this.expected = expected
    this.actual = actual
    this.base = base
    this.head = head
  }
}

/**
 * An edit attempted a non-relative mutation (`put`, `put-bytes`, `rm`, `mv`)
 * on a path declared `relative-only` in `.gitomic.conf` [edits].
 */
export class RelativeOnlyEditRefused extends Error {
  readonly path: string
  readonly kind: EditKind
  readonly head: string
  override readonly name = "RelativeOnlyEditRefused"
  readonly code = "relative-only-edit-refused" as const

  constructor(path: string, kind: EditKind, head: string, options?: ErrorOptions) {
    super(
      kind === "replace"
        ? `gitomic: ${path} is declared relative-only in .gitomic.conf ([edits] relative-only at head ${head}); ` +
            `whole-file 'replace' is refused; pass only the changed block to 'replace', or use 'append'`
        : `gitomic: ${path} is declared relative-only in .gitomic.conf ([edits] relative-only at head ${head}); ` +
            `put, put-bytes, rm, and mv are refused; use 'replace' or 'append'`,
      options,
    )
    this.path = path
    this.kind = kind
    this.head = head
  }
}

/**
 * A native Git command outlived its time limit. Under the standalone lifetime the command led its own process
 * group and the whole group was stopped, so helpers Git started (ssh, index-pack) do not outlive it; under an
 * inherited lifetime only the command's own process was stopped and its helpers stay in the caller's process
 * group. Facts only: the command, the limit and what was stopped.
 */
export class GitTimeout extends Error {
  /** The Git command that was stopped, as `git <subcommand>` plus its target. */
  readonly command: string
  /** The limit it exceeded, in milliseconds. */
  readonly timeoutMs: number
  /** What the deadline stopped: the command's whole process group (standalone) or only its own process (inherit). */
  readonly stopped: "group" | "child"
  override readonly name = "GitTimeout"

  constructor(
    /** The Git command that was stopped, as `git <subcommand>` plus its target. */
    command: string,
    /** The limit it exceeded, in milliseconds. */
    timeoutMs: number,
    options?: ErrorOptions & { stopped?: "group" | "child" },
  ) {
    const stopped = options?.stopped ?? "group"
    super(
      `${command} did not finish within its ${timeoutMs} ms limit; ` +
        (stopped === "group"
          ? "its process group was stopped"
          : "its process was stopped; helpers it started stay in the caller's process group"),
      options,
    )
    this.command = command
    this.timeoutMs = timeoutMs
    this.stopped = stopped
  }
}

/**
 * A Git process the shell backend keeps open exited, or never started, while a request was in it, so that request
 * did not finish and what it changed is unknown until it is read again. The next request starts a fresh process.
 * One ended by a signal fails its request with {@link GitSignaled} instead, as a one-shot Git does, so a host tells
 * its own stop from a failure the same way on both paths. Facts only: the command, its exit code and what it said
 * on stderr during that request.
 */
export class GitProcessEnded extends Error {
  /** The kept Git command, as `git <subcommand>`. */
  readonly command: string
  /** Its exit code, or `null` when it never started (the cause is the spawn's error). */
  readonly code: number | null
  /** What it wrote to stderr during the request it ended in. */
  readonly stderr: string
  override readonly name = "GitProcessEnded"

  constructor(command: string, code: number | null, stderr: string, options?: ErrorOptions) {
    const how = code !== null ? `exited with code ${code}` : "ended"
    super(`${command} ${how} while a request was in it${stderr.trim() ? `: ${stderr.trim()}` : ""}`, options)
    this.command = command
    this.code = code
    this.stderr = stderr
  }
}

/**
 * A native Git process terminated by an observed signal: a one-shot command, or a kept process with a request in it.
 * The caller owns cancellation policy.
 */
export class GitSignaled extends Error {
  readonly command: string
  readonly signal: NodeJS.Signals
  readonly stderr: string
  override readonly name = "GitSignaled"

  constructor(command: string, signal: NodeJS.Signals, stderr: string, options?: ErrorOptions) {
    super(`${command} was interrupted by ${signal}${stderr.trim() ? `: ${stderr.trim()}` : ""}`, options)
    this.command = command
    this.signal = signal
    this.stderr = stderr
  }
}

/**
 * The repository's candidate check refused the tree this write would land. Nothing landed and the ref did not move.
 * `reasons` are the check's own lines, verbatim. `base` is the tip the candidate was built on. Facts only: gitomic
 * runs whatever check the caller or the repository's trusted base declares; it holds no policy of its own.
 */
/**
 * A transaction named a commit to keep that its base already contains: the merge is already made. Thrown on
 * every attempt, so a retry on a tip that gained the commit refuses instead of writing a second merge.
 */
export class AlreadyKept extends Error {
  /** The commit the transaction asked to keep. */
  readonly keep: string
  /** The base that already contains it. */
  readonly base: string
  override readonly name = "AlreadyKept"
  /** Stable machine key; the same string across every backend and release. */
  readonly code = "already-kept" as const

  constructor(keep: string, base: string) {
    super(`already kept: ${keep} is reachable from the base ${base}; nothing was written`)
    this.keep = keep
    this.base = base
  }
}

export class CandidateRefused extends Error {
  readonly reasons: readonly string[]
  /** The commit the refused candidate was built on. */
  readonly base: string
  override readonly name = "CandidateRefused"
  /** Stable machine key; the same string across every backend and release. */
  readonly code = "candidate-refused" as const

  constructor(
    reasons: readonly string[],
    /** The commit the refused candidate was built on. */
    base: string,
    options?: ErrorOptions,
  ) {
    super(`candidate-refused: ${reasons.length} reason(s) at base ${base}: ${reasons.join("; ")}`, options)
    this.reasons = reasons
    this.base = base
  }
}

/**
 * A streamed all-parent history-edge walk exceeded a hard producer cap and was
 * stopped. Raised before any record past the cap is yielded, and after the
 * child process group is stopped, so a bounded walk can never quietly return a
 * partial graph. Callers treat it as a resource refusal, never a short history.
 */
export class HistoryEdgesOverflow extends Error {
  override readonly name = "HistoryEdgesOverflow"
  /** Stable machine key; the same string across every backend and release. */
  readonly code = "history-edges-overflow" as const

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
  }
}

/**
 * A streamed history-edge walk could not prove its child process (standalone: its process group) had exited after
 * cancellation, or a stop signal it sent failed. `cause` is the failure in flight when teardown began, when there
 * was one; `cleanup` is the error a stop signal itself raised, kept apart so it never replaces that cause.
 */
export class HistoryEdgesTeardown extends Error {
  override readonly name = "HistoryEdgesTeardown"
  /** Stable machine key; the same string across every backend and release. */
  readonly code = "history-edges-teardown" as const
  /** The error a stop signal raised during teardown, when one did; the primary failure stays in `cause`. */
  readonly cleanup: unknown

  constructor(message: string, options?: ErrorOptions & { cleanup?: unknown }) {
    super(message, options)
    this.cleanup = options?.cleanup
  }
}
