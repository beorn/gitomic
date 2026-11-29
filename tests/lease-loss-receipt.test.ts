// @failure A push that landed remotely but reported unknown was retried until the whole retry budget ran out
//          (264 rounds in one live write, ~44 s), because the loop could not tell "the ref is already my own
//          commit" from "another writer won", and never refused a round that repeated the last one.
// @level    l1
// @consumer km state writes through gitomic's CAS loop
// @testonly none

import { describe, expect, test } from "vitest"

import { runCasLoop, type Attempt, type CasLoop } from "../src/engine.js"
import { Conflict, RetriesExhausted } from "../src/errors.js"
import { open } from "../src/index.js"
import { createMemBackend } from "../src/mem.js"
import type { Oid } from "../src/types.js"

const TIP = "a".repeat(40) as Oid
const NEXT = "b".repeat(40) as Oid
const RIVAL = "c".repeat(40) as Oid

interface FakeLoop {
  readonly loop: CasLoop<Oid, { readonly oid: Oid; readonly rounds: number }>
  readonly publishes: { next: Oid; expected: Oid }[]
  readonly attempts: Oid[]
}

/**
 * One writer whose publish always reports `false`, with the remote's own answer supplied separately: `remoteAfter`
 * is what a fresh read of the ref returns once the first publish has been attempted. That is the shape of a push
 * that landed and whose acknowledgement was lost.
 */
function fakeLoop(options: {
  readonly remoteAfter: (attempted: number) => Oid
  readonly budgetMs?: number
  /** Whether the lost publish is a definite stale lease (a ref sits at another value) or a lock a retry can win. */
  readonly stale?: boolean
}): FakeLoop {
  const publishes: { next: Oid; expected: Oid }[] = []
  const attempts: Oid[] = []
  let refreshCalls = 0
  let rounds = 0
  const loop: CasLoop<Oid, { readonly oid: Oid; readonly rounds: number }> = {
    label: "fake kept copy",
    retryBudgetMs: options.budgetMs ?? 1_000,
    async refresh() {
      refreshCalls += 1
      // The first read is the kept copy's tip; every later read is the fresh answer after the failed publish.
      return refreshCalls === 1 ? TIP : options.remoteAfter(publishes.length)
    },
    async publish(next, expected) {
      publishes.push({ next, expected })
      return { landed: false, stale: options.stale ?? false }
    },
    async findTransaction() {
      // The receipt search is local-only: a commit that exists solely on the remote is not found here.
      return undefined
    },
    async attempt(tip): Promise<Attempt<{ readonly oid: Oid; readonly rounds: number }>> {
      attempts.push(tip)
      rounds += 1
      return {
        kind: "write",
        next: NEXT,
        base: tip,
        instance: "instance-1",
        seq: 1,
        landed: (oid) => ({ oid, rounds }),
      }
    },
  }
  return { loop, publishes, attempts }
}

describe("lease loss (#39387)", () => {
  test("a push that lands but reports unknown publishes in one round", async () => {
    const fake = fakeLoop({ remoteAfter: () => NEXT })
    const result = await runCasLoop(fake.loop)
    expect(fake.publishes).toHaveLength(1)
    expect(result.oid).toBe(NEXT)
    expect(result.rounds).toBe(1)
  }, 3_000)

  test("a rival's commit at the tip is real contention and replans once with it", async () => {
    // The first refresh after a failed publish reads the rival's commit; the next one reads our landed commit.
    const fake = fakeLoop({ remoteAfter: (attempted) => (attempted <= 1 ? RIVAL : NEXT) })
    const result = await runCasLoop(fake.loop)
    expect(fake.attempts).toEqual([TIP, RIVAL])
    expect(result.oid).toBe(NEXT)
    expect(result.rounds).toBe(2)
  }, 3_000)

  test("a round that repeats the last tip and next is refused by name at once", async () => {
    const fake = fakeLoop({ remoteAfter: () => TIP, budgetMs: 30_000, stale: true })
    const started = Date.now()
    const failure = await runCasLoop(fake.loop).then(
      () => undefined,
      (error: unknown) => error,
    )
    const elapsed = Date.now() - started
    if (!(failure instanceof Error)) throw new Error("a loop that cannot make progress must fail, not land")
    expect(failure.name, "the refusal must be named, not the budget's own expiry").not.toBe(
      new RetriesExhausted(1, 1).name,
    )
    expect(elapsed, "no-progress must be refused at once, not after the budget").toBeLessThan(500)
    expect(fake.publishes.length, "at most one repeated round before the refusal").toBeLessThanOrEqual(2)
  }, 3_000)

  test("a held lock, unlike a stale lease, retries the same publish and can win", async () => {
    // The ref sits where we left it because another writer holds its lock, not because it moved: the holder releases
    // it, so the identical publish is the right retry (hh 25615).
    const fake = fakeLoop({ remoteAfter: (attempted) => (attempted <= 1 ? TIP : NEXT) })
    const result = await runCasLoop(fake.loop)
    expect(fake.publishes).toHaveLength(2)
    expect(result.oid).toBe(NEXT)
  }, 3_000)

  test("a store whose beside lease is stale refuses by name instead of spending its budget", async () => {
    // The door's own wiring: a stale Conflict on a beside ref reaches the loop as a definite stale lease, so a plan
    // that keeps recomputing the same publish is refused at once rather than retried to the end of the budget.
    const backend = createMemBackend()
    const store = await open({
      repo: "stale-beside-refusal",
      ref: "main",
      writer: "dev/14",
      backend,
      clock: () => 1_700_000_000,
      retryBudgetMs: 30_000,
    })
    await store.transact(async (map) => map.set("seed.md", "seed\n"), "seed")
    const BESIDE = "refs/beside/demo"
    let publishes = 0
    backend.publish = async () => {
      publishes += 1
      throw new Conflict(`lease lost, nothing published: ${BESIDE} is at ${RIVAL}, not absent`, {
        refs: [BESIDE],
        stale: true,
      })
    }
    const failure = await store
      .transact(async (map) => map.set("b.md", "b\n"), "write b", {
        beside: async (attempt) => [{ ref: BESIDE, expect: null, oid: attempt.next }],
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    if (!(failure instanceof Error)) throw new Error("a stale beside lease must not land")
    expect(failure.name).toBe("TransactionMadeNoProgress")
    // Refused before the repeat is even published: the loop knows the same stale lease cannot be won.
    expect(publishes, "the repeat is never attempted").toBe(1)
  }, 3_000)
})
