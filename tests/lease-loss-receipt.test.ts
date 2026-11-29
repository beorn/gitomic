// @failure A push that landed remotely but reported unknown was retried until the whole retry budget ran out
//          (264 rounds in one live write, ~44 s), because the loop could not tell "the ref is already my own
//          commit" from "another writer won", and never refused a round that repeated the last one.
// @level    l1
// @consumer km state writes through gitomic's CAS loop
// @testonly none

import { describe, expect, test } from "vitest"

import { runCasLoop, type Attempt, type CasLoop } from "../src/engine.js"
import { RetriesExhausted } from "../src/errors.js"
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
  readonly publishAlwaysFails?: boolean
}): FakeLoop {
  const publishes: { next: Oid; expected: Oid }[] = []
  const attempts: Oid[] = []
  let refreshCalls = 0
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
      return options.publishAlwaysFails === true ? false : false
    },
    async findTransaction() {
      // The receipt search is local-only: a commit that exists solely on the remote is not found here.
      return undefined
    },
    async attempt(tip): Promise<Attempt<{ readonly oid: Oid; readonly rounds: number }>> {
      attempts.push(tip)
      return {
        kind: "write",
        next: NEXT,
        base: tip,
        instance: "instance-1",
        seq: 1,
        landed: (oid, retries) => ({ oid, rounds: retries + 1 }),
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
    const fake = fakeLoop({ remoteAfter: (attempted) => (attempted === 0 ? RIVAL : NEXT) })
    const result = await runCasLoop(fake.loop)
    expect(fake.attempts).toEqual([TIP, RIVAL])
    expect(result.oid).toBe(NEXT)
    expect(result.rounds).toBe(2)
  }, 3_000)

  test("a round that repeats the last tip and next is refused by name at once", async () => {
    const fake = fakeLoop({ remoteAfter: () => TIP, budgetMs: 30_000 })
    const started = Date.now()
    const failure = await runCasLoop(fake.loop).then(
      () => undefined,
      (error: unknown) => error,
    )
    const elapsed = Date.now() - started
    expect(failure, "a loop that cannot make progress must fail, not land").toBeInstanceOf(Error)
    expect(failure?.name, "the refusal must be named, not the budget's own expiry").not.toBe(
      new RetriesExhausted(1, 1).name,
    )
    expect(elapsed, "no-progress must be refused at once, not after the budget").toBeLessThan(500)
    expect(fake.publishes.length, "at most one repeated round before the refusal").toBeLessThanOrEqual(2)
  }, 3_000)
})
