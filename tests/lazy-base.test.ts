// @failure A transaction decodes every blob of the base tree before its update runs, so a write costs the whole vault (0.9 s and 175 MB on a 19,670-blob STATE root) instead of the handful of paths it names; the base is whole-tree strict on SHAPE but must be lazy on VALUES (25346).
// @level l1
// @consumer every gitomic writer on a large tree — km's STATE rail, the agent-rig's bead-id and receipt stores, the yrd queue
/**
 * @reach fs-walk <fixture-only: createBareRepo's mkdtempSync repo; the shell backend lists only that fixture>
 */

import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, test } from "vitest"

import { apply, open, openReader } from "../src/index.js"
import type { GitomicBackend, Oid } from "../src/index.js"
import { createIsoBackend } from "../src/iso.js"
import { createMemBackend } from "../src/mem.js"
import { createShellBackend } from "../src/shell.js"
import { createBareRepo, git, gitWithInput } from "./helpers/git.js"

/** A byte sequence no UTF-8 decoder accepts, standing in for a real image. */
const BINARY = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x80)

type Recorded = {
  backend: GitomicBackend
  /** Every `readBlobs` call: the oids it asked for, in order. */
  blobCalls: Oid[][]
  /** Every `readTree` call: the commit it listed. */
  treeCalls: Oid[]
  /** Every `readTreeExact` call: the path it looked up, in order (27226 part 2). */
  exactCalls: string[]
  reset(): void
}

/** Record the three lazy-base primitives without changing what they answer. */
function recordReads(source: GitomicBackend): Recorded {
  const blobCalls: Oid[][] = []
  const treeCalls: Oid[] = []
  const exactCalls: string[] = []
  return {
    blobCalls,
    treeCalls,
    exactCalls,
    reset: () => {
      blobCalls.length = 0
      treeCalls.length = 0
      exactCalls.length = 0
    },
    backend: {
      ...source,
      readTree: (repo, commit, prefix) => {
        treeCalls.push(commit)
        return source.readTree(repo, commit, prefix)
      },
      readTreeExact: (repo, commit, path) => {
        exactCalls.push(path)
        return source.readTreeExact(repo, commit, path)
      },
      readBlobs: (repo, oids) => {
        blobCalls.push([...oids])
        return source.readBlobs(repo, oids)
      },
    },
  }
}

const fetched = (calls: readonly Oid[][]): number => calls.reduce((count, call) => count + call.length, 0)
const distinct = (calls: readonly Oid[][]): number => new Set(calls.flat()).size

const notePath = (index: number): string => `notes/${String(index).padStart(5, "0")}.md`

async function seedNotes(store: Awaited<ReturnType<typeof open>>, count: number): Promise<Oid> {
  const seeded = await store.transact(async (map) => {
    for (let index = 0; index < count; index += 1) map.set(notePath(index), `note ${index}\n`)
  }, `seed ${count} notes`)
  return seeded.oid
}

describe("transact reads only the base values it names (mem, 20,000 entries)", () => {
  test("a transact reading and writing 3 paths with a candidate reading 2 more fetches exactly 5 blobs", async () => {
    const recorded = recordReads(createMemBackend())
    const store = await open({ repo: "lazy", ref: "main", writer: "worker", backend: recorded.backend })
    const parent = await seedNotes(store, 20_000)
    recorded.reset()

    const committed = await store.transact(
      async (map) => {
        for (const index of [1, 2, 3]) {
          const path = notePath(index)
          map.set(path, `${await map.get(path)}edited\n`)
        }
      },
      "edit three notes",
      {
        candidate: async ({ readBase }) => {
          await readBase(notePath(10))
          await readBase(notePath(11))
          return undefined
        },
      },
    )

    expect(committed.retries).toBe(0)
    expect(recorded.treeCalls).toEqual([parent])
    expect(distinct(recorded.blobCalls)).toBe(5)
    expect(fetched(recorded.blobCalls)).toBe(5)
    // Each `await map.get` inside the update is one dependent read wave; the candidate's two reads are two more.
    expect(recorded.blobCalls.length).toBeLessThanOrEqual(5)
    expect(await store.at(committed.oid).get(notePath(2))).toBe("note 2\nedited\n")
  })

  test("apply prefetches every edit path in ONE readBlobs call", async () => {
    const recorded = recordReads(createMemBackend())
    const store = await open({ repo: "lazy-apply", ref: "main", writer: "worker", backend: recorded.backend })
    const parent = await seedNotes(store, 20_000)
    const snapshot = store.at(parent)
    const expects = await Promise.all([4, 5, 6].map((index) => snapshot.oid(notePath(index))))
    recorded.reset()

    const committed = await apply(
      store,
      parent,
      [
        { kind: "put", path: notePath(4), content: "four\n", expect: expects[0] as Oid },
        { kind: "rm", path: notePath(5), expect: expects[1] as Oid },
        { kind: "mv", from: notePath(6), to: "notes/moved.md", expect: expects[2] as Oid },
      ],
      "apply three edits",
    )

    expect(committed.retries).toBe(0)
    expect(recorded.blobCalls.length).toBe(1)
    expect(new Set(recorded.blobCalls[0])).toEqual(new Set(expects))
    expect(await store.at(committed.oid).get("notes/moved.md")).toBe("note 6\n")
    expect(await store.at(committed.oid).has(notePath(5))).toBe(false)
  })

  test("one CAS loss rebuilds the base on the new parent, reads 10 blobs in total and carries no memoised value", async () => {
    const mem = createMemBackend()
    const recorded = recordReads(mem)
    let armed = false
    let lostOnce = false
    const contended: GitomicBackend = {
      ...recorded.backend,
      compareAndSwap: async (repo, ref, next, expected) => {
        if (armed && !lostOnce) {
          lostOnce = true
          // Another writer lands on the same ref between this attempt's read and its publish.
          const other = await open({ repo, ref, writer: "other", backend: mem })
          await other.transact(async (map) => map.set(notePath(1), "moved by the other writer\n"), "move under it")
          return "moved"
        }
        return recorded.backend.compareAndSwap(repo, ref, next, expected)
      },
    }
    const store = await open({ repo: "lazy-replay", ref: "main", writer: "worker", backend: contended })
    const parent = await seedNotes(store, 20_000)
    recorded.reset()
    armed = true
    const seen: Array<string | undefined> = []

    const committed = await store.transact(
      async (map) => {
        seen.push(await map.get(notePath(1)))
        for (const index of [2, 3]) {
          const path = notePath(index)
          map.set(path, `${await map.get(path)}edited\n`)
        }
      },
      "edit under contention",
      {
        candidate: async ({ readBase }) => {
          await readBase(notePath(10))
          await readBase(notePath(11))
          return undefined
        },
      },
    )

    expect(committed.retries).toBe(1)
    expect(recorded.treeCalls.length).toBe(2)
    expect(recorded.treeCalls[0]).toBe(parent)
    expect(recorded.treeCalls[1]).not.toBe(parent)
    // The second attempt was built on the other writer's commit, which is the landed commit's parent.
    expect(recorded.treeCalls[1]).toBe((await mem.readCommit("lazy-replay", committed.oid)).parent)
    expect(fetched(recorded.blobCalls)).toBe(10)
    // The second attempt saw the other writer's value: nothing memoised crossed from the lost attempt.
    expect(seen).toEqual(["note 1\n", "moved by the other writer\n"])
  })

  test("a backend that loses a blob makes the read fail naming the PATH that asked", async () => {
    const mem = createMemBackend()
    const store = await open({
      repo: "lazy-missing",
      ref: "main",
      writer: "worker",
      backend: { ...mem, readBlobs: async () => new Map() },
    })
    await expect(
      store.transact(async (map) => {
        map.set("a.md", "one\n")
      }, "seed"),
    ).resolves.toBeDefined()
    await expect(
      store.transact(async (map) => {
        await map.get("a.md")
      }, "read a lost blob"),
    ).rejects.toThrow(/"a\.md"/)
  })
})

describe("the shell backend on a 2,000-file tree", () => {
  let traceDir: string | undefined
  afterEach(async () => {
    delete process.env.GIT_TRACE
    if (traceDir !== undefined) await rm(traceDir, { recursive: true, force: true })
    traceDir = undefined
  })

  test("an apply lists the tree once and cat-files only the touched blobs; keys and has still see every path", async () => {
    const fixture = await createBareRepo()
    try {
      // Traced from the store's first Git process: the kept reader (42107) starts once and serves every read.
      traceDir = await mkdtemp(join(tmpdir(), "gitomic-trace-"))
      const trace = join(traceDir, "git-trace.log")
      const recorded = recordReads(createShellBackend({ baseEnv: { ...process.env, GIT_TRACE: trace } }))
      const store = await open({ repo: fixture.repo, ref: "main", writer: "worker", backend: recorded.backend })
      const parent = await seedNotes(store, 2_000)
      const snapshot = store.at(parent)
      const expects = await Promise.all([7, 8].map((index) => snapshot.oid(notePath(index))))
      recorded.reset()

      let keysSeen = 0
      let hasSeen = false
      const committed = await apply(
        store,
        parent,
        [
          { kind: "put", path: notePath(7), content: "seven\n", expect: expects[0] as Oid },
          { kind: "rm", path: notePath(8), expect: expects[1] as Oid },
        ],
        "touch two of two thousand",
        {
          candidate: async ({ map }) => {
            keysSeen = (await map.keys("notes/")).length
            hasSeen = await map.has(notePath(1_999))
            return undefined
          },
        },
      )

      expect(committed.retries).toBe(0)
      expect(recorded.treeCalls).toEqual([parent])
      expect(recorded.blobCalls.length).toBe(1)
      expect(new Set(recorded.blobCalls[0])).toEqual(new Set(expects))
      // 2,000 paths minus the removed one; the overlay answers from the listing, not from decoded values.
      expect(keysSeen).toBe(1_999)
      expect(hasSeen).toBe(true)
      const traced = await readFile(trace, "utf8")
      // One reader for the whole store: the seed, the listing and the touched blobs all went through it.
      const readers = traced.split("\n").filter((line) => /cat-file --batch($| )/u.test(line)).length
      expect(readers).toBe(1)
    } finally {
      await fixture.cleanup()
    }
  })

  test("a Snapshot lists by prefix and reads a blob only for get: oid, has and keys never fetch one", async () => {
    const fixture = await createBareRepo()
    try {
      const recorded = recordReads(createShellBackend())
      const store = await open({ repo: fixture.repo, ref: "main", writer: "worker", backend: recorded.backend })
      const parent = await seedNotes(store, 2_000)
      recorded.reset()
      const snapshot = store.at(parent)
      expect((await snapshot.keys("notes/")).length).toBe(2_000)
      expect(await snapshot.has(notePath(1_500))).toBe(true)
      const oid = await snapshot.oid(notePath(42))
      expect(oid).toMatch(/^[0-9a-f]{40}$/)
      expect(recorded.blobCalls).toEqual([])
      expect(await snapshot.get(notePath(42))).toBe("note 42\n")
      expect(recorded.blobCalls).toEqual([[oid]])
      // The whole-prefix listing served every later read: one readTree for "notes/", none for the paths under it.
      expect(recorded.treeCalls).toEqual([parent])
    } finally {
      await fixture.cleanup()
    }
  })

  test("a tree entry whose blob the repository does not hold fails the read naming the PATH, through transact and at() (review2 09d0f178)", async () => {
    const fixture = await createBareRepo()
    try {
      const present = await gitWithInput(fixture.repo, "here\n", "hash-object", "-w", "--stdin")
      const lost = "0123456789abcdef0123456789abcdef01234567"
      const tree = await gitWithInput(
        fixture.repo,
        `100644 blob ${present}\there.md\0` + `100644 blob ${lost}\tlost.md\0`,
        "mktree",
        "-z",
        "--missing",
      )
      const tip = await git(fixture.repo, "commit-tree", tree, "-p", fixture.initial, "-m", "a lost blob")
      await git(fixture.repo, "update-ref", "refs/heads/main", tip, fixture.initial)
      const store = await open({ repo: fixture.repo, ref: "main", writer: "worker", backend: createShellBackend() })
      const pathAndOid = /"lost\.md" \(0123456789abcdef0123456789abcdef01234567\)/u
      await expect(
        store.transact(async (map) => {
          await map.get("lost.md")
        }, "read a lost blob"),
      ).rejects.toThrow(pathAndOid)
      await expect(store.at(tip).get("lost.md")).rejects.toThrow(pathAndOid)
      // The backend's own refusal rides along as the cause, and the present blob still reads.
      await expect(store.at(tip).get("lost.md")).rejects.toMatchObject({
        cause: expect.objectContaining({ message: expect.stringContaining("missing") }),
      })
      expect(await store.at(tip).get("here.md")).toBe("here\n")
      // Co-batched (review2 7404381500): an apply prefetches both edit paths in ONE read; the present blob resolves
      // and only the lost one is named, and the same snapshot still reads the present blob after sharing a batch.
      const hereOid = await store.at(tip).oid("here.md")
      await expect(
        apply(
          store,
          tip,
          [
            { kind: "put", path: "here.md", content: "changed\n", expect: hereOid as Oid },
            { kind: "put", path: "lost.md", content: "changed\n", expect: lost },
          ],
          "two edits, one lost",
        ),
      ).rejects.toThrow(pathAndOid)
      await expect(
        apply(
          store,
          tip,
          [
            { kind: "put", path: "here.md", content: "changed\n", expect: hereOid as Oid },
            { kind: "put", path: "lost.md", content: "changed\n", expect: lost },
          ],
          "two edits, one lost",
        ),
      ).rejects.not.toThrow(/"here\.md"/u)
      // One whole-tree listing first, so the two reads below share one base and one batch (review2 93216db332).
      const shared = store.at(tip)
      expect(await shared.keys()).toEqual(["here.md", "lost.md"])
      const [hereValue, lostValue] = await Promise.allSettled([shared.get("here.md"), shared.get("lost.md")])
      expect(hereValue).toEqual({ status: "fulfilled", value: "here\n" })
      expect(lostValue.status).toBe("rejected")
      await expect(shared.get("lost.md")).rejects.toThrow(pathAndOid)
      expect(await shared.get("here.md")).toBe("here\n")
    } finally {
      await fixture.cleanup()
    }
  })

  test("a read that failed is not memoised: after a transient backend failure the same Snapshot's next read resolves (review2 93216db332)", async () => {
    const fixture = await createBareRepo()
    try {
      const shell = createShellBackend()
      let failures = 0
      const flaky: GitomicBackend = {
        ...shell,
        readBlobs: async (repo, oids) => {
          if (failures === 0) {
            failures += 1
            throw new Error("transient: the object store was busy")
          }
          return shell.readBlobs(repo, oids)
        },
      }
      const store = await open({ repo: fixture.repo, ref: "main", writer: "worker", backend: flaky })
      const committed = await store.transact(async (map) => map.set("note.md", "first\n"), "seed")
      const snapshot = store.at(committed.oid)
      await expect(snapshot.get("note.md")).rejects.toThrow(/"note\.md".*transient: the object store was busy/u)
      // The same Snapshot, the same path: the rejection was not kept, so the backend is asked again and answers.
      expect(await snapshot.get("note.md")).toBe("first\n")
      expect(failures).toBe(1)
    } finally {
      await fixture.cleanup()
    }
  })

  test("two paths holding the same lost oid each fail naming their own path (review2 P3)", async () => {
    const fixture = await createBareRepo()
    try {
      const lost = "0123456789abcdef0123456789abcdef01234567"
      const tree = await gitWithInput(
        fixture.repo,
        `100644 blob ${lost}\ta.md\0` + `100644 blob ${lost}\tb.md\0`,
        "mktree",
        "-z",
        "--missing",
      )
      const tip = await git(fixture.repo, "commit-tree", tree, "-p", fixture.initial, "-m", "two paths, one lost blob")
      await git(fixture.repo, "update-ref", "refs/heads/main", tip, fixture.initial)
      const store = await open({ repo: fixture.repo, ref: "main", writer: "worker", backend: createShellBackend() })
      const snapshot = store.at(tip)
      expect(await snapshot.keys()).toEqual(["a.md", "b.md"])
      const [a, b] = await Promise.allSettled([snapshot.get("a.md"), snapshot.get("b.md")])
      expect(a.status === "rejected" && String(a.reason.message)).toMatch(/^cannot read Git blob at "a\.md"/u)
      expect(b.status === "rejected" && String(b.reason.message)).toMatch(/^cannot read Git blob at "b\.md"/u)
      expect(b.status === "rejected" && String(b.reason.message)).not.toContain('"a.md"')
    } finally {
      await fixture.cleanup()
    }
  })

  test("readBlobs deduplicates its oids and refuses a missing one loudly", async () => {
    const fixture = await createBareRepo()
    try {
      const backend = createShellBackend()
      const one = await gitWithInput(fixture.repo, "one\n", "hash-object", "-w", "--stdin")
      const two = await gitWithInput(fixture.repo, "two\n", "hash-object", "-w", "--stdin")
      const read = await backend.readBlobs(fixture.repo, [one, two, one])
      expect([...read.keys()].sort()).toEqual([one, two].sort())
      expect(read.get(one)).toBe("one\n")
      const missing = "0123456789abcdef0123456789abcdef01234567"
      await expect(backend.readBlobs(fixture.repo, [one, missing])).rejects.toThrow(missing)
    } finally {
      await fixture.cleanup()
    }
  })
})

describe("the listing keeps the tree strict on shape and the read strict on value", () => {
  async function createMixedRepo(): Promise<{
    repo: string
    tip: string
    binaryOid: string
    cleanup(): Promise<void>
  }> {
    const fixture = await createBareRepo()
    const binaryOid = await gitWithInput(fixture.repo, BINARY, "hash-object", "-w", "--stdin")
    const noteOid = await gitWithInput(fixture.repo, "# note\n", "hash-object", "-w", "--stdin")
    const assets = await gitWithInput(fixture.repo, `100644 blob ${binaryOid}\tscreenshot.png\0`, "mktree", "-z")
    const notes = await gitWithInput(fixture.repo, `100644 blob ${noteOid}\tfirst.md\0`, "mktree", "-z")
    const tree = await gitWithInput(
      fixture.repo,
      `040000 tree ${assets}\tassets\0` + `040000 tree ${notes}\tnotes\0`,
      "mktree",
      "-z",
    )
    const tip = await git(fixture.repo, "commit-tree", tree, "-p", fixture.initial, "-m", "text beside an image")
    await git(fixture.repo, "update-ref", "refs/heads/main", tip, fixture.initial)
    return { repo: fixture.repo, tip, binaryOid, cleanup: fixture.cleanup }
  }

  const backends = [
    { name: "shell", backend: () => createShellBackend() },
    { name: "iso", backend: () => createIsoBackend() },
  ] as const

  for (const { name, backend } of backends) {
    test(`${name}: a touched binary blob is refused through apply, transact and at(); an untouched one lands byte-identical`, async () => {
      const mixed = await createMixedRepo()
      try {
        const store = await open({ repo: mixed.repo, ref: "main", writer: "worker", backend: backend() })
        await expect(store.at(mixed.tip).get("assets/screenshot.png")).rejects.toThrow(/screenshot\.png/)
        await expect(
          store.transact(async (map) => {
            await map.get("assets/screenshot.png")
          }, "read the image"),
        ).rejects.toThrow(/screenshot\.png/)
        await expect(
          apply(store, mixed.tip, [{ kind: "append", path: "assets/screenshot.png", content: "x" }], "append to it"),
        ).rejects.toThrow(/screenshot\.png/)

        const committed = await store.transact(async (map) => {
          map.set("notes/second.md", "# second\n")
        }, "write beside the image")
        expect(await store.at(committed.oid).oid("assets/screenshot.png")).toBe(mixed.binaryOid)
        expect(await git(mixed.repo, "rev-parse", `${committed.oid}:assets/screenshot.png`)).toBe(mixed.binaryOid)
      } finally {
        await mixed.cleanup()
      }
    })
  }

  test("a gitlink or symlink in the listing refuses the transaction before any value is read", async () => {
    const fixture = await createBareRepo()
    try {
      const noteOid = await gitWithInput(fixture.repo, "# note\n", "hash-object", "-w", "--stdin")
      const tree = await gitWithInput(
        fixture.repo,
        `100644 blob ${noteOid}\tnote.md\0` + `160000 commit ${"a".repeat(40)}\tvendor\0`,
        "mktree",
        "-z",
        "--missing",
      )
      const tip = await git(fixture.repo, "commit-tree", tree, "-p", fixture.initial, "-m", "a gitlink")
      await git(fixture.repo, "update-ref", "refs/heads/main", tip, fixture.initial)
      const recorded = recordReads(createShellBackend())
      const store = await open({ repo: fixture.repo, ref: "main", writer: "worker", backend: recorded.backend })
      await expect(
        store.transact(async (map) => {
          map.set("other.md", "x\n")
        }, "write beside a gitlink"),
      ).rejects.toThrow(/unsupported Git tree mode 160000/)
      expect(recorded.blobCalls).toEqual([])
    } finally {
      await fixture.cleanup()
    }
  })
})

describe("readTree and readBlobs agree across backends", () => {
  test("shell, iso and mem list mode and oid per path and return each blob by oid", async () => {
    const fixture = await createBareRepo()
    try {
      const plain = await gitWithInput(fixture.repo, "plain\n", "hash-object", "-w", "--stdin")
      const script = await gitWithInput(fixture.repo, "#!/bin/sh\n", "hash-object", "-w", "--stdin")
      const tree = await gitWithInput(
        fixture.repo,
        `100644 blob ${plain}\tplain.md\0` + `100755 blob ${script}\trun.sh\0`,
        "mktree",
        "-z",
      )
      const tip = await git(fixture.repo, "commit-tree", tree, "-p", fixture.initial, "-m", "two modes")
      await git(fixture.repo, "update-ref", "refs/heads/main", tip, fixture.initial)
      for (const backend of [createShellBackend(), createIsoBackend()]) {
        const listing = await backend.readTree(fixture.repo, tip)
        expect([...listing].map(([path, entry]) => [path, entry.mode, entry.oid])).toEqual([
          ["plain.md", "100644", plain],
          ["run.sh", "100755", script],
        ])
        const scoped = await backend.readTree(fixture.repo, tip, "run")
        expect([...scoped.keys()]).toEqual(["run.sh"])
        const blobs = await backend.readBlobs(fixture.repo, [script, plain])
        expect(blobs.get(plain)).toBe("plain\n")
        expect(blobs.get(script)).toBe("#!/bin/sh\n")
      }
      const mem = createMemBackend()
      const store = await open({ repo: "modes", ref: "main", writer: "worker", backend: mem })
      const committed = await store.transact(async (map) => map.set("plain.md", "plain\n"), "one file")
      const listing = await mem.readTree("modes", committed.oid)
      expect(listing.get("plain.md")).toEqual({ mode: "100644", oid: plain })
      expect((await mem.readBlobs("modes", [plain])).get(plain)).toBe("plain\n")
    } finally {
      await fixture.cleanup()
    }
  })
})

describe("a snapshot reads its tree ONCE, however many paths it names (27226)", () => {
  test("six distinct paths through get/oid/has/keys cost one whole-tree listing", async () => {
    const recorded = recordReads(createMemBackend())
    const store = await open({ repo: "one-listing", ref: "main", writer: "worker", backend: recorded.backend })
    const parent = await seedNotes(store, 200)
    recorded.reset()

    const snapshot = store.at(parent)
    // Every read verb, six distinct paths: before 27226 each distinct file path ran its own
    // `ls-tree -r -z --full-tree` over the whole tree and filtered in JS.
    expect(await snapshot.get(notePath(1))).toBe("note 1\n")
    expect(await snapshot.oid(notePath(2))).toBeTypeOf("string")
    expect(await snapshot.has(notePath(3))).toBe(true)
    expect(await snapshot.get(notePath(77))).toBe("note 77\n")
    expect(await snapshot.oid(notePath(198))).toBeTypeOf("string")
    expect(await snapshot.keys("notes/00")).toHaveLength(200)

    expect(recorded.treeCalls).toEqual([parent])
  })

  test("concurrent first get/oid/has for one path share the one exact lookup", async () => {
    const recorded = recordReads(createMemBackend())
    const store = await open({
      repo: "one-exact-overlap",
      ref: "main",
      writer: "worker",
      backend: recorded.backend,
    })
    const parent = await seedNotes(store, 200)
    recorded.reset()

    const snapshot = store.at(parent)
    // The three verbs name the SAME path before any of them lands: each passed the completed-path check and issued
    // its own scoped read (27226 part 2 re-review 4af05dc2).
    const [value, oid, present] = await Promise.all([
      snapshot.get(notePath(1)),
      snapshot.oid(notePath(1)),
      snapshot.has(notePath(1)),
    ])
    expect(value).toBe("note 1\n")
    expect(oid).toBeTypeOf("string")
    expect(present).toBe(true)
    expect(recorded.exactCalls).toEqual([notePath(1)])
  })

  test("a rejected exact lookup is not kept: the same Snapshot asks again", async () => {
    const recorded = recordReads(createMemBackend())
    let failNext = true
    const flaky = {
      ...recorded.backend,
      readTreeExact: async (repo: string, commit: Oid, path: string) => {
        const answer = await recorded.backend.readTreeExact(repo, commit, path)
        if (failNext) {
          failNext = false
          throw new Error("transient: the object store was busy")
        }
        return answer
      },
    }
    const store = await open({ repo: "one-exact-retry", ref: "main", writer: "worker", backend: flaky })
    const parent = await seedNotes(store, 3)
    recorded.reset()

    const snapshot = store.at(parent)
    await expect(snapshot.get(notePath(1))).rejects.toThrow(/transient: the object store was busy/u)
    // The rejection left the pending map, so the same Snapshot reads the same path again and answers.
    expect(await snapshot.get(notePath(1))).toBe("note 1\n")
    expect(recorded.exactCalls).toEqual([notePath(1), notePath(1)])
  })

  test("a missing path and a missing prefix keep their meaning as an empty view", async () => {
    const recorded = recordReads(createMemBackend())
    const store = await open({ repo: "one-listing-missing", ref: "main", writer: "worker", backend: recorded.backend })
    const parent = await seedNotes(store, 3)
    recorded.reset()

    const snapshot = store.at(parent)
    expect(await snapshot.get("notes/absent.md")).toBeUndefined()
    expect(await snapshot.has("notes/absent.md")).toBe(false)
    expect(await snapshot.oid("notes/absent.md")).toBeUndefined()
    expect(await snapshot.keys("nothing/at/all")).toEqual([])

    // The empty view is still answered from the one listing, never a second read.
    expect(recorded.treeCalls).toEqual([parent])
  })

  test("a foreign entry refuses only where a verb EXPOSES it, by mode, and its blob is never read", async () => {
    const fixture = await createBareRepo()
    try {
      const noteOid = await gitWithInput(fixture.repo, "# note\n", "hash-object", "-w", "--stdin")
      const linkOid = await gitWithInput(fixture.repo, "target.md\n", "hash-object", "-w", "--stdin")
      const tree = await gitWithInput(
        fixture.repo,
        "100644 blob " +
          noteOid +
          "\tone.md\0" +
          "120000 blob " +
          linkOid +
          "\tunrelated-link\0" +
          "160000 commit " +
          "a".repeat(40) +
          "\tvendor\0",
        "mktree",
        "-z",
        "--missing",
      )
      const tip = await git(fixture.repo, "commit-tree", tree, "-p", fixture.initial, "-m", "foreign entries")
      await git(fixture.repo, "update-ref", "refs/heads/main", tip, fixture.initial)
      const recorded = recordReads(createShellBackend())
      const store = await open({ repo: fixture.repo, ref: "main", writer: "worker", backend: recorded.backend })
      const snapshot = store.at(tip)

      // A read that does not expose the symlink or the gitlink is served from the one listing.
      await expect(snapshot.get("one.md")).resolves.toBe("# note\n")
      await expect(snapshot.has("one.md")).resolves.toBe(true)
      await expect(snapshot.keys("one")).resolves.toEqual(["one.md"])
      // A verb that exposes one refuses it BY NAME, and its value is never decoded as a blob.
      await expect(snapshot.get("unrelated-link")).rejects.toThrow(/unsupported Git tree mode 120000/)
      await expect(snapshot.oid("vendor")).rejects.toThrow(/unsupported Git tree mode 160000/)
      // keys() with no prefix exposes the whole listing, so it refuses as it always did.
      await expect(snapshot.keys()).rejects.toThrow(/unsupported Git tree mode 120000/)

      expect(recorded.blobCalls.flat()).not.toContain(linkOid)
      expect(recorded.treeCalls).toEqual([tip])
    } finally {
      await fixture.cleanup()
    }
  })

  // #35061 (@cto ruling on the km materialisation spike): a reader whose values are consumed once and then dropped
  // - km writes the tree to a throwaway mount - must not pin the tree it read. `retainBlobValues: false` memoises
  // nothing, so a repeat read goes back to the backend; the default reader keeps the documented memo and answers
  // the repeat for free. Neither changes what a read returns.
  test("35061 retainBlobValues false memoises nothing while the default reader keeps the memo", async () => {
    const recorded = recordReads(createMemBackend())
    const store = await open({ repo: "retention", ref: "main", writer: "worker", backend: recorded.backend })
    const committed = await store.transact(async (map) => map.set("one.md", "# one\n"), "seed one note")

    const memoised = (await openReader({ repo: "retention", ref: "main", backend: recorded.backend })).at(committed.oid)
    recorded.reset()
    expect(await memoised.get("one.md")).toBe("# one\n")
    expect(await memoised.get("one.md")).toBe("# one\n")
    expect(fetched(recorded.blobCalls)).toBe(1)

    const bare = (
      await openReader({ repo: "retention", ref: "main", backend: recorded.backend, retainBlobValues: false })
    ).at(committed.oid)
    recorded.reset()
    expect(await bare.get("one.md")).toBe("# one\n")
    expect(await bare.get("one.md")).toBe("# one\n")
    // Nothing was memoised: the second read is a second backend read, never a silent one.
    expect(fetched(recorded.blobCalls)).toBe(2)
    expect(distinct(recorded.blobCalls)).toBe(1)
  })
})
