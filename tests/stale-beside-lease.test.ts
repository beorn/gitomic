// @failure A beside lease that claims a ref is absent while the ref exists was replayed for the whole retry budget,
//          because every round built a new candidate commit (the clock moves) and the no-progress check compared the
//          candidate too: one live write spun 8 rounds x 30 s (~1800 attempts) and then blamed writer contention.
// @level    l1
// @consumer km state writes through gitomic's CAS loop (item-chain leases beside the content ref)
// @testonly none

import { describe, expect, test } from "vitest"

import { runCasLoop, type Attempt, type CasLoop } from "../src/engine.js"
import { RetriesExhausted } from "../src/errors.js"
import { open } from "../src/index.js"
import { createMemBackend } from "../src/mem.js"
import type { Oid, RefUpdate } from "../src/types.js"

const TIP = "a".repeat(40) as Oid
const X = "d".repeat(40) as Oid
const Y = "e".repeat(40) as Oid
const BESIDE = "refs/beside/item"
const ABSENT = "0".repeat(40) as Oid

describe("a stale beside lease (gitomic engine)", () => {
  test("a lease that claims absence against an existing ref fails on round 2 by name, whatever the candidate", async () => {
    const backend = createMemBackend()
    let now = 1_700_000_000
    const store = await open({
      repo: "stale-beside-absent",
      ref: "main",
      writer: "dev/fixer",
      backend,
      // The clock moves, so every attempt builds a different candidate commit: the live shape.
      clock: () => now++,
      retryBudgetMs: 2_000,
    })
    const seed = await store.transact(async (map) => map.set("seed.md", "seed\n"), "seed")
    const multi = backend.publish
    if (multi === undefined) throw new Error("the mem backend publishes beside refs")
    await multi("stale-beside-absent", [{ ref: BESIDE, expect: ABSENT, oid: seed.oid }])
    const publish = multi.bind(backend)
    let publishes = 0
    backend.publish = async (...args: Parameters<typeof publish>) => {
      publishes += 1
      return publish(...args)
    }
    const started = Date.now()
    const failure = await store
      .transact(async (map) => map.set("b.md", "b\n"), "write b", {
        beside: async (attempt) => [{ ref: BESIDE, expect: ABSENT, oid: attempt.next }],
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    if (!(failure instanceof Error)) throw new Error("a lease on an existing ref that claims absence must not land")
    expect(failure.name, "named, not the budget's expiry").toBe("TransactionMadeNoProgress")
    expect(failure.message).toContain(`lease on ${BESIDE} expects absent but the ref is at ${seed.oid.slice(0, 8)}`)
    expect(publishes, "the same stale lease is never published twice").toBe(1)
    expect(Date.now() - started).toBeLessThan(1_000)
  }, 5_000)

  test("an ABA tip with valid beside leases still retries and lands", async () => {
    const fake = fakeLoop({
      // The first publish loses its lease on the tip; the tip is read back at the same value (moved and restored).
      publish: (round) => (round === 1 ? { landed: false, stale: true } : { landed: true }),
      lease: () => X,
      actual: () => X,
    })
    const result = await runCasLoop(fake.loop)
    expect(fake.publishes).toBe(2)
    expect(result.rounds).toBe(2)
  }, 3_000)

  test("a beside lease the caller refreshes is a new publish and lands (hh 39387)", async () => {
    const fake = fakeLoop({
      publish: (round, beside) => (beside[0]?.expect === Y ? { landed: true } : { landed: false, stale: true }),
      // The first attempt leases X; the ref is at Y; the next attempt refreshes its lease to Y.
      lease: (round) => (round === 1 ? X : Y),
      actual: () => Y,
    })
    const result = await runCasLoop(fake.loop)
    expect(fake.publishes).toBe(2)
    expect(result.rounds).toBe(2)
  }, 3_000)

  test("without a beside reader the loop keeps its old contract: a stale lease with new candidates exhausts", async () => {
    const fake = fakeLoop({
      publish: () => ({ landed: false, stale: true }),
      lease: () => X,
      actual: () => Y,
      budgetMs: 100,
      noReader: true,
    })
    const failure = await runCasLoop(fake.loop).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toBeInstanceOf(RetriesExhausted)
  }, 3_000)
})

function fakeLoop(options: {
  readonly publish: (
    round: number,
    beside: readonly RefUpdate[],
  ) => { readonly landed: true } | { readonly landed: false; readonly stale: boolean }
  readonly lease: (round: number) => Oid
  readonly actual: () => Oid | null
  readonly budgetMs?: number
  readonly noReader?: boolean
}): { loop: CasLoop<Oid, { readonly rounds: number }>; readonly publishes: number } {
  let rounds = 0
  const state = { publishes: 0 }
  const loop: CasLoop<Oid, { readonly rounds: number }> = {
    label: "fake store",
    retryBudgetMs: options.budgetMs ?? 1_000,
    async refresh() {
      return TIP
    },
    async publish(_next, _expected, beside) {
      state.publishes += 1
      return options.publish(state.publishes, beside)
    },
    async findTransaction() {
      return undefined
    },
    async attempt(tip): Promise<Attempt<{ readonly rounds: number }>> {
      rounds += 1
      // A new candidate every round, as a moving clock makes.
      const next = String(rounds).padStart(40, "f") as Oid
      return {
        kind: "write",
        next,
        base: tip,
        instance: "instance-1",
        seq: 1,
        beside: [{ ref: BESIDE, expect: options.lease(rounds), oid: next }],
        landed: () => ({ rounds }),
      }
    },
    ...(options.noReader === true
      ? {}
      : { readBeside: async (refs: readonly string[]) => new Map(refs.map((ref) => [ref, options.actual()])) }),
  }
  return {
    loop,
    get publishes() {
      return state.publishes
    },
  }
}
