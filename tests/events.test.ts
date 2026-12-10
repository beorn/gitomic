// @failure gitomic/events could lose or double-write an event on a race, drop the commit an
// event keeps, silently regress into one git process per commit, or make an unchanged
// `apply` land an empty commit.
// @level l1
// @consumer yrd's event chains (slice 3b, @i/10-yrd/25040) and anything reading refs like Redis keys
/**
 * @reach fs-walk <fixture-only: history walks use isolated Git repositories; package docs use exact paths>
 */
//
// Acceptance of @i/10-yrd/25039. Each describe block names the acceptance row it proves.

import childProcess from "node:child_process"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, test, vi } from "vitest"

import { chainsUnder, listRefs, openEvents } from "../src/events.js"
import type { EventInput } from "../src/events.js"
import { apply, Conflict, open } from "../src/index.js"
import { createIsoBackend } from "../src/iso.js"
import { createMemBackend } from "../src/mem.js"
import { createShellBackend } from "../src/shell.js"
import type { GitomicBackend, Oid } from "../src/types.js"
import { createBareRepo, git, gitWithInput } from "./helpers/git.js"

const CHAIN = "refs/events/demo"

type Target = { name: string; repo: string; backend: GitomicBackend; cleanup(): Promise<void> }

async function targets(): Promise<Target[]> {
  const shell = await createBareRepo()
  const iso = await createBareRepo()
  return [
    { name: "shell", repo: shell.repo, backend: createShellBackend(), cleanup: shell.cleanup },
    { name: "iso", repo: iso.repo, backend: createIsoBackend(), cleanup: iso.cleanup },
    { name: "mem", repo: "events-mem", backend: createMemBackend(), cleanup: async () => {} },
  ]
}

async function withTargets(run: (target: Target) => Promise<void>): Promise<void> {
  for (const target of await targets()) {
    try {
      await run(target)
    } finally {
      await target.cleanup()
    }
  }
}

/** A work commit on refs/heads/main that an event can keep. */
async function workCommit(target: Target, path: string): Promise<Oid> {
  const store = await open({ repo: target.repo, ref: "refs/heads/main", writer: "work", backend: target.backend })
  const committed = await store.transact(async (map) => map.set(path, `${path}\n`), `write ${path}`)
  return committed.oid
}

function gitSpawns(spy: { mock: { calls: unknown[][] } }): number {
  return spy.mock.calls.filter((call) => call[0] === "git").length
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("an absent chain", () => {
  test("refuses legacy provenance at event write doors", async () => {
    const events = await openEvents({ repo: "retired-event-provenance", ref: CHAIN, backend: createMemBackend() })
    await expect(events.append([{ type: "opened" }], { expect: null, provenance: null } as never)).rejects.toThrow(
      "ADR-0020",
    )
    await expect(events.append([{ type: "opened", provenance: null } as never], { expect: null })).rejects.toThrow(
      "native Git author",
    )
  })

  test("reads as no head and no events on every backend", async () => {
    await withTargets(async (target) => {
      const events = await openEvents({ repo: target.repo, ref: CHAIN, backend: target.backend })
      expect(await events.head(), target.name).toBeNull()
      expect(await events.events(), target.name).toEqual([])
      const unrelated = await workCommit(target, "unrelated-before-chain.txt")
      await expect(
        events.transact(() => [], "missing bounded chain", { from: unrelated }),
        target.name,
      ).rejects.toThrow("refusing a partial read")
    })
  })
})

describe("a staged event chain publishes once through the existing atomic ref path (25041)", () => {
  test("new chains keep their commits without moving a ref until publish, on every backend", async () => {
    await withTargets(async (target) => {
      const kept = await workCommit(target, "staged-work.txt")
      const events = await openEvents({ repo: target.repo, ref: CHAIN, backend: target.backend })
      await expect(events.stage([], { expect: null })).rejects.toThrow(/at least one event/u)
      await expect(events.stage([{ type: "opened", props: [["Event", "forged"]] }], { expect: null })).rejects.toThrow(
        /reserved/u,
      )
      const staged = await events.stage([{ type: "opened", keeps: [kept] }], { expect: null })
      expect(await events.head(), target.name).toBeNull()
      expect((await target.backend.readCommit(target.repo, staged.head)).parents.at(-1), target.name).toBe(kept)
      expect(
        staged.events.map((event) => event.id),
        target.name,
      ).toEqual([staged.head])
      await expect(staged.publish()).resolves.toMatchObject({ head: staged.head, retries: 0 })
      expect(await events.head(), target.name).toBe(staged.head)
      await expect(staged.publish()).rejects.toThrow(/already attempted publication/u)
    })
  })

  test("an existing tip can be staged; a moved tip refuses without retrying", async () => {
    await withTargets(async (target) => {
      const events = await openEvents({ repo: target.repo, ref: CHAIN, backend: target.backend })
      const first = await events.append([{ type: "opened" }], { expect: null })
      const second = await events.stage([{ type: "checked" }], { expect: first.head })
      await expect(second.publish()).resolves.toMatchObject({ head: second.head, retries: 0 })
      const stale = await events.stage([{ type: "failed" }], { expect: second.head })
      const winner = await events.append([{ type: "merged" }], { expect: second.head })
      await expect(stale.publish()).rejects.toBeInstanceOf(Conflict)
      expect(await events.head(), target.name).toBe(winner.head)
      await expect(events.append([{ type: "notified" }], { expect: winner.head })).resolves.toMatchObject({
        retries: 0,
      })
    })
  })

  test("one publish creates staged chains and leased-deletes old refs, or changes none", async () => {
    await withTargets(async (target) => {
      const old = await openEvents({ repo: target.repo, ref: "refs/events/old", backend: target.backend })
      const oldTip = (await old.append([{ type: "record" }], { expect: null })).head as Oid
      const queue = await openEvents({ repo: target.repo, ref: "refs/events/queue", backend: target.backend })
      const change = await openEvents({ repo: target.repo, ref: "refs/events/change", backend: target.backend })
      const stagedQueue = await queue.stage([{ type: "created" }], { expect: null })
      const stagedChange = await change.stage([{ type: "opened", props: [["Queue", stagedQueue.head]] }], {
        expect: null,
      })
      await stagedQueue.publish({
        also: [
          { ref: stagedChange.ref, expect: null, oid: stagedChange.head },
          { ref: "refs/events/old", expect: oldTip, oid: null },
        ],
      })
      expect(await queue.head(), target.name).toBe(stagedQueue.head)
      expect(await change.head(), target.name).toBe(stagedChange.head)
      expect(await old.head(), target.name).toBeNull()

      const staleOld = await openEvents({ repo: target.repo, ref: "refs/events/stale-old", backend: target.backend })
      const staleTip = (await staleOld.append([{ type: "record" }], { expect: null })).head as Oid
      const blockedQueue = await openEvents({
        repo: target.repo,
        ref: "refs/events/blocked-queue",
        backend: target.backend,
      })
      const blockedChange = await openEvents({
        repo: target.repo,
        ref: "refs/events/blocked-change",
        backend: target.backend,
      })
      const stagedBlockedQueue = await blockedQueue.stage([{ type: "created" }], { expect: null })
      const stagedBlockedChange = await blockedChange.stage([{ type: "opened" }], { expect: null })
      const actualOld = (await staleOld.append([{ type: "record" }], { expect: staleTip })).head
      await expect(
        stagedBlockedQueue.publish({
          also: [
            { ref: stagedBlockedChange.ref, expect: null, oid: stagedBlockedChange.head },
            { ref: "refs/events/stale-old", expect: staleTip, oid: null },
          ],
        }),
      ).rejects.toBeInstanceOf(Conflict)
      expect(await blockedQueue.head(), target.name).toBeNull()
      expect(await blockedChange.head(), target.name).toBeNull()
      expect(await staleOld.head(), target.name).toBe(actualOld)
    })
  })
})

describe("acceptance: a transacted event reads back with its trailers and its kept commit as a parent", () => {
  test("on shell, iso and mem", async () => {
    await withTargets(async (target) => {
      const kept = await workCommit(target, "work.txt")
      const events = await openEvents({ repo: target.repo, ref: CHAIN, writer: "queue", backend: target.backend })
      const input: EventInput = {
        type: "opened",
        title: "task/demo@abc opened",
        content: "a body paragraph\n\nand a second one",
        props: [
          ["Commit", kept],
          ["Reason", "first"],
          ["Reason", "duplicates are kept"],
        ],
        keeps: [kept],
      }
      const appended = await events.transact(() => [input], "open the change")
      expect(appended.events, target.name).toHaveLength(1)

      const [event] = await events.events()
      expect(event, target.name).toMatchObject({
        parent: null,
        links: [kept],
        type: "opened",
        title: "task/demo@abc opened",
        content: "a body paragraph\n\nand a second one",
        props: input.props,
        writer: "queue",
      })
      expect(event?.instance, target.name).toMatch(/^[0-9a-f-]{36}$/)
      expect(event?.seq, target.name).toBe(0)

      // The kept commit is a real git parent, not only a trailer.
      const meta = await target.backend.readCommit(target.repo, event?.id as Oid)
      expect(meta.parents, target.name).toHaveLength(2)
      expect(meta.parents[1], target.name).toBe(kept)
      expect(meta.trailers, target.name).toEqual([...(input.props ?? []), ["Event", "opened"]])
    })
  })

  test("the first parent chain never walks into a kept work commit", async () => {
    await withTargets(async (target) => {
      const kept = await workCommit(target, "work.txt")
      const events = await openEvents({ repo: target.repo, ref: CHAIN, backend: target.backend })
      await events.append([{ type: "opened", keeps: [kept] }], { expect: null })
      const head = await events.head()
      await events.append([{ type: "note" }], { expect: head })
      const read = await events.events()
      expect(
        read.map((event) => event.type),
        target.name,
      ).toEqual(["opened", "note"])
      expect(read[1]?.parent, target.name).toBe(read[0]?.id)
    })
  })
})

describe("CAS contract: an all-zero expected means the ref must be absent (ruling D)", () => {
  test("create-if-absent succeeds once; the second creator and an all-zero on an existing ref get false", async () => {
    await withTargets(async (target) => {
      const parent = await target.backend.head(target.repo, "refs/heads/main")
      const input = {
        parent,
        changes: new Map<string, string | undefined>(),
        message: "create",
        writer: "w",
        instance: "3f9d1c02-5b7a-4e18-9c44-0a2b6d8e1f30",
        seq: 0,
        time: 946_684_800,
      }
      const next = await target.backend.writeCommit(target.repo, input)
      const zero = "0".repeat(parent.length)
      const ref = "refs/events/absent-then-created"
      expect(await target.backend.compareAndSwap(target.repo, ref, next, zero), target.name).toBe("swapped")
      expect(await target.backend.compareAndSwap(target.repo, ref, next, zero), target.name).toBe("moved")
      expect(await target.backend.compareAndSwap(target.repo, "refs/heads/main", next, zero), target.name).toBe("moved")
    })
  })
})

describe("reserved trailer keys are refused loudly at append (ruling A)", () => {
  test("a caller key spelled Event or Gitomic-* is refused, and nothing lands", async () => {
    await withTargets(async (target) => {
      const events = await openEvents({ repo: target.repo, ref: CHAIN, backend: target.backend })
      for (const key of ["Event", "Gitomic-Seq", "Gitomic-Writer"]) {
        await expect(
          events.append([{ type: "x", props: [[key, "forged"]] }], { expect: null }),
          `${target.name} ${key}`,
        ).rejects.toThrow(/reserved/)
      }
      expect(await events.head(), target.name).toBeNull()
    })
  })

  test.each([
    ["trailer", "U+2028", "\u2028"],
    ["trailer", "U+2029", "\u2029"],
    ["writer", "U+2028", "\u2028"],
    ["writer", "U+2029", "\u2029"],
    ["title", "U+2028", "\u2028"],
    ["title", "U+2029", "\u2029"],
  ])("refuses %s containing %s without appending", async (field, name, separator) => {
    await withTargets(async (target) => {
      const options = { repo: target.repo, ref: CHAIN, backend: target.backend }
      const events = await openEvents(options)
      const value = `before${separator}after`
      if (field === "writer") {
        await expect(openEvents({ ...options, writer: value }), target.name).rejects.toThrow(name)
      } else {
        const input =
          field === "title" ? { type: "x", title: value } : { type: "x", props: [["Reason", value]] as const }
        await expect(events.append([input], { expect: null }), target.name).rejects.toThrow(name)
      }
      expect(await events.head(), target.name).toBeNull()
    })
  })

  test("per-call trailers reject event and Gitomic-owned keys and malformed values", async () => {
    await withTargets(async (target) => {
      const events = await openEvents({ repo: target.repo, ref: CHAIN, backend: target.backend })
      for (const trailer of [
        ["Event", "forged"],
        ["Gitomic-Instance", "forged"],
        ["Gitomic-Seq", "1"],
        ["Actor Session", "bad-key"],
        ["Actor-Session", " surrounding-space "],
      ] as const) {
        await expect(
          events.append([{ type: "x" }], { expect: null, trailers: [trailer] }),
          `${target.name} ${trailer[0]}`,
        ).rejects.toThrow()
      }
      expect(await events.head(), target.name).toBeNull()
    })
  })
})

describe("per-call event trailers", () => {
  test("append, transact and stage snapshot caller trailers without adding them to event props", async () => {
    await withTargets(async (target) => {
      const events = await openEvents({ repo: target.repo, ref: CHAIN, writer: "queue", backend: target.backend })
      const verify = async (oid: Oid, expected: readonly (readonly [string, string])[]): Promise<void> => {
        const meta = await target.backend.readCommit(target.repo, oid)
        expect(meta.trailers, target.name).toEqual(expected)
      }

      const appendTrailers: [string, string][] = [
        ["Actor-Session", "append-session"],
        ["Actor-Generation", "1"],
      ]
      const appendedPromise = events.append([{ type: "appended", props: [["Reason", "kept"]] }], {
        expect: null,
        trailers: appendTrailers,
      })
      appendTrailers[0]![1] = "mutated-after-call"
      const appended = await appendedPromise
      const firstId = appended.events[0]?.id as Oid
      await verify(firstId, [
        ["Reason", "kept"],
        ["Event", "appended"],
        ["Actor-Session", "append-session"],
        ["Actor-Generation", "1"],
      ])
      expect((await events.events())[0]).toMatchObject({
        type: "appended",
        title: "appended",
        props: [["Reason", "kept"]],
        writer: "queue",
      })

      const transactTrailers: [string, string][] = [["Actor-Session", "transact-session"]]
      const transactedPromise = events.transact(() => [{ type: "transacted" }], "append from a decision", {
        trailers: transactTrailers,
      })
      transactTrailers[0]![1] = "mutated-after-call"
      const transacted = await transactedPromise
      await verify(transacted.events[0]?.id as Oid, [
        ["Event", "transacted"],
        ["Actor-Session", "transact-session"],
      ])

      const stageTrailers: [string, string][] = [["Actor-Session", "stage-session"]]
      const stagedPromise = events.stage([{ type: "staged" }], { expect: transacted.head, trailers: stageTrailers })
      stageTrailers[0]![1] = "mutated-after-call"
      const staged = await stagedPromise
      await verify(staged.events[0]?.id as Oid, [
        ["Event", "staged"],
        ["Actor-Session", "stage-session"],
      ])
      await staged.publish()
      expect((await events.events()).map((event) => event.type)).toEqual(["appended", "transacted", "staged"])
    })
  })

  test("per-event author/trailers override call defaults; absent values inherit and stay out of props", async () => {
    await withTargets(async (target) => {
      const events = await openEvents({ repo: target.repo, ref: CHAIN, backend: target.backend })
      const defaultAuthor = { name: "Batch default", email: "batch@example.test" }
      const ownAuthor = { name: "One event", email: "one@example.test" }
      const callTrailers: [string, string][] = [["Actor-Session", "call-session"]]
      const ownTrailers: [string, string][] = [["Actor-Session", "own-session"]]
      const inputs: EventInput[] = [
        { type: "one", props: [["Reason", "first"]], author: ownAuthor, trailers: ownTrailers },
        { type: "two", props: [["Reason", "second"]] },
      ]
      const pending = events.append(inputs, { expect: null, author: defaultAuthor, trailers: callTrailers })
      ownAuthor.name = "mutated"
      ownTrailers[0]![1] = "mutated"
      callTrailers[0]![1] = "mutated"
      const result = await pending
      const metas = await Promise.all(result.events.map(({ id }) => target.backend.readCommit(target.repo, id)))
      expect(
        metas.map(({ author }) => author.name),
        target.name,
      ).toEqual(["One event", "Batch default"])
      expect(
        metas.map(({ trailers }) => trailers),
        target.name,
      ).toEqual([
        [
          ["Reason", "first"],
          ["Event", "one"],
          ["Actor-Session", "own-session"],
        ],
        [
          ["Reason", "second"],
          ["Event", "two"],
          ["Actor-Session", "call-session"],
        ],
      ])
      expect(
        (await events.events()).map(({ props }) => props),
        target.name,
      ).toEqual([[["Reason", "first"]], [["Reason", "second"]]])
    })
  })
})

describe("the equivalence suite: parents and trailers serialize byte-identically on shell, iso and mem", () => {
  test("the same CommitInput with keeps and trailers yields one oid and one CommitMeta", async () => {
    const all = await targets()
    try {
      const identity = { writer: "same", instance: "3f9d1c02-5b7a-4e18-9c44-0a2b6d8e1f30" }
      const oids: Oid[] = []
      const metas: unknown[] = []
      for (const target of all) {
        const parent = await target.backend.head(target.repo, "refs/heads/main")
        const kept = await target.backend.writeCommit(target.repo, {
          ...identity,
          parent,
          seq: 0,
          time: 946_684_800,
          message: "work",
          changes: new Map([["work.txt", "work\n"]]),
        })
        const event = await target.backend.writeCommit(target.repo, {
          ...identity,
          parent,
          parents: [parent, kept],
          seq: 1,
          time: 946_684_800,
          message: "an event",
          changes: new Map<string, string | undefined>(),
          allowEmpty: true,
          trailers: [
            ["Commit", kept],
            ["Reason", "one"],
            ["Reason", "two"],
          ],
        })
        oids.push(event)
        metas.push(await target.backend.readCommit(target.repo, event))
      }
      // Agreement alone is vacuous (three backends ignoring parents would agree too):
      // the keep and the trailers must actually be in the object.
      expect(metas[0]).toMatchObject({
        parents: [expect.any(String), expect.any(String)],
        trailers: [
          ["Commit", expect.any(String)],
          ["Reason", "one"],
          ["Reason", "two"],
        ],
      })
      expect(new Set(oids)).toHaveLength(1)
      expect(metas[1]).toEqual(metas[0])
      expect(metas[2]).toEqual(metas[0])
    } finally {
      for (const target of all) await target.cleanup()
    }
  })
})

describe("acceptance: a race re-runs decide on the winner's events and writes the loser's input once", () => {
  test("a single-ref event conflict re-reads and retries the chain", async () => {
    const base = createMemBackend()
    if (base.publish === undefined) throw new Error("memory backend cannot publish")
    const repo = "events-single-ref-retry"
    let attempts = 0
    const inputAuthor = { name: "Retry author", email: "retry@example.test" }
    const inputTrailers: [string, string][] = [["Actor-Session", "retry-session"]]
    const input: EventInput = { type: "opened", author: inputAuthor, trailers: inputTrailers }
    const backend: GitomicBackend = {
      ...base,
      publish: async (...args) => {
        attempts++
        if (attempts === 1) {
          inputAuthor.name = "mutated after first shape"
          inputTrailers[0]![1] = "mutated after first shape"
          throw new Conflict(`lease lost, nothing published: ${CHAIN} is at locked, not absent`, { refs: [CHAIN] })
        }
        return base.publish!(...args)
      },
    }
    const chain = await openEvents({ repo, ref: CHAIN, backend })
    const result = await chain.transact(() => [input], "single chain retry")
    expect(attempts).toBe(2)
    expect(result.retries).toBe(1)
    expect((await chain.events()).map((event) => event.type)).toEqual(["opened"])
    const meta = await base.readCommit(repo, result.events[0]!.id)
    expect(meta.author.name).toBe("Retry author")
    expect(meta.trailers).toContainEqual(["Actor-Session", "retry-session"])
  })

  /**
   * @failure 25708 (@cto a8b9146d): a rival on the chain alone leaves every `also` lease untouched, so an atomic
   * event and target publish re-decides and lands; a lost `also` lease, alone or beside the chain, is the caller's
   * typed Conflict naming that ref.
   */
  test.each([
    { lost: [CHAIN], lands: true },
    { lost: ["refs/heads/main"], lands: false },
    { lost: [CHAIN, "refs/heads/main"], lands: false },
  ])("an atomic event and target publish that loses $lost: lands after a retry = $lands", async ({ lost, lands }) => {
    const base = createMemBackend()
    if (base.publish === undefined) throw new Error("memory backend cannot publish")
    const repo = `events-atomic-${lost.length}-${lands ? "lands" : "refused"}`
    const head = await workCommit({ name: "mem", repo, backend: base, cleanup: async () => {} }, "head.txt")
    await base.publish(repo, [{ ref: "refs/heads/main", expect: "0".repeat(head.length), oid: head }])
    let attempts = 0
    const backend: GitomicBackend = {
      ...base,
      publish: async (...args) => {
        attempts++
        if (attempts === 1) {
          throw new Conflict(`lease lost, nothing published: ${lost.join(", ")}`, { refs: lost })
        }
        return base.publish!(...args)
      },
    }
    const chain = await openEvents({ repo, ref: CHAIN, backend })
    const run = chain.transact(() => [{ type: "merged" }], "publish with target", {
      also: [{ ref: "refs/heads/main", expect: head, oid: head }],
    })
    if (lands) {
      const result = await run
      expect(attempts).toBe(2)
      expect(result.retries).toBe(1)
      expect((await chain.events()).map((event) => event.type)).toEqual(["merged"])
    } else {
      await expect(run).rejects.toThrow("refs/heads/main")
      expect(attempts).toBe(1)
      expect(await chain.head()).toBeNull()
    }
  })

  test("two writers on one chain (mem)", async () => {
    const backend = createMemBackend()
    const repo = "events-race"
    const first = await openEvents({ repo, ref: CHAIN, writer: "first", backend })
    const second = await openEvents({ repo, ref: CHAIN, writer: "second", backend })

    const seenBySecond: number[] = []
    let release: () => void = () => {}
    const firstMayLand = new Promise<void>((resolve) => {
      release = resolve
    })
    const secondRun = second.transact(async (events) => {
      seenBySecond.push(events.length)
      // Hold the first attempt open until the other writer has landed.
      if (seenBySecond.length === 1) await firstMayLand
      return [{ type: "from-second" }]
    }, "second writes")
    await new Promise((resolve) => setTimeout(resolve, 10))
    await first.transact(() => [{ type: "from-first" }], "first writes")
    release()
    const outcome = await secondRun

    expect(outcome.retries).toBeGreaterThanOrEqual(1)
    // decide ran again, and the second run saw the winner's event.
    expect(seenBySecond).toEqual([0, 1])
    const types = (await first.events()).map((event) => event.type)
    expect(types).toEqual(["from-first", "from-second"])
    expect(types.filter((type) => type === "from-second")).toHaveLength(1)
  })

  test("append at a stale tip throws Conflict and writes nothing", async () => {
    await withTargets(async (target) => {
      const events = await openEvents({ repo: target.repo, ref: CHAIN, backend: target.backend })
      await events.append([{ type: "one" }], { expect: null })
      await expect(events.append([{ type: "two" }], { expect: null }), target.name).rejects.toBeInstanceOf(Conflict)
      expect(
        (await events.events()).map((event) => event.type),
        target.name,
      ).toEqual(["one"])
    })
  })
})

describe("acceptance: spawn counts on the shell backend", () => {
  test("at most two git processes read a 50-event chain", async () => {
    const fixture = await createBareRepo()
    try {
      const events = await openEvents({ repo: fixture.repo, ref: CHAIN, backend: createShellBackend() })
      const inputs = Array.from({ length: 50 }, (_, index) => ({ type: "tick", title: `tick ${index}` }))
      await events.append(inputs, { expect: null })
      const spy = vi.spyOn(childProcess, "spawn")
      const read = await events.events()
      expect(read).toHaveLength(50)
      expect(gitSpawns(spy)).toBeLessThanOrEqual(2)
    } finally {
      await fixture.cleanup()
    }
  })

  test("one walk reads every chain under a prefix", async () => {
    const fixture = await createBareRepo()
    try {
      const backend = createShellBackend()
      for (const name of ["a", "b", "c"]) {
        const events = await openEvents({ repo: fixture.repo, ref: `refs/events/many/${name}`, backend })
        await events.append([{ type: "opened" }, { type: `note-${name}` }], { expect: null })
      }
      const spy = vi.spyOn(childProcess, "spawn")
      const chains = await chainsUnder("refs/events/many/", { repo: fixture.repo, backend })
      expect([...chains.keys()].sort()).toEqual(["refs/events/many/a", "refs/events/many/b", "refs/events/many/c"])
      expect(chains.get("refs/events/many/b")?.map((event) => event.type)).toEqual(["opened", "note-b"])
      const walks = spy.mock.calls.filter(
        (call) => call[0] === "git" && (call[1] as string[]).some((arg) => arg === "rev-list" || arg === "log"),
      )
      expect(walks).toHaveLength(1)
      expect(gitSpawns(spy)).toBeLessThanOrEqual(2)
      await expect(chainsUnder("refs/events/many/", { repo: fixture.repo, backend, limit: 1025 })).rejects.toThrow(
        /1024/,
      )
    } finally {
      await fixture.cleanup()
    }
  })

  test("at most five git processes per append", async () => {
    const fixture = await createBareRepo()
    try {
      const events = await openEvents({ repo: fixture.repo, ref: CHAIN, backend: createShellBackend() })
      await events.append([{ type: "opened" }], { expect: null })
      const head = await events.head()
      const spy = vi.spyOn(childProcess, "spawn")
      await events.append([{ type: "note", props: [["Reason", "counted"]] }], { expect: head })
      // Acceptance says at most five; @cto's accepted budget is three: read the
      // parent, write the commit, compare-and-swap. Hold the tighter one.
      expect(gitSpawns(spy)).toBeLessThanOrEqual(3)
      spy.mockClear()
      await events.transact(() => [{ type: "decided" }], "transact is append plus the two-process read")
      expect(gitSpawns(spy)).toBeLessThanOrEqual(5)
    } finally {
      await fixture.cleanup()
    }
  })
})

describe("acceptance: listRefs answers locally and through ls-remote --refs", () => {
  /**
   * @failure exact side-ref reads include descendants or omit requested tips; prefix callers change meaning.
   * @level l0
   * @consumer 26718 CTO b7b1bfec: one exact-set backend observation with absent refs omitted.
   */
  test("exact ref arrays select present names without widening string prefixes", async () => {
    await withTargets(async (target) => {
      const prefix = "refs/events/exact/"
      const names = ["two", "one", "branch/child", "one-lookalike"]
      const tips = new Map<string, Oid>()
      for (const name of names) {
        const events = await openEvents({ repo: target.repo, ref: prefix + name, backend: target.backend })
        await events.append([{ type: "opened" }], { expect: null })
        tips.set(prefix + name, (await events.head()) as Oid)
      }
      const selection = [prefix + "two", prefix + "missing", prefix + "branch", prefix + "one"]
      const read = target.backend.listRefs
      if (read === undefined) throw new Error("ref-list fixture lacks listRefs")
      expect([...(await read(target.repo, selection))], target.name).toEqual([
        [prefix + "one", tips.get(prefix + "one")],
        [prefix + "two", tips.get(prefix + "two")],
      ])
      expect(
        [...(await read(target.repo, prefix))].map(([ref]) => ref),
        target.name,
      ).toEqual([prefix + "branch/child", prefix + "one", prefix + "one-lookalike", prefix + "two"])
    })
  })

  /**
   * @failure an empty selection lists all refs, or malformed arrays touch a repository before refusal.
   * @level l0
   * @consumer 26718 CTO b7b1bfec: validate exact arrays and answer empty before native I/O.
   */
  test("empty and invalid exact arrays perform no native I/O", async () => {
    const backend = createShellBackend()
    const spawn = vi.spyOn(childProcess, "spawn")
    try {
      const read = backend.listRefs
      if (read === undefined) throw new Error("shell fixture lacks listRefs")
      for (const names of [
        ["main"],
        ["refs/events/a", "refs/events/a"],
        ["refs/events/a/"],
        ["refs/events/a*"],
        [null],
      ]) {
        await expect(read("/gitomic-no-such-repository", names as unknown as readonly string[])).rejects.toBeInstanceOf(
          TypeError,
        )
      }
      expect(await read("/gitomic-no-such-repository", [])).toEqual(new Map())
      // Remote exact-name selections are outside the local-only capability,
      // including an empty selection: refuse before resolving a repo or remote.
      for (const names of [[], ["refs/events/a"]]) {
        await expect(read("/gitomic-no-such-repository", names, "origin")).rejects.toThrow(/local only/)
      }
      expect(gitSpawns(spawn)).toBe(0)
    } finally {
      spawn.mockRestore()
    }
  })

  test("local for-each-ref and a remote ls-remote agree", async () => {
    const remote = await createBareRepo()
    const local = await createBareRepo()
    try {
      const backend = createShellBackend()
      const events = await openEvents({ repo: remote.repo, ref: "refs/events/x/one", backend })
      await events.append([{ type: "opened" }], { expect: null })
      const tip = (await events.head()) as Oid

      const here = await listRefs("refs/events/x/", { repo: remote.repo, backend })
      expect([...here]).toEqual([["refs/events/x/one", tip]])

      await git(local.repo, "remote", "add", "origin", remote.repo)
      const there = await listRefs("refs/events/x/", { repo: local.repo, remote: "origin", backend })
      expect([...there]).toEqual([["refs/events/x/one", tip]])

      expect(await listRefs("refs/events/none/", { repo: remote.repo, backend })).toEqual(new Map())
    } finally {
      await remote.cleanup()
      await local.cleanup()
    }
  })

  test("mem and iso list refs too", async () => {
    for (const target of (await targets()).filter((candidate) => candidate.name !== "shell")) {
      try {
        const events = await openEvents({ repo: target.repo, ref: "refs/events/y/one", backend: target.backend })
        await events.append([{ type: "opened" }], { expect: null })
        const listed = await listRefs("refs/events/y/", { repo: target.repo, backend: target.backend })
        expect([...listed.keys()], target.name).toEqual(["refs/events/y/one"])
      } finally {
        await target.cleanup()
      }
    }
  })
})

describe("acceptance: apply on an unchanged tree is still a no-op; empty commits are opt-in", () => {
  test("an edit list that changes nothing lands no commit", async () => {
    await withTargets(async (target) => {
      const store = await open({ repo: target.repo, ref: "refs/heads/main", backend: target.backend })
      const before = await store.head()
      const committed = await apply(store, before, [], "nothing to do")
      expect(committed.oid, target.name).toBe(before)
      expect(await store.head(), target.name).toBe(before)
    })
  })

  // The no-op lives in transact (index.ts), not in the backend: writeCommit has always
  // landed an unchanged tree. So the discriminating check is at the API level — an event
  // lands on an unchanged (empty) tree where a store transaction does not.
  test("an event lands on an unchanged tree where a store transaction does not", async () => {
    await withTargets(async (target) => {
      const store = await open({ repo: target.repo, ref: "refs/heads/main", backend: target.backend })
      const before = await store.head()
      expect((await store.transact(async () => {}, "no change")).oid, target.name).toBe(before)

      const events = await openEvents({ repo: target.repo, ref: CHAIN, backend: target.backend })
      await events.append([{ type: "one" }], { expect: null })
      const first = (await events.head()) as Oid
      await events.append([{ type: "two" }], { expect: first })
      const second = (await events.head()) as Oid
      expect(second, target.name).not.toBe(first)
      expect((await target.backend.readTree(target.repo, second)).size, target.name).toBe(0)
    })
  })
})

describe("acceptance: the reference and CHANGELOG document events", () => {
  test("the reference has an events section with the Redis table", async () => {
    const readme = await readFile(fileURLToPath(new URL("../docs/reference.md", import.meta.url)), "utf8")
    expect(readme).toMatch(/^## Events/m)
    for (const row of ["listRefs", "transact", "append", "events", "watch"]) {
      expect(readme).toContain(row)
    }
    for (const redis of ["KEYS", "SCAN", "WATCH", "XADD", "XRANGE", "SUBSCRIBE"]) {
      expect(readme).toContain(redis)
    }
  })

  test("the CHANGELOG names the four backend additions", async () => {
    const changelog = await readFile(fileURLToPath(new URL("../CHANGELOG.md", import.meta.url)), "utf8")
    for (const addition of ["parents", "allowEmpty", "trailers", "listRefs"]) {
      expect(changelog).toContain(addition)
    }
  })
})

describe("readHistory returns exactly what readCommit returns (ruling C: Reader.log rides on it)", () => {
  test("messages with blank lines, trailers, a merge and a root read identically on every backend", async () => {
    await withTargets(async (target) => {
      const kept = await workCommit(target, "work.txt")
      const events = await openEvents({ repo: target.repo, ref: CHAIN, writer: "fidelity", backend: target.backend })
      await events.append(
        [
          {
            type: "opened",
            title: "subject line",
            content: "para one\n\npara two with Key: looks-like-a-trailer\n\n\ntrailing blank lines",
            props: [["Reason", "a value: with a colon"]],
            keeps: [kept],
          },
        ],
        { expect: null },
      )
      const tip = (await events.head()) as Oid
      const history = await target.backend.readHistory?.(target.repo, [tip, kept])
      expect(history, target.name).toBeDefined()
      for (const meta of history ?? []) {
        expect(meta, `${target.name} ${meta.oid}`).toEqual(await target.backend.readCommit(target.repo, meta.oid))
      }
      // The walk reached both roots-of-interest: the genesis and the work chain's root.
      expect((history ?? []).filter((meta) => meta.parents.length === 0).length, target.name).toBeGreaterThanOrEqual(1)
      // A batched revision input must preserve exclusions and limits, and an
      // empty selection must never fall through to a default HEAD walk (25203).
      const excluded = await target.backend.readHistory!(target.repo, [tip, kept], { exclude: [kept] })
      expect(
        excluded.map((meta) => meta.oid),
        target.name,
      ).toContain(tip)
      expect(
        excluded.map((meta) => meta.oid),
        target.name,
      ).not.toContain(kept)
      const limited = await target.backend.readHistory!(target.repo, [tip], { limit: 1 })
      expect(
        limited.map((meta) => meta.oid),
        target.name,
      ).toEqual([tip])
      expect(await target.backend.readHistory!(target.repo, []), target.name).toEqual([])
    })
  })

  test("a human event subject containing a colon stays intact without Gitomic receipt trailers", async () => {
    const fixture = await createBareRepo()
    try {
      const tree = await git(fixture.repo, "show", "-s", "--format=%T", fixture.initial)
      const event = await git(
        fixture.repo,
        "commit-tree",
        tree,
        "-p",
        fixture.initial,
        "-m",
        "human: event title",
        "-m",
        "Event: opened",
      )
      await git(fixture.repo, "update-ref", CHAIN, event)
      const [read] = await (
        await openEvents({ repo: fixture.repo, ref: CHAIN, backend: createShellBackend() })
      ).events()
      expect(read).toMatchObject({
        type: "opened",
        title: "human: event title",
        writer: null,
        instance: null,
        seq: null,
      })
    } finally {
      await fixture.cleanup()
    }
  })
})

describe("reads that must reach a boundary refuse loudly when they do not (CTO verdict number 1)", () => {
  const many = (count: number): EventInput[] => Array.from({ length: count }, (_, index) => ({ type: `e${index}` }))

  test("transact reads after its bound, including an empty tail, and refuses an unreachable bound on every backend", async () => {
    await withTargets(async (target) => {
      const chain = await openEvents({ repo: target.repo, ref: CHAIN, backend: target.backend })
      const first = await chain.append([{ type: "before" }], { expect: null })
      if (first.head === null) throw new Error("first append produced no head")
      const second = await chain.append([{ type: "after" }], { expect: first.head })
      const seen: string[][] = []
      await chain.transact(
        (events) => {
          seen.push(events.map((event) => event.type))
          return [{ type: "bounded" }]
        },
        "read the tail",
        { from: first.head },
      )
      await chain.transact(
        (events) => {
          seen.push(events.map((event) => event.type))
          return [{ type: "at tip" }]
        },
        "read an empty tail",
        { from: (await chain.head()) as Oid },
      )
      expect(seen, target.name).toEqual([["after"], []])
      let decided = false
      const unreachable = await workCommit(target, "unrelated.txt")
      await expect(
        chain.transact(
          () => {
            decided = true
            return []
          },
          "unreachable bound",
          { from: unreachable },
        ),
      ).rejects.toThrow("refusing a partial read")
      expect(decided, target.name).toBe(false)
      expect(second.head, target.name).not.toBe(first.head)
    })
  })

  test("a lost race re-decides after the same bound on every backend", async () => {
    await withTargets(async (target) => {
      const first = await openEvents({ repo: target.repo, ref: CHAIN, backend: target.backend })
      const second = await openEvents({ repo: target.repo, ref: CHAIN, backend: target.backend })
      const base = await first.append([{ type: "before" }], { expect: null })
      if (base.head === null) throw new Error("base append produced no head")
      let entered: () => void = () => {}
      let release: () => void = () => {}
      const inside = new Promise<void>((resolve) => {
        entered = resolve
      })
      const mayLand = new Promise<void>((resolve) => {
        release = resolve
      })
      const seen: string[][] = []
      const pending = second.transact(
        async (events) => {
          seen.push(events.map((event) => event.type))
          if (seen.length === 1) {
            entered()
            await mayLand
          }
          return [{ type: "second" }]
        },
        "bounded race",
        { from: base.head },
      )
      await inside
      await first.append([{ type: "winner" }], { expect: base.head })
      release()
      const result = await pending
      expect(result.retries, target.name).toBeGreaterThanOrEqual(1)
      expect(seen, target.name).toEqual([[], ["winner"]])
    })
  })

  test("transact decides from the complete chain after event 1024", async () => {
    const backend = createMemBackend()
    const full = await openEvents({ repo: "events-bound-full", ref: CHAIN, backend })
    await full.append(many(1_024), { expect: null })
    const seen: number[] = []
    await full.transact((events) => {
      seen.push(events.length)
      return []
    }, "count a full chain")
    expect(seen).toEqual([1_024])

    const over = await openEvents({ repo: "events-bound-over", ref: CHAIN, backend })
    const seeded = await over.append(many(1_025), { expect: null })
    const first = seeded.events[0]?.id
    if (first === undefined) throw new Error("long event chain has no first event")
    await expect(over.events({ limit: 1_025 })).rejects.toThrow("1024")
    const complete: string[][] = []
    const written = await over.transact((events) => {
      complete.push([events[0]?.type ?? "missing", events.at(-1)?.type ?? "missing"])
      expect(events).toHaveLength(1_025)
      return [{ type: "after" }]
    }, "decide on a complete chain")
    expect(complete).toEqual([["e0", "e1024"]])
    expect(written.events.map((event) => event.type)).toEqual(["after"])
    expect((await over.events({ limit: 1, order: "newest-first" }))[0]?.type).toBe("after")

    const afterFirst: string[][] = []
    await over.transact(
      (events) => {
        afterFirst.push([String(events.length), events[0]?.type ?? "missing", events.at(-1)?.type ?? "missing"])
        return []
      },
      "read past the first page to a named bound",
      { from: first },
    )
    expect(afterFirst).toEqual([["1025", "e1", "after"]])

    const tip = await over.head()
    if (tip === null) throw new Error("long event chain has no tip")
    const empty: number[] = []
    await over.transact(
      (events) => {
        empty.push(events.length)
        return []
      },
      "read an empty tail",
      { from: tip },
    )
    expect(empty).toEqual([0])

    let decided = false
    await expect(
      over.transact(
        () => {
          decided = true
          return []
        },
        "refuse an unreachable bound",
        { from: "f".repeat(40) },
      ),
    ).rejects.toThrow("refusing a partial read")
    expect(decided).toBe(false)
  })

  /** @failure A lost lease retries from a truncated page after the chain crosses 1024.
   * @level l1 @consumer Yrd queue and branch event writes
   */
  test("a long transaction re-decides from the complete winner history", async () => {
    const backend = createMemBackend()
    const first = await openEvents({ repo: "events-long-race", ref: CHAIN, backend })
    const second = await openEvents({ repo: "events-long-race", ref: CHAIN, backend })
    const seed = await first.append(many(1_025), { expect: null })
    if (seed.head === null) throw new Error("long event chain has no tip")
    let entered: () => void = () => {}
    let release: () => void = () => {}
    const inside = new Promise<void>((resolve) => {
      entered = resolve
    })
    const mayLand = new Promise<void>((resolve) => {
      release = resolve
    })
    const seen: [number, string | undefined][] = []
    const pending = second.transact(async (events) => {
      seen.push([events.length, events.at(-1)?.type])
      if (seen.length === 1) {
        entered()
        await mayLand
      }
      return [{ type: "after-race" }]
    }, "decide after a long-chain race")
    await Promise.race([
      inside,
      pending.then(
        () => {
          throw new Error("long transaction finished before its decision was observed")
        },
        (error: unknown) => {
          throw error
        },
      ),
    ])
    await first.append([{ type: "winner" }], { expect: seed.head })
    release()
    const result = await pending
    expect(result.retries).toBeGreaterThanOrEqual(1)
    expect(seen).toEqual([
      [1_025, "e1024"],
      [1_026, "winner"],
    ])
    expect((await second.events({ limit: 1, order: "newest-first" }))[0]?.type).toBe("after-race")
  })

  test("watch refuses a tip that moved more than 1024 events past the last one it saw", async () => {
    const backend = createMemBackend()
    const events = await openEvents({ repo: "events-bound-watch", ref: CHAIN, backend })
    const first = await events.append([{ type: "start" }], { expect: null })
    const controller = new AbortController()
    const changes = events.watch({ signal: controller.signal, pollIntervalMs: 1 })[Symbol.asyncIterator]()
    const pending = changes.next()
    await events.append(many(1_025), { expect: first.head })
    await expect(pending).rejects.toThrow(CHAIN)
    controller.abort()
  })
})

// @failure New generated writer recovery must keep commit attribution out of Event.props; legacy props remain intact.
// @level l1
// @consumer Yrd folds and callers of gitomic/events
describe("writer retirement preserves event property boundaries", () => {
  test.each([false, true])("legacy Writer trailer present: %s", async (legacy) => {
    const fixture = await createBareRepo()
    try {
      const message = `yrd-run: merge-fenced\n\nQueue: prior\nEvent: merge-fenced\nActor-Session: caller\nActor-Generation: 7\n${legacy ? "Gitomic-Writer: yrd-run\n" : ""}Gitomic-Instance: generated\nGitomic-Seq: 0\n`
      const oid = await git(
        fixture.repo,
        "commit-tree",
        "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
        "-p",
        fixture.initial,
        "-m",
        message,
      )
      await git(fixture.repo, "update-ref", CHAIN, oid)
      const [event] = await (await openEvents({ repo: fixture.repo, ref: CHAIN })).events()
      expect(event).toMatchObject({
        writer: "yrd-run",
        title: "merge-fenced",
        props: legacy
          ? [
              ["Queue", "prior"],
              ["Actor-Session", "caller"],
              ["Actor-Generation", "7"],
            ]
          : [["Queue", "prior"]],
      })
    } finally {
      await fixture.cleanup()
    }
  })
})

describe("an event's subject defaults to its type (CTO verdict number 2)", () => {
  test("append and transact write '<writer>: <type>' when no title is given", async () => {
    const backend = createMemBackend()
    const repo = "events-default-title"
    const events = await openEvents({ repo, ref: CHAIN, writer: "queue", backend })
    const appended = await events.append([{ type: "queued" }], { expect: null })
    const transacted = await events.transact(() => [{ type: "admitted" }], "admit the change")
    const subject = async (oid: Oid) => (await backend.readCommit(repo, oid)).message.split("\n")[0]
    expect(await subject(appended.events[0]?.id as Oid)).toBe("queue: queued")
    expect(await subject(transacted.events[0]?.id as Oid)).toBe("queue: admitted")
    expect((await events.events()).map((event) => event.title)).toEqual(["queued", "admitted"])
  })
})

describe("the genesis commit is one object on every backend (CTO verdict number 3)", () => {
  test("writeGenesis returns the same oid on shell, iso and mem", async () => {
    const oids: string[] = []
    await withTargets(async (target) => {
      const genesis = await target.backend.writeGenesis?.(target.repo)
      expect(genesis, target.name).toMatch(/^[0-9a-f]{40}$/)
      oids.push(genesis as string)
    })
    expect(new Set(oids).size).toBe(1)
  })

  test("a chain written by one backend reads identically on another", async () => {
    const fixture = await createBareRepo()
    try {
      const shell = createShellBackend()
      const iso = createIsoBackend()
      const byShell = await openEvents({ repo: fixture.repo, ref: CHAIN, writer: "shell", backend: shell })
      const first = await byShell.append([{ type: "opened", props: [["Amount", "1"]] }], { expect: null })
      const byIso = await openEvents({ repo: fixture.repo, ref: CHAIN, writer: "iso", backend: iso })
      await byIso.append([{ type: "paid", content: "by iso" }], { expect: first.head })
      const readByShell = await byShell.events()
      expect(readByShell.map((event) => [event.type, event.writer])).toEqual([
        ["opened", "shell"],
        ["paid", "iso"],
      ])
      expect(readByShell[0]?.parent).toBeNull()
      expect(await byIso.events()).toEqual(readByShell)
    } finally {
      await fixture.cleanup()
    }
  })
})

describe("the reference events example runs as written", () => {
  test("appends, transacts once, and reads back", async () => {
    const readme = await readFile(fileURLToPath(new URL("../docs/reference.md", import.meta.url)), "utf8")
    const block = [...readme.matchAll(/```ts\n([\s\S]*?)\n```/g)]
      .map((match) => match[1] ?? "")
      .find((candidate) => candidate.includes("openEvents"))
    expect(block).toBeDefined()
    const body = (block ?? "").replace(/^import[^\n]+\n\n/, "")
    const fixture = await createBareRepo()
    try {
      const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (
        ...args: string[]
      ) => (...values: unknown[]) => Promise<unknown>
      const pointed = (options: Parameters<typeof openEvents>[0]) => openEvents({ ...options, repo: fixture.repo })
      const quiet = { log: () => {} }
      await new AsyncFunction("openEvents", "console", body)(pointed, quiet)
      // Run it again: the transact must not record a second payment.
      const chain = await openEvents({ repo: fixture.repo, ref: "refs/events/orders/42" })
      await chain.transact(
        (events) => (events.some((event) => event.type === "paid") ? [] : [{ type: "paid" }]),
        "again",
      )
      expect((await chain.events()).map((event) => event.type)).toEqual(["opened", "paid"])
    } finally {
      await fixture.cleanup()
    }
  })
})

// @failure a bounded import-membership read could omit a retained event, return a partial
// suffix as complete, or change the first event's parent while discarding older metadata.
// @level l1
// @consumer km's retained import membership at an attempt-pinned item-event tip (#26488)
describe("inclusive event-clock lower bound (#26488)", () => {
  const start = 1_000_000_000

  test("returns the exact suffix across waves, preserving order and parent edges on every backend", async () => {
    await withTargets(async (target) => {
      const chain = await openEvents({ repo: target.repo, ref: CHAIN, backend: target.backend, clock: () => start })
      const written = await chain.append(
        Array.from({ length: 6 }, (_, index) => ({ type: `e${index}` })),
        {
          expect: null,
        },
      )
      const tip = written.head
      if (tip === null) throw new Error("fixture event chain has no tip")
      const ids = written.events.map((event) => event.id)
      const suffix = { at: tip, since: start + 3, limit: 2, complete: true }
      const events = await chain.events(suffix)
      expect(
        events.map((event) => event.id),
        target.name,
      ).toEqual(ids.slice(3))
      expect(events[0]?.parent, target.name).toBe(ids[2])
      expect(
        (await chain.events({ ...suffix, order: "newest-first" })).map((event) => event.id),
        target.name,
      ).toEqual(ids.slice(3).reverse())
      // Two retained events fill the wave exactly; its lookahead proves the cut.
      expect(
        (await chain.events({ ...suffix, since: start + 4 })).map((event) => event.id),
        target.name,
      ).toEqual(ids.slice(4))
      expect(
        (await chain.events({ at: tip, since: start + 3, limit: 2 })).map((event) => event.id),
        target.name,
      ).toEqual(ids.slice(4))
      for (const complete of [false, true]) {
        expect(await chain.events({ at: tip, since: start + 6, complete }), target.name).toEqual([])
        // Genesis is older than the realistic bound, but still identifies the first event's parent.
        for (const since of [0, start]) {
          const all = await chain.events({ at: tip, since, limit: 8, complete })
          expect(
            all.map((event) => event.id),
            target.name,
          ).toEqual(ids)
          expect(all[0]?.parent, target.name).toBeNull()
        }
      }
    })
  })

  test("completes at whichever from or time endpoint comes first without hiding an unreachable endpoint", async () => {
    await withTargets(async (target) => {
      const chain = await openEvents({ repo: target.repo, ref: CHAIN, backend: target.backend, clock: () => start })
      const written = await chain.append(
        Array.from({ length: 6 }, (_, index) => ({ type: `e${index}` })),
        {
          expect: null,
        },
      )
      const tip = written.head
      if (tip === null) throw new Error("fixture event chain has no tip")
      const ids = written.events.map((event) => event.id)
      for (const [index, expected] of [
        [1, ids.slice(3)],
        [2, ids.slice(3)],
        [4, ids.slice(5)],
        [5, []],
      ] as const) {
        const from = ids[index]
        if (from === undefined) throw new Error("fixture event boundary is absent")
        expect(
          (await chain.events({ at: tip, from, since: start + 3, limit: 2, complete: true })).map((event) => event.id),
          target.name,
        ).toEqual(expected)
      }
      const unrelated = await workCommit(target, "unrelated-time-bound.txt")
      expect(
        (await chain.events({ from: unrelated, since: start + 3, limit: 2, complete: true })).map((event) => event.id),
        target.name,
      ).toEqual(ids.slice(3))
      await expect(chain.events({ from: unrelated, since: 0, limit: 2, complete: true }), target.name).rejects.toThrow(
        "refusing a partial read",
      )
    })
  })

  test("refuses a non-integer time before reading even an absent chain on every backend", async () => {
    await withTargets(async (target) => {
      const chain = await openEvents({ repo: target.repo, ref: CHAIN, backend: target.backend })
      for (const since of [0.5, NaN, Infinity, -Infinity]) {
        await expect(chain.events({ since }), target.name).rejects.toThrow(/since.*integer.*unix seconds/iu)
      }
      expect(await chain.events({ since: 0, complete: true }), target.name).toEqual([])
      const written = await chain.append([{ type: "opened" }], { expect: null })
      const tip = written.head
      if (tip === null) throw new Error("fixture event chain has no tip")
      for (const since of [0.5, NaN, Infinity, -Infinity]) {
        await expect(chain.events({ at: tip, since, complete: true }), target.name).rejects.toThrow(
          /since.*integer.*unix seconds/iu,
        )
      }
    })
  })
})

describe("complete traversal past the read budget (#27354)", () => {
  const many = (count: number, prefix: string): EventInput[] =>
    Array.from({ length: count }, (_, index) => ({ type: `${prefix}${index}` }))

  test("chainsUnder refuses a chain that filled the limit, and completes it only when asked", async () => {
    const backend = createMemBackend()
    const repo = "events-complete-prefix"
    const short = await openEvents({ repo, ref: "refs/events/complete/short", backend })
    await short.append(many(3, "s"), { expect: null })
    const long = await openEvents({ repo, ref: "refs/events/complete/long", backend })
    await long.append(many(1_030, "l"), { expect: null })

    // A cap-filled chain comes back truncated with its oldest event still parented, so the
    // default must refuse it by name rather than return a chain that looks complete.
    await expect(chainsUnder("refs/events/complete/", { repo, backend })).rejects.toThrow(
      /refs\/events\/complete\/long.*reached its root/,
    )

    const chains = await chainsUnder("refs/events/complete/", { repo, backend, complete: true })
    expect(chains.get("refs/events/complete/short")?.map((event) => event.type)).toEqual(["s0", "s1", "s2"])
    const whole = chains.get("refs/events/complete/long") ?? []
    expect(whole).toHaveLength(1_030)
    expect(whole[0]?.parent).toBeNull()
    expect(whole.at(-1)?.type).toBe("l1029")
  })

  test("events at a fixed tip completes the chain only when asked", async () => {
    const backend = createMemBackend()
    const repo = "events-complete-tip"
    const chain = await openEvents({ repo, ref: CHAIN, backend })
    await chain.append(many(1_030, "e"), { expect: null })
    const tip = await chain.head()
    if (tip === null) throw new Error("long event chain has no tip")

    expect(await chain.events({ at: tip })).toHaveLength(50)

    const whole = await chain.events({ at: tip, complete: true })
    expect(whole).toHaveLength(1_030)
    expect(whole[0]?.parent).toBeNull()
    expect(whole.at(-1)?.id).toBe(tip)

    const newestFirst = await chain.events({ at: tip, complete: true, order: "newest-first" })
    expect(newestFirst[0]?.id).toBe(tip)
    expect(newestFirst.at(-1)?.parent).toBeNull()
  })

  test("a chain whose named parent is absent refuses instead of returning short", async () => {
    const fixture = await createBareRepo()
    try {
      const backend = createShellBackend()
      const tree = await gitWithInput(fixture.repo, "", "mktree")
      const body =
        `tree ${tree}\nparent ${"f".repeat(40)}\nauthor t <t@t> 1000000000 +0000\n` +
        `committer t <t@t> 1000000000 +0000\n\nEvent: opened\n`
      const tip = await gitWithInput(fixture.repo, body, "hash-object", "-t", "commit", "-w", "--stdin")
      await git(fixture.repo, "update-ref", "refs/events/missing/chain", tip)
      await expect(
        chainsUnder("refs/events/missing/", { repo: fixture.repo, backend, complete: true }),
      ).rejects.toThrow(/ffffffff|not reach|cannot read|unknown commit/iu)
      await expect(chainsUnder("refs/events/missing/", { repo: fixture.repo, backend })).rejects.toThrow()
    } finally {
      await fixture.cleanup()
    }
  })
})

describe("chainsUnder over an explicit ref list (#28716)", () => {
  const seed = async (repo: string, backend: GitomicBackend, prefix: string, names: readonly string[]) => {
    for (const name of names) {
      const events = await openEvents({ repo, ref: `${prefix}${name}`, backend })
      await events.append([{ type: "opened" }, { type: `note-${name}` }], { expect: null })
    }
  }

  test("walks exactly the named refs, each chain equal to the whole-prefix walk's", async () => {
    const backend = createMemBackend()
    const repo = "events-explicit-refs"
    await seed(repo, backend, "refs/events/listed/", ["a", "b", "c", "d"])
    const whole = await chainsUnder("refs/events/listed/", { repo, backend })
    const some = await chainsUnder("refs/events/listed/", {
      repo,
      backend,
      refs: ["refs/events/listed/a", "refs/events/listed/c"],
    })
    expect([...some.keys()].sort()).toEqual(["refs/events/listed/a", "refs/events/listed/c"])
    expect(some.get("refs/events/listed/c")).toEqual(whole.get("refs/events/listed/c"))
    expect(some.get("refs/events/listed/a")).toEqual(whole.get("refs/events/listed/a"))
  })

  test("a named ref outside the prefix, or named refs with a remote, refuse before any read", async () => {
    const backend = createMemBackend()
    const repo = "events-explicit-refs-refused"
    await seed(repo, backend, "refs/events/listed/", ["a"])
    await expect(chainsUnder("refs/events/listed/", { repo, backend, refs: ["refs/events/other/a"] })).rejects.toThrow(
      /refs\/events\/other\/a.*not under refs\/events\/listed\//,
    )
    await expect(
      chainsUnder("refs/events/listed/", { repo, backend, refs: ["refs/events/listed/a"], remote: "origin" }),
    ).rejects.toThrow(/locally/)
    // The same boundary the whole-prefix arm lists by: `refs/events/listedx` is not under `refs/events/listed`.
    await expect(chainsUnder("refs/events/listed", { repo, backend, refs: ["refs/events/listedx"] })).rejects.toThrow(
      /refs\/events\/listedx.*not under refs\/events\/listed/,
    )
  })

  test("on the shell backend, named refs are one exact listing and one walk", async () => {
    const fixture = await createBareRepo()
    try {
      const backend = createShellBackend()
      await seed(fixture.repo, backend, "refs/events/listed/", ["a", "b", "c"])
      const spy = vi.spyOn(childProcess, "spawn")
      const chains = await chainsUnder("refs/events/listed/", {
        repo: fixture.repo,
        backend,
        refs: ["refs/events/listed/b", "refs/events/listed/c"],
      })
      expect([...chains.keys()].sort()).toEqual(["refs/events/listed/b", "refs/events/listed/c"])
      const walks = spy.mock.calls.filter(
        (call) => call[0] === "git" && (call[1] as string[]).some((arg) => arg === "rev-list" || arg === "log"),
      )
      expect(walks).toHaveLength(1)
      expect(gitSpawns(spy)).toBeLessThanOrEqual(2)
    } finally {
      await fixture.cleanup()
    }
  })
})

describe("exact events by id (#43200)", () => {
  test("eventsExact reads N named events in one git process on the shell backend", async () => {
    const fixture = await createBareRepo()
    try {
      const events = await openEvents({ repo: fixture.repo, ref: CHAIN, backend: createShellBackend() })
      const inputs = Array.from({ length: 30 }, (_, index) => ({ type: "tick", title: `tick ${index}` }))
      await events.append(inputs, { expect: null })
      const all = await events.events()
      const ids = [all[29]!.id, all[0]!.id, all[14]!.id, all[0]!.id]
      const spy = vi.spyOn(childProcess, "spawn")
      const exact = await events.eventsExact(ids)
      expect(gitSpawns(spy)).toBe(1)
      expect(exact.map((event) => event.id)).toEqual(ids)
    } finally {
      await fixture.cleanup()
    }
  })

  test("each exact event equals the one-event read at that id, on every backend, the first event's parent null", async () => {
    await withTargets(async (target) => {
      const events = await openEvents({ repo: target.repo, ref: CHAIN, backend: target.backend })
      await events.append(
        Array.from({ length: 5 }, (_, index) => ({ type: "tick", title: `tick ${index}` })),
        { expect: null },
      )
      const all = await events.events()
      const ids = all.map((event) => event.id).reverse()
      const single = await Promise.all(ids.map(async (id) => (await events.events({ at: id, limit: 1 }))[0]))
      expect(await events.eventsExact(ids), target.name).toEqual(single)
      expect((await events.eventsExact([all[0]!.id]))[0]?.parent, target.name).toBeNull()
    })
  })

  test("an id naming a root commit is refused as not an event, in one git process (@cto 306be854)", async () => {
    const fixture = await createBareRepo()
    try {
      const events = await openEvents({ repo: fixture.repo, ref: CHAIN, backend: createShellBackend() })
      await events.append([{ type: "first" }, { type: "second" }], { expect: null })
      const all = await events.events()
      // Every chain starts at gitomic's genesis, a root commit with no parent: asking `<oid>^` of it is fatal in git.
      const genesis = (await git(fixture.repo, "rev-list", "--max-parents=0", CHAIN)).trim()
      const spy = vi.spyOn(childProcess, "spawn")
      await expect(events.eventsExact([all[1]!.id, genesis as Oid])).rejects.toThrow(`${genesis} is not an event`)
      expect(gitSpawns(spy)).toBe(1)
      expect((await events.eventsExact([all[0]!.id]))[0]?.parent).toBeNull()
    } finally {
      await fixture.cleanup()
    }
  })

  test("a missing id is refused by name, never skipped", async () => {
    await withTargets(async (target) => {
      const events = await openEvents({ repo: target.repo, ref: CHAIN, backend: target.backend })
      await events.append([{ type: "one" }], { expect: null })
      const [one] = await events.events()
      const missing = one!.id.replace(/^./u, (first) => (first === "0" ? "1" : "0"))
      await expect(events.eventsExact([one!.id, missing]), target.name).rejects.toThrow(missing)
    })
  })
})
