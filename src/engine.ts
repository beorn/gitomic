/**
 * The one compare-and-swap loop. Both doors use it: `Store.transact` (state =
 * the tree at the tip) and gitomic/events (state = the chain at the tip). A
 * door says how to read its state and build the next commit; the loop owns
 * contention, receipts and the retry budget, so there is exactly one of each.
 */
import { fullJitter, type RandomUnit } from "@bearly/pacing"
import {
  Conflict,
  PublicationRejected,
  PublicationUnknown,
  RetriesExhausted,
  TransactionMadeNoProgress,
} from "./errors.ts"
import type { Oid, RefUpdate } from "./types.js"

/** What one attempt decided against the tip it saw. */
export type Attempt<R> =
  | { readonly kind: "noop"; readonly result: R }
  | {
      readonly kind: "write"
      /** The commit to publish. */
      readonly next: Oid
      /** The commit this attempt was built on: the receipt search stops there. */
      readonly base: Oid
      /** The receipt that identifies this transaction if its acknowledgement is lost. */
      readonly instance: string
      readonly seq: number
      /** Refs that land in the SAME atomic publish as `next`, recomputed by every attempt (the store door's `beside`). */
      readonly beside?: readonly RefUpdate[]
      landed(oid: Oid, retries: number): R
    }

export type CasLoop<H extends Oid | null, R> = {
  /** Names the target in errors, e.g. `<repo> <ref>`. */
  readonly label: string
  readonly retryBudgetMs: number
  /** The current tip. */
  refresh(reason: "initial" | "after-rejection" | "after-unknown"): Promise<H>
  /**
   * Move the tip from `expected` to `next`, with `beside` in the same atomic publish. A lost lease says whether it is
   * `stale` — a ref sits at another value, so the same publish can never win — or a lock a retry can wait out.
   */
  publish(next: Oid, expected: H, beside: readonly RefUpdate[]): Promise<PublishAnswer>
  /** Search `winner`'s first-parent chain, back to `base`, for this receipt. */
  findTransaction(winner: H, base: Oid, instance: string, seq: number): Promise<Oid | undefined>
  /** `retries` is how many contended publishes this transaction has lost so far. */
  attempt(tip: H, retries: number): Promise<Attempt<R>>
}

/** What one publish did: landed, or lost its lease, and whether the loss is a definite stale lease. */
export type PublishAnswer = { readonly landed: true } | { readonly landed: false; readonly stale: boolean }

export async function runCasLoop<H extends Oid | null, R>(loop: CasLoop<H, R>): Promise<R> {
  let retries = 0
  // Contention policy lives HERE, not in callers: the budget is TIME, not a
  // fixed attempt count. Under CAS one publish wins per round, so the unluckiest
  // of N writers needs about N attempts — a fixed counter abandons a healthy
  // burst by construction. The deadline resets whenever the ref advances (some
  // writer landed): a burst that keeps landing someone is never abandoned, while
  // a transaction that makes no progress for the whole budget fails loudly.
  let deadline = Date.now() + loop.retryBudgetMs
  let refreshedWinner: { tip: H } | undefined
  /**
   * The publish the previous round lost: the same tip, candidate AND beside leases cannot win a race the previous
   * round just lost. A beside-only loss whose lease the next attempt refreshes is NOT the same publish, and retrying
   * it is the point (hh 39387).
   */
  let lastRound:
    | { readonly tip: H; readonly candidate: Oid; readonly beside: string; readonly stale: boolean }
    | undefined
  while (true) {
    const tip = refreshedWinner === undefined ? await loop.refresh("initial") : refreshedWinner.tip
    refreshedWinner = undefined
    const attempt = await loop.attempt(tip, retries)
    if (attempt.kind === "noop") return attempt.result
    const besideSignature = (attempt.beside ?? [])
      .map(({ ref, expect, oid }) => `${ref}:${expect ?? "absent"}:${oid ?? "delete"}`)
      .join("|")
    // A stale lease on the same publish can never win, so replaying it would spend the budget proving that. A held
    // lock is different: its holder releases it, and the same publish then succeeds.
    if (
      lastRound !== undefined &&
      lastRound.stale &&
      lastRound.tip === tip &&
      lastRound.candidate === attempt.next &&
      lastRound.beside === besideSignature
    ) {
      throw new TransactionMadeNoProgress(loop.label, tip, attempt.next, retries)
    }

    let publicationFailure: { cause: unknown } | undefined
    let stale = false
    try {
      const published = await loop.publish(attempt.next, tip, attempt.beside ?? [])
      if (published.landed) return attempt.landed(attempt.next, retries)
      stale = published.stale
    } catch (cause) {
      // A Conflict is the tool naming a definite rejection: nothing landed, so
      // there is no unknown outcome to resolve and nothing to retry.
      if (cause instanceof Conflict || cause instanceof PublicationRejected) throw cause
      publicationFailure = { cause }
    }

    if (publicationFailure === undefined) retries += 1
    // A false publish is usually contention; false or throw can also mean an
    // acknowledgement was lost after landing. Look for this exact receipt before
    // replaying: replaying a landed transaction would apply it twice. The scan
    // stops at `base`, so it reads only the commits that arrived during this
    // attempt.
    let winner: H
    let observation: { observed: H } | undefined
    const identity = { candidate: attempt.next, base: attempt.base, expected: tip }
    try {
      winner = await loop.refresh(publicationFailure === undefined ? "after-rejection" : "after-unknown")
      observation = { observed: winner }
      // A lease loss can be a landed push whose acknowledgement was lost. The refreshed tip is read from the ref
      // itself (the remote, for a remote store), so a tip that IS this attempt's own commit is the receipt: record it
      // as published instead of replaying it (hh 39387).
      if (publicationFailure === undefined && winner === attempt.next) {
        return attempt.landed(attempt.next, retries)
      }
      const landed = await loop.findTransaction(winner, attempt.base, attempt.instance, attempt.seq)
      if (landed !== undefined) return attempt.landed(landed, retries)
    } catch (verificationError) {
      if (publicationFailure !== undefined) {
        throw new PublicationUnknown(loop.label, publicationFailure.cause, "unverified", verificationError, {
          ...identity,
          ...observation,
        })
      }
      throw verificationError
    }
    if (publicationFailure !== undefined) {
      throw new PublicationUnknown(loop.label, publicationFailure.cause, "no-receipt", undefined, {
        ...identity,
        ...observation,
      })
    }
    // The ref advanced under us: a writer landed this round, so the race is
    // making progress — extend the budget rather than abandon a healthy burst.
    // Only the loop's own ref counts: a lease lost on a `beside` ref alone does
    // not extend the budget (every store write moves its ref, and a beside-only
    // loss is the rare path), so a transaction that never lands still fails.
    if (winner !== tip) deadline = Date.now() + loop.retryBudgetMs
    if (Date.now() >= deadline) throw new RetriesExhausted(retries, loop.retryBudgetMs)
    lastRound = { tip, candidate: attempt.next, beside: besideSignature, stale }
    refreshedWinner = { tip: winner }
    await delayForRetry(retries)
  }
}

const RETRY_BASE_MS = 4
const RETRY_CAP_MS = 150

/** Full-jitter retry delay from @bearly/pacing (25676). Never above RETRY_CAP_MS. */
export function delayForRetryMs(retries: number, random: RandomUnit = Math.random): number {
  return fullJitter(RETRY_BASE_MS, RETRY_CAP_MS, Math.min(retries, 6), random)
}

function delayForRetry(retries: number): Promise<void> {
  const milliseconds = delayForRetryMs(retries)
  return new Promise((resolve) => {
    // raw-lifecycle-ok: this transaction-owned backoff is awaited and cannot outlive its caller.
    setTimeout(resolve, milliseconds)
  })
}
