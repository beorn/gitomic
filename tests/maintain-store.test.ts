/**
 * maintainStore (hh 28530, @cto 24f0006f): the owner's non-pruning upkeep of a store whose auto gc is off.
 *
 * @failure With gc.auto=0 and maintenance.auto=false (hh 27525) nothing kept the kept copy's commit-graph current:
 *   its chain was last written 2026-10-05 05:00, every ref tip since is parsed from object storage on each fetch and
 *   push, and a km write's fetch+push grew about 190 ms in a week. An upkeep that reports success without a graph, or
 *   that loses a ref value or an object, would hide that again or do worse.
 * @level l1
 * @consumer the km daemon's publisher (kept copy) and the state-authority-pack unit (state authority), hh 28530
 * @testonly none
 * @reach fs-walk <fixture-only: each temp bare store's refs/ and objects/info/commit-graphs/>
 */
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, test, vi } from "vitest"
import {
  KEPT_STORE_LOOSE_OBJECT_LIMIT,
  MAINTAIN_STORE_TIMEOUT_MS,
  keptStoreMaintenanceReason,
  maintainStore,
} from "../src/index.js"
import { appendEmptyHistory, createBareRepo, git, gitWithInput } from "./helpers/git.js"

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** A bare store with history and many loose refs, the shape the kept copy has had since 2026-10-05. */
async function storeWithLooseRefs(refCount: number) {
  const store = await createBareRepo()
  cleanups.push(store.cleanup)
  await appendEmptyHistory(store.repo, store.initial, 40)
  const commits = (await git(store.repo, "rev-list", "refs/heads/main")).split("\n").filter(Boolean)
  for (let index = 0; index < refCount; index++) {
    await git(store.repo, "update-ref", `refs/km/items/i${index}`, commits[index % commits.length] as string)
  }
  return store
}

function chainDirectory(repo: string): string {
  return join(repo, "objects", "info", "commit-graphs")
}

function looseRefFiles(directory: string): string[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
}

async function objectCount(repo: string): Promise<number> {
  return (await git(repo, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)")).split("\n").filter(Boolean)
    .length
}

/** The loose-object count git itself reports, the number the loose-objects threshold is read against. */
async function looseCount(repo: string): Promise<number> {
  const printed = await git(repo, "count-objects", "-v")
  const match = /^count: (\d+)$/mu.exec(printed)
  if (match?.[1] === undefined) throw new Error(`count-objects printed no count: ${printed}`)
  return Number(match[1])
}

/** How many objects a pack-file holds: what one loose-objects batch leaves behind. */
async function packedCount(repo: string): Promise<number> {
  const printed = await git(repo, "count-objects", "-v")
  const match = /^in-pack: (\d+)$/mu.exec(printed)
  if (match?.[1] === undefined) throw new Error(`count-objects printed no in-pack: ${printed}`)
  return Number(match[1])
}

/** The size of every pack-file the store holds: what the fold's byte gate is read against. */
function packSizes(repo: string): number[] {
  const directory = join(repo, "objects", "pack")
  if (!existsSync(directory)) return []
  return readdirSync(directory)
    .filter((name) => name.endsWith(".pack"))
    .map((name) => statSync(join(directory, name)).size)
}

/** The pack-files the store holds, by name: a test deletes one to put an index behind a missing pack. */
function packNames(repo: string): string[] {
  return readdirSync(join(repo, "objects", "pack"))
    .filter((name) => name.endsWith(".pack"))
    .sort()
}

/** How many packs the store's multi-pack-index names, from its header (gitformat-pack: pack count at offset 8). */
function readIndexedPacks(repo: string): number {
  return readFileSync(join(repo, "objects", "pack", "multi-pack-index")).readUInt32BE(8)
}

/**
 * One pack-file holding `count` fresh blobs of `bytes` random bytes each, written beside the packs already there.
 * Random content does not compress, so the pack's size follows `bytes` and a test can place it above or below a budget.
 */
async function writePackOfBlobs(repo: string, count: number, bytes: number): Promise<string[]> {
  const ids: string[] = []
  for (let index = 0; index < count; index++) {
    ids.push((await gitWithInput(repo, randomBytes(bytes), "hash-object", "-w", "--stdin")).trim())
  }
  await gitWithInput(repo, `${ids.join("\n")}\n`, "pack-objects", "-q", join(repo, "objects", "pack", "pack"))
  return ids
}

describe("maintainStore", () => {
  test("loose refs and no graph: a real graph is written, every ref is packed, no value and no object is lost", async () => {
    const { repo } = await storeWithLooseRefs(50)
    const valuesBefore = await git(repo, "for-each-ref")
    const objectsBefore = await objectCount(repo)
    expect(existsSync(join(chainDirectory(repo), "commit-graph-chain"))).toBe(false)
    expect(looseRefFiles(join(repo, "refs")).length).toBe(51)

    const result = await maintainStore(repo, { timeoutMs: 20_000 })

    expect(result).toMatchObject({ outcome: "maintained", repo, refs: 51 })
    if (result.outcome !== "maintained") throw new Error("unreachable")
    expect(result.layers).toBeGreaterThanOrEqual(1)
    expect(result.commitGraphMs).toBeGreaterThanOrEqual(0)
    expect(result.packRefsMs).toBeGreaterThanOrEqual(0)
    const chain = readFileSync(join(chainDirectory(repo), "commit-graph-chain"), "utf8")
      .split("\n")
      .filter(Boolean)
    expect(chain).toHaveLength(result.layers)
    // Isolated (nothing writes concurrently): every unchanged eligible ref is packed.
    expect(looseRefFiles(join(repo, "refs"))).toEqual([])
    expect(await git(repo, "for-each-ref")).toBe(valuesBefore)
    expect(await objectCount(repo)).toBe(objectsBefore)
  })

  test("a later run over a packed store and a new loose ref changes no earlier ref value", async () => {
    const { repo } = await storeWithLooseRefs(10)
    expect((await maintainStore(repo)).outcome).toBe("maintained")
    const before = (await git(repo, "for-each-ref")).split("\n").filter(Boolean)
    await git(repo, "update-ref", "refs/km/items/after", (await git(repo, "rev-parse", "refs/heads/main~3")).trim())
    const second = await maintainStore(repo)
    expect(second).toMatchObject({ outcome: "maintained", refs: 12 })
    const after = (await git(repo, "for-each-ref")).split("\n").filter(Boolean)
    for (const line of before) expect(after).toContain(line)
  })

  test("packs one bounded batch of the loose objects a rail leaves behind, and loses none of them", async () => {
    const { repo } = await storeWithLooseRefs(2)
    // A rail writes one loose object per change and gc.auto=0 never packs them (hh 33875: the live km store reached
    // 1,528,296). Git's own `loose-objects` task packs only the UNREACHABLE ones (hh 45811: an 8 ms no-op on 1.2M
    // reachable loose objects), so a pass packs a bounded batch BY NAME and deletes the copies it packed; a backlog
    // drains across passes (@cto) instead of one long pass that no bound can fit. An unreferenced blob is written
    // too: nothing here prunes, so it survives.
    const dangling: string[] = []
    for (let index = 0; index < 12; index++) {
      dangling.push((await gitWithInput(repo, String(index), "hash-object", "-w", "--stdin")).trim())
    }
    const looseBefore = await looseCount(repo)
    const packedBefore = await packedCount(repo)
    const objectsBefore = await objectCount(repo)
    expect(looseBefore).toBeGreaterThanOrEqual(12)

    const first = await maintainStore(repo, { looseObjectsMin: 10, loosePackBatch: 5 })

    expect(first).toMatchObject({ outcome: "maintained", repo })
    if (first.outcome !== "maintained") throw new Error("unreachable")
    expect(first.looseObjectsMs).toBeGreaterThanOrEqual(0)
    // One batch packed, and the copies it packed are deleted in the same pass.
    expect(await packedCount(repo)).toBeGreaterThan(packedBefore)
    const looseAfterFirst = await looseCount(repo)
    expect(looseAfterFirst).toBeLessThan(looseBefore)

    const second = await maintainStore(repo, { looseObjectsMin: 10, loosePackBatch: 5 })
    expect(second).toMatchObject({ outcome: "maintained", repo })
    // The backlog drains: pass two packs another batch, and the tail is still loose.
    expect(await looseCount(repo)).toBeLessThan(looseAfterFirst)
    expect(await looseCount(repo)).toBeGreaterThan(0)

    expect(await objectCount(repo)).toBe(objectsBefore)
    for (const object of dangling) expect((await git(repo, "cat-file", "-e", object)).trim()).toBe("")
  })

  test("keptStoreMaintenanceReason names a loose backlog at its limit, counted only until the limit", async () => {
    const { repo } = await storeWithLooseRefs(2)
    expect((await maintainStore(repo)).outcome).toBe("maintained")
    for (let index = 1; index <= 5; index++) {
      await gitWithInput(repo, `loose ${index}`, "hash-object", "-w", "--stdin")
    }
    const loose = await looseCount(repo)
    expect(keptStoreMaintenanceReason(repo, { looseObjectsMin: loose + 1 })).toBeUndefined()
    expect(keptStoreMaintenanceReason(repo, { looseObjectsMin: loose })).toBe(
      `at least ${loose} loose objects (limit ${loose})`,
    )
    expect(keptStoreMaintenanceReason(repo, { looseObjectsMin: 2 })).toBe("at least 2 loose objects (limit 2)")
  })

  test("a store below the loose threshold is left alone: no pack is rewritten for a handful of objects", async () => {
    const { repo } = await storeWithLooseRefs(2)
    const looseBefore = await looseCount(repo)
    const result = await maintainStore(repo)
    expect(result).toMatchObject({ outcome: "maintained", repo })
    if (result.outcome !== "maintained") throw new Error("unreachable")
    expect(result.looseObjectsMs).toBeUndefined()
    expect(await looseCount(repo)).toBeGreaterThanOrEqual(looseBefore)
  })

  test("many large packs and one small one fold nothing: the gate counts the packs a pass would fold, never the total", async () => {
    const { repo } = await storeWithLooseRefs(2)
    // A kept copy holds the fetch packs it has accumulated; they are all larger than the fold's budget. A gate on the
    // TOTAL pack count would run a pass at every upkeep that selects none of them (@cto) and fold nothing, forever.
    const batchBytes = 2_048
    await writePackOfBlobs(repo, 1, 100_000)
    await writePackOfBlobs(repo, 1, 100_000)
    await writePackOfBlobs(repo, 1, 100_000)
    const small = await writePackOfBlobs(repo, 1, 8)
    const sizesBefore = packSizes(repo)
    const foldable = sizesBefore.filter((size) => size * 2 < batchBytes).length
    expect(foldable).toBeGreaterThanOrEqual(1)
    expect(sizesBefore.length).toBeGreaterThan(foldable)
    const objectsBefore = await objectCount(repo)

    const result = await maintainStore(repo, {
      looseObjectsMin: 1_000_000,
      midxRepackBatchBytes: batchBytes,
      midxRepackMinPacks: foldable,
    })

    expect(result).toMatchObject({ outcome: "maintained", repo })
    if (result.outcome !== "maintained") throw new Error("unreachable")
    // The total count is over the gate and the foldable count is not: only the foldable count may decide.
    expect(result.midxRepackMs).toBeUndefined()
    expect(packSizes(repo)).toEqual(sizesBefore)
    expect(await objectCount(repo)).toBe(objectsBefore)
    for (const object of small) expect((await git(repo, "cat-file", "-e", object)).trim()).toBe("")
  })

  test("a pack deleted behind the multi-pack-index is rebuilt out of it, never a failed pass (#40398)", async () => {
    const { repo } = await storeWithLooseRefs(2)
    await writePackOfBlobs(repo, 2, 512)
    await writePackOfBlobs(repo, 2, 512)
    const first = await maintainStore(repo, { timeoutMs: 20_000, looseObjectsMin: 1_000_000 })
    expect(first.outcome).toBe("maintained")
    const packs = packNames(repo)
    expect(packs.length).toBe(2)
    // Delete one indexed pack and add another, so the header count still agrees while a named pack is gone: the
    // rebuild cannot be decided from the count and must come from the write's own refusal.
    rmSync(join(repo, "objects", "pack", packs[0] as string))
    await writePackOfBlobs(repo, 2, 512)
    expect(packNames(repo).length).toBe(packs.length)

    const repaired = await maintainStore(repo, { timeoutMs: 20_000, looseObjectsMin: 1_000_000 })

    expect(repaired).toMatchObject({ outcome: "maintained", repo })
    expect(packNames(repo).length).toBe(packs.length)
    expect(readIndexedPacks(repo)).toBe(packs.length)
    expect(await git(repo, "multi-pack-index", "verify")).toBeDefined()
  })

  test("more small packs than the gate folds one batch, deletes the packs it replaced, and leaves the rest", async () => {
    const { repo } = await storeWithLooseRefs(2)
    // The loose-objects task mints one small pack per pass, so the count only grows unless they are folded. The repack
    // writes the folded pack but removes nothing (git-multi-pack-index); `expire` deletes what the rewritten index no
    // longer references. One pass must stay a batch: the rest of the packs are still there, and no object is lost.
    const batchBytes = 8_192
    const objects: string[] = []
    for (let index = 0; index < 6; index++) objects.push(...(await writePackOfBlobs(repo, 1, 2_000)))
    const packsBefore = packSizes(repo).length
    const objectsBefore = await objectCount(repo)
    expect(packSizes(repo).filter((size) => size * 2 < batchBytes).length).toBeGreaterThan(2)

    const result = await maintainStore(repo, {
      looseObjectsMin: 1_000_000,
      midxRepackBatchBytes: batchBytes,
      midxRepackMinPacks: 2,
    })

    expect(result).toMatchObject({ outcome: "maintained", repo })
    if (result.outcome !== "maintained") throw new Error("unreachable")
    expect(result.midxRepackMs).toBeGreaterThanOrEqual(0)
    const packsAfter = packSizes(repo).length
    expect(packsAfter).toBeLessThan(packsBefore)
    expect(packsAfter).toBeGreaterThan(1)
    // Nothing the index references disappeared: the same objects are there, each readable, and the index verifies.
    expect(await objectCount(repo)).toBe(objectsBefore)
    for (const object of objects) expect((await git(repo, "cat-file", "-e", object)).trim()).toBe("")
    expect((await git(repo, "multi-pack-index", "verify")).trim()).toBe("")
  })

  test("a pack the last pass just wrote does not gate the next one: only packs under half the batch count", async () => {
    const { repo } = await storeWithLooseRefs(2)
    // A folded pack lands near the batch size. Counted at the whole budget it would trip the gate at every upkeep and
    // be copied again each time (a 50 MiB re-copy per pass): the gate counts only packs under half the batch, which
    // that pack can never be.
    const batchBytes = 4_096
    await writePackOfBlobs(repo, 1, 3_800)
    await writePackOfBlobs(repo, 1, 8)
    const sizesBefore = packSizes(repo)
    const foldable = sizesBefore.filter((size) => size * 2 < batchBytes).length
    const atTheWholeBudget = sizesBefore.filter((size) => size <= batchBytes).length
    // The near-batch pack is in the store, would count at the whole budget, and must not count at half.
    expect(atTheWholeBudget).toBe(foldable + 1)
    const objectsBefore = await objectCount(repo)

    const result = await maintainStore(repo, {
      looseObjectsMin: 1_000_000,
      midxRepackBatchBytes: batchBytes,
      midxRepackMinPacks: foldable,
    })

    expect(result).toMatchObject({ outcome: "maintained", repo })
    if (result.outcome !== "maintained") throw new Error("unreachable")
    expect(result.midxRepackMs).toBeUndefined()
    expect(packSizes(repo)).toEqual(sizesBefore)
    expect(await objectCount(repo)).toBe(objectsBefore)
  })

  test("a store with no commits is named empty, never maintained", async () => {
    // Beside a helper store, so the helper's own cleanup removes it.
    const host = await createBareRepo()
    cleanups.push(host.cleanup)
    const directory = dirname(host.repo)
    const repo = join(directory, "empty.git")
    await git(directory, "init", "--bare", "--quiet", repo)
    expect(await maintainStore(repo)).toEqual({ outcome: "empty", repo, refs: 0 })
  })

  test("core.commitGraph=false is named graph-disabled: git would exit 0 there without writing a graph", async () => {
    const { repo } = await storeWithLooseRefs(3)
    await git(repo, "config", "core.commitGraph", "false")
    const result = await maintainStore(repo)
    expect(result).toMatchObject({ outcome: "graph-disabled", repo })
    expect(existsSync(join(chainDirectory(repo), "commit-graph-chain"))).toBe(false)
  })

  test("a path that is not a store fails at its named step, never thrown and never reported as maintained", async () => {
    const host = await createBareRepo()
    cleanups.push(host.cleanup)
    const result = await maintainStore(join(dirname(host.repo), "absent.git"))
    expect(result).toMatchObject({ outcome: "failed", step: "probe" })
    if (result.outcome !== "failed") throw new Error("unreachable")
    expect(result.code).not.toBe(0)
    expect(result.detail).toMatch(/exited/u)
  })

  test("on a shared mirror under writers, a split merge keeps a newly retired layer inside the grace and expires an aged one", async () => {
    const source = await storeWithLooseRefs(2)
    const repo = join(dirname(source.repo), "retire-mirror.git")
    await git(dirname(source.repo), "clone", "--quiet", "--mirror", "--shared", source.repo, repo)
    expect(readFileSync(join(repo, "objects", "info", "alternates"), "utf8").trim()).toBe(join(source.repo, "objects"))
    const directory = chainDirectory(repo)
    const chain = () => readFileSync(join(directory, "commit-graph-chain"), "utf8").split("\n").filter(Boolean)
    const layerFiles = () =>
      readdirSync(directory)
        .filter((name) => name.endsWith(".graph"))
        .map((name) => name.slice("graph-".length, -".graph".length))
    const tree = (await git(repo, "rev-parse", "refs/heads/main^{tree}")).trim()
    const grow = async (count: number) =>
      appendEmptyHistory(repo, (await git(repo, "rev-parse", "refs/heads/main")).trim(), count)
    /** A writer publishing new commits by compare-and-swap onto its own ref for as long as `upkeep` runs. */
    const underWriter = async <T>(ref: string, upkeep: () => Promise<T>): Promise<{ result: T; published: number }> => {
      let current = (await git(repo, "rev-parse", "refs/heads/main")).trim()
      await git(repo, "update-ref", ref, current)
      let running = true
      let published = 0
      let firstPublished!: () => void
      const writing = new Promise<void>((resolve) => (firstPublished = resolve))
      const writer = (async () => {
        while (running) {
          const next = (await git(repo, "commit-tree", tree, "-p", current, "-m", `${ref} ${published}`)).trim()
          await git(repo, "update-ref", ref, next, current)
          current = next
          published++
          firstPublished()
        }
      })()
      try {
        // Upkeep starts only once the writer is publishing, and the writer runs until upkeep returns.
        await writing
        const result = await upkeep()
        return { result, published }
      } finally {
        running = false
        await writer
        expect((await git(repo, "rev-parse", ref)).trim()).toBe(current)
      }
    }

    expect((await maintainStore(repo)).outcome).toBe("maintained")
    const first = chain()
    await grow(60)
    // A layer this large against the base merges them: git's own --split strategy retires the old layer, while a
    // writer keeps publishing new commits onto the store.
    const merge = await underWriter("refs/km/items/writer-merge", () => maintainStore(repo))
    expect(merge.result).toMatchObject({ outcome: "maintained" })
    expect(merge.published).toBeGreaterThanOrEqual(1)
    const retired = first.filter((hash) => !chain().includes(hash))
    expect(retired.length, `chain ${first.join(",")} -> ${chain().join(",")}`).toBeGreaterThan(0)
    // Inside the grace a newly retired, valid layer stays on disk for a reader that opened the old chain.
    for (const hash of retired) expect(layerFiles()).toContain(hash)

    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
    for (const hash of retired) utimesSync(join(directory, `graph-${hash}.graph`), twoHoursAgo, twoHoursAgo)
    await grow(2)
    const expire = await underWriter("refs/km/items/writer-expire", () => maintainStore(repo))
    expect(expire.result).toMatchObject({ outcome: "maintained" })
    expect(expire.published).toBeGreaterThanOrEqual(1)
    for (const hash of retired) expect(layerFiles()).not.toContain(hash)
    for (const hash of chain()) expect(layerFiles()).toContain(hash)
  })

  test("a positive graph-backed history walk on a shared mirror reads the right count while upkeep runs", async () => {
    const source = await storeWithLooseRefs(20)
    const store = join(dirname(source.repo), "mirror.git")
    await git(dirname(source.repo), "clone", "--quiet", "--mirror", "--shared", source.repo, store)
    expect(readFileSync(join(store, "objects", "info", "alternates"), "utf8").trim()).toBe(join(source.repo, "objects"))
    const fixed = (await git(store, "rev-parse", "refs/heads/main")).trim()
    await git(store, "update-ref", "refs/km/items/fixed", fixed)
    const expected = (await git(store, "rev-list", "--count", fixed)).trim()
    expect(Number(expected)).toBeGreaterThan(40)
    expect((await maintainStore(store)).outcome).toBe("maintained")

    let reading = true
    const wrong: string[] = []
    let reads = 0
    const reader = (async () => {
      while (reading) {
        const counted = await new Promise<string>((resolve) => {
          const child = spawn("git", ["--git-dir", store, "rev-list", "--count", "refs/km/items/fixed"])
          let out = ""
          let err = ""
          child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()))
          child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()))
          child.on("close", (code) => resolve(code === 0 ? out.trim() : `exit ${String(code)}: ${err}`))
        })
        reads++
        if (counted !== expected) wrong.push(counted)
      }
    })()
    for (let round = 0; round < 5; round++) {
      await appendEmptyHistory(store, (await git(store, "rev-parse", "refs/heads/main")).trim(), 25)
      await git(
        store,
        "update-ref",
        `refs/km/items/round${round}`,
        (await git(store, "rev-parse", "refs/heads/main")).trim(),
      )
      expect((await maintainStore(store)).outcome).toBe("maintained")
    }
    reading = false
    await reader
    expect(wrong).toEqual([])
    expect(reads).toBeGreaterThan(0)
  })
})

/**
 * The bound is maintainStore's own (@cto 22c154e1): a caller that passes nothing is bounded, and an explicit bound may
 * shorten it, never remove it. A fake `git` on PATH that never answers stands in for a hung store.
 */
describe("maintainStore's bound", () => {
  const realSetTimeout = globalThis.setTimeout
  const realSleep = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms))

  async function hungGit<T>(run: (repo: string) => Promise<T>): Promise<T> {
    const store = await createBareRepo()
    cleanups.push(store.cleanup)
    const bin = join(dirname(store.repo), "bin")
    mkdirSync(bin)
    writeFileSync(join(bin, "git"), "#!/bin/sh\nexec sleep 30\n")
    chmodSync(join(bin, "git"), 0o755)
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path ?? ""}`
    try {
      return await run(store.repo)
    } finally {
      process.env.PATH = path
    }
  }

  /** Start `call`, move the fake clock past `advanceMs`, and give the stopped child real time to close. */
  async function settlesWithin(call: () => Promise<unknown>, advanceMs: number): Promise<unknown> {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      let outcome: unknown = "unsettled"
      void call().then((value) => (outcome = value))
      await realSleep(200)
      await vi.advanceTimersByTimeAsync(advanceMs)
      for (let waited = 0; waited < 50 && outcome === "unsettled"; waited++) {
        await vi.advanceTimersByTimeAsync(1_000)
        await realSleep(100)
      }
      return outcome
    } finally {
      vi.useRealTimers()
    }
  }

  test("a caller that passes no options is still bounded: a hung git answers failed with timeout", async () => {
    const outcome = await hungGit((repo) => settlesWithin(() => maintainStore(repo), MAINTAIN_STORE_TIMEOUT_MS + 1))
    expect(outcome).toMatchObject({ outcome: "failed", step: "probe", code: "timeout" })
  }, 60_000)

  test("an explicit bound larger than the default is capped at it, never lengthened", async () => {
    const outcome = await hungGit((repo) =>
      settlesWithin(
        () => maintainStore(repo, { timeoutMs: 10 * MAINTAIN_STORE_TIMEOUT_MS }),
        MAINTAIN_STORE_TIMEOUT_MS + 1,
      ),
    )
    expect(outcome).toMatchObject({ outcome: "failed", step: "probe", code: "timeout" })
  }, 60_000)

  test("a bound that is not a positive number is refused, never read as no bound", async () => {
    await expect(maintainStore("/unused", { timeoutMs: 0 })).rejects.toThrow(RangeError)
    await expect(maintainStore("/unused", { timeoutMs: Number.NaN })).rejects.toThrow(RangeError)
  })
})
