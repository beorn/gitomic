// @failure Malformed identity, retry exhaustion, or unusual Git paths could corrupt deduplication or escape CAS semantics.
// @level l1
// @consumer all gitomic callers

import { describe, expect, test } from "vitest"

import { open, openReader, RetriesExhausted } from "../src/index.js"
import type { CommitInput, GitomicBackend } from "../src/index.js"
import { createMemBackend } from "../src/mem.js"
import { createBareRepo } from "./helpers/git.js"

describe("public contract guards", () => {
  test("rejects invalid ref syntax before it reaches a backend protocol", async () => {
    await expect(
      open({
        repo: "bad-ref",
        ref: "main\nprepare\ncommit",
        writer: "worker",
        backend: createMemBackend(),
      }),
    ).rejects.toThrow("invalid Git ref")
  })

  test("reserves Gitomic's internal ref namespace from public stores", async () => {
    await expect(
      open({
        repo: "reserved-ref",
        ref: "refs/gitomic/inflight/public-collision",
        writer: "worker",
        backend: createMemBackend(),
      }),
    ).rejects.toThrow("refs/gitomic/ is reserved")
  })

  test("rejects a writer that could forge commit trailers", async () => {
    const backend = createMemBackend()
    await expect(open({ repo: "bad-writer", ref: "main", writer: "worker\nGitomic-Seq: 9", backend })).rejects.toThrow(
      TypeError,
    )
  })

  test("rejects the subject separator in a writer before opening a store", async () => {
    await expect(
      open({ repo: "ambiguous-writer", ref: "main", writer: "worker: role", backend: createMemBackend() }),
    ).rejects.toThrow('writer cannot contain ": "; it separates the writer from the commit message')
  })

  // @failure An accepted writer can be changed by commit serialization or subject recovery.
  // @level l1
  // @consumer Every public write API caller and CommitMeta.writer reader
  test.each([
    "gitomic",
    "yrd",
    "yrd-run",
    "tent",
    "k0-replay",
    "km",
    "@dev/1",
    "km-cli#123",
    "@hab#work-authorization-123",
    "worker:role",
    "worker:",
    ":worker",
    "worker role",
    " worker ",
    "日本語🙂",
    "cafe\u0301",
  ])("round-trips accepted writer %j through a stored commit", async (writer) => {
    const backend = createMemBackend()
    const repo = "writer-roundtrip"
    const store = await open({ repo, ref: "main", writer, backend })
    await store.transact(async (map) => map.set("value", "one"), "message: detail")

    expect((await backend.readCommit(repo, await store.head())).writer).toBe(writer)
  })

  test("opens without a writer label and still names itself in the audit trail", async () => {
    const mem = createMemBackend()
    let written: CommitInput | undefined
    const backend: GitomicBackend = {
      ...mem,
      writeCommit: async (repo, input) => {
        written = input
        return await mem.writeCommit(repo, input)
      },
    }
    const store = await open({ repo: "unlabelled", ref: "main", backend })

    await store.transact(async (map) => map.set("value", "one"), "write without a label")

    expect(written?.writer).toBe("gitomic")
    expect(written?.instance).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  test("rejects commit messages Git cannot encode before a backend diverges", async () => {
    const backend = createMemBackend()
    const store = await open({ repo: "bad-message", ref: "main", writer: "worker", backend })

    await expect(store.transact(async (map) => map.set("value", "one"), "contains\0nul")).rejects.toThrow(
      "message cannot contain NUL",
    )
    await expect(store.transact(async (map) => map.set("value", "one"), "unpaired \ud800 surrogate")).rejects.toThrow(
      "valid UTF-8",
    )
  })

  test("refuses legacy provenance before the update can run", async () => {
    const backend = createMemBackend()
    const store = await open({ repo: "retired-provenance", ref: "main", writer: "worker", backend })
    let called = false
    await expect(
      store.transact(
        async (map) => {
          called = true
          map.set("value", "must not write")
        },
        "retired field",
        {
          provenance: null,
        } as never,
      ),
    ).rejects.toThrow("native Git author")
    expect(called).toBe(false)
  })

  test("gives up a never-landing transaction after its time budget, not a fixed attempt count", async () => {
    const mem = createMemBackend()
    // A ref that never moves and a CAS that never succeeds: no writer ever lands,
    // so the budget never resets and the transaction must give up once time runs out.
    const backend: GitomicBackend = { ...mem, compareAndSwap: async () => "moved" as const }
    const store = await open({
      repo: "retry-limit",
      ref: "main",
      writer: "worker",
      backend,
      retryBudgetMs: 50,
    })
    let attempts = 0

    const result = store.transact(async (map) => {
      attempts += 1
      map.set("value", String(attempts))
    }, "never lands")

    await expect(result).rejects.toBeInstanceOf(RetriesExhausted)
    await expect(result).rejects.toMatchObject({ name: "RetriesExhausted", budgetMs: 50 })
    // Time, not a magic number: it retried more than once and stopped because
    // 50ms elapsed with no progress, never at a fixed attempt count.
    expect(attempts).toBeGreaterThan(1)
  })

  test("queues same-store calls and assigns each sequence exactly once from zero", async () => {
    const mem = createMemBackend()
    const instances: string[] = []
    const backend: GitomicBackend = {
      ...mem,
      writeCommit: async (repo, input) => {
        instances.push(input.instance)
        return await mem.writeCommit(repo, input)
      },
    }
    const initial = await mem.head("local-queue", "refs/heads/main")
    const store = await open({ repo: "local-queue", ref: "main", writer: "one-writer", backend })

    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        store.transact(async (map) => {
          map.set(`operations/${index}`, "done")
          map.set("count", String(Number((await map.get("count")) ?? "0") + 1))
        }, `operation ${index}`),
      ),
    )

    expect(await store.at().get("count")).toBe("20")
    expect(await store.at().keys("operations/")).toHaveLength(20)
    const instance = instances[0]
    expect(instance).toBeDefined()
    expect(new Set(instances)).toEqual(new Set([instance]))
    const tip = await store.head()
    const commits = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        backend.findTransaction("local-queue", tip, initial, instance as string, index),
      ),
    )
    expect(new Set(commits)).toHaveLength(20)
    expect(commits).not.toContain(undefined)
  })

  test("round-trips and deletes Git-valid tabs and newlines in a path", async () => {
    const fixture = await createBareRepo()
    try {
      const store = await open({ repo: fixture.repo, ref: "main", writer: "worker" })
      const path = "unusual/tab\tand\nnewline.txt"
      await store.transact(async (map) => map.set(path, "content"), "add unusual path")
      expect(await store.at().get(path)).toBe("content")
      await store.transact(async (map) => map.delete(path), "delete unusual path")
      expect(await store.at().has(path)).toBe(false)
    } finally {
      await fixture.cleanup()
    }
  })

  test("reads, lists and deletes under directories whose names hold a newline (42107)", async () => {
    const fixture = await createBareRepo()
    try {
      const store = await open({ repo: fixture.repo, ref: "main", writer: "worker" })
      const path = "odd\ndir/inner\nnest/note.md"
      await store.transact(async (map) => map.set(path, "content"), "add under unusual directories")
      expect(await store.at().get(path)).toBe("content")
      expect(await store.at().keys("odd\ndir/inner")).toEqual([path])
      await store.transact(async (map) => {
        expect(await map.get(path)).toBe("content")
        map.delete(path)
      }, "delete under unusual directories")
      expect(await store.at().has(path)).toBe(false)
    } finally {
      await fixture.cleanup()
    }
  })

  test("a directory whose name ends in a carriage return is never read as the one without it (42107)", async () => {
    // `cat-file --batch` strips a carriage return that ends a name, so `<commit>:foo\r` would answer with foo's tree.
    const fixture = await createBareRepo()
    try {
      const store = await open({ repo: fixture.repo, ref: "main", writer: "worker" })
      await store.transact(async (map) => {
        map.set("foo/x.md", "plain")
        map.set("foo/only-plain.md", "only under foo")
        map.set("foo\r/x.md", "carriage return")
      }, "add both directories")
      const snapshot = store.at()
      expect(await snapshot.get("foo\r/x.md")).toBe("carriage return")
      expect(await snapshot.has("foo\r/only-plain.md")).toBe(false)
      expect(await snapshot.keys("foo\r/")).toEqual(["foo\r/x.md"])
      await store.transact(async (map) => {
        expect(await map.get("foo\r/x.md")).toBe("carriage return")
        expect(await map.keys("foo\r/")).toEqual(["foo\r/x.md"])
        map.set("foo\r/x.md", "changed")
      }, "change only the carriage-return directory")
      expect(await store.at().get("foo\r/x.md")).toBe("changed")
      expect(await store.at().get("foo/x.md")).toBe("plain")
    } finally {
      await fixture.cleanup()
    }
  })

  test("normalizes public paths and prefixes to NFC", async () => {
    const backend = createMemBackend()
    const store = await open({ repo: "normalized-paths", ref: "main", writer: "worker", backend })
    const decomposed = "notes/cafe\u0301.md"
    const composed = "notes/caf\u00e9.md"

    await store.transact(async (map) => map.set(decomposed, "canonical"), "write normalized path")

    expect(await store.at().get(decomposed)).toBe("canonical")
    expect(await store.at().has(composed)).toBe(true)
    expect(await store.at().keys("notes/cafe\u0301")).toEqual([composed])

    await store.transact(async (map) => map.delete(decomposed), "delete normalized path")
    expect(await store.at().has(composed)).toBe(false)
  })

  test("Promise-typed map reads reject invalid paths in transactions and snapshots", async () => {
    const backend = createMemBackend()
    const store = await open({ repo: "read-rejections", ref: "main", writer: "worker", backend })

    await store.transact(async (map) => {
      await expect(map.get("../x")).rejects.toThrow(TypeError)
      await expect(map.has("../x")).rejects.toThrow(TypeError)
      await expect(map.keys("../x")).rejects.toThrow(TypeError)
    }, "read validation rejects")

    const snapshot = store.at(await store.head())
    await expect(snapshot.get("../x")).rejects.toThrow(TypeError)
    await expect(snapshot.has("../x")).rejects.toThrow(TypeError)
    await expect(snapshot.keys("../x")).rejects.toThrow(TypeError)
  })

  test("rejects strings that cannot round-trip through UTF-8", async () => {
    const backend = createMemBackend()
    const store = await open({ repo: "invalid-utf8-string", ref: "main", writer: "worker", backend })

    await expect(
      store.transact(async (map) => map.set("invalid.txt", "unpaired \ud800 surrogate"), "reject invalid string"),
    ).rejects.toThrow("valid UTF-8")
    await expect(
      store.transact(async (map) => map.set("invalid-\ud800.txt", "value"), "reject invalid path"),
    ).rejects.toThrow("valid UTF-8")
    await expect(open({ repo: "invalid-writer", ref: "main", writer: "worker-\ud800", backend })).rejects.toThrow(
      "valid UTF-8",
    )
    expect(await store.at().keys()).toEqual([])
  })

  test("rejects malformed and option-shaped object ids before Git plumbing", async () => {
    const backend = createMemBackend()
    const store = await open({ repo: "oid-guard", ref: "main", writer: "worker", backend })
    const edgeCases = [
      "",
      "0".repeat(39),
      "0".repeat(41),
      "0".repeat(63),
      "0".repeat(65),
      "A".repeat(40),
      "g".repeat(40),
      `-${"0".repeat(39)}`,
      `${"0".repeat(39)}\n`,
    ]
    let seed = 0x21553
    for (let index = 0; index < 128; index += 1) {
      seed = (seed * 1_664_525 + 1_013_904_223) >>> 0
      const length = seed % 70
      const alphabet = "0123456789abcdefABCDEF-g \n"
      let value = ""
      for (let offset = 0; offset < length; offset += 1) {
        seed = (seed * 1_664_525 + 1_013_904_223) >>> 0
        value += alphabet[seed % alphabet.length]
      }
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)) edgeCases.push(value)
    }

    for (const oid of edgeCases) {
      expect(() => store.at(oid), JSON.stringify(oid)).toThrow("invalid Git object id")
    }

    const invalidHead: GitomicBackend = { ...createMemBackend(), head: async () => "not-an-oid" }
    await expect(open({ repo: "invalid-head", ref: "main", writer: "worker", backend: invalidHead })).rejects.toThrow(
      "backend returned an invalid Git object id",
    )
  })

  test("history validates ids and bounded limits before reads, and missing equal diff endpoints still fail", async () => {
    const mem = createMemBackend()
    const repo = "history-guards"
    let reads = 0
    const backend: GitomicBackend = {
      ...mem,
      head: async (name, ref) => {
        reads += 1
        return mem.head(name, ref)
      },
      readCommit: async (name, oid) => {
        reads += 1
        return mem.readCommit(name, oid)
      },
      readTree: async (name, oid, prefix) => {
        reads += 1
        return mem.readTree(name, oid, prefix)
      },
    }
    const reader = await openReader({ repo, backend })
    const valid = await reader.head()
    reads = 0
    for (const limit of [0, -1, 1.5, 1_025, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
      await expect(reader.log({ limit })).rejects.toThrow("limit")
    }
    await expect(reader.log({ from: "--invalid" })).rejects.toThrow("invalid Git object id")
    await expect(reader.diff("--invalid", valid)).rejects.toThrow("invalid Git object id")
    await expect(reader.diff(valid, "--invalid")).rejects.toThrow("invalid Git object id")
    expect(reads).toBe(0)
    const missing = "f".repeat(40)
    await expect(reader.log({ from: missing })).rejects.toThrow(missing)
    await expect(reader.diff(missing, missing)).rejects.toThrow(missing)
  })
})
