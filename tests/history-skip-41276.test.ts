/**
 * @failure  #41276 S1 (@cto b0253fa1): km counts a replay backlog from refs as count(tip) - count(landed), which is right
 *           only when the landed mark sits on the tip's FIRST-PARENT chain. A write-log event keeps a second parent, so a
 *           mark reached only through a kept parent passes isAncestor and the subtraction gives a plausible wrong count.
 *           The exact check reads the one commit at first-parent depth k: readHistory's `skip`, git rev-list --skip=k.
 * @level    l2 — the real shell backend on a bare repository built with git plumbing, and the mem backend; no daemon.
 * @consumer km/packages/km-storage/src/repo/remote-state-transport.ts readPublicationLag's counted route.
 * @reach    fs-walk <fixture-only: the shell backend runs against a temporary Git repository>
 * @testonly none
 */
import { describe, expect, test } from "vitest"
import { open } from "../src/index.js"
import { createIsoBackend } from "../src/iso.js"
import { createMemBackend } from "../src/mem.js"
import { createShellBackend } from "../src/shell.js"
import type { GitomicBackend } from "../src/types.js"
import { createBareRepo } from "./helpers/git.js"

const MAIN = "refs/heads/main"
const SIDE = "refs/heads/side"

type Fixture = { backend: GitomicBackend; repo: string; chain: string[]; side: string; cleanup(): Promise<void> }

/**
 * c0 -> c1 -> c2 (keeps side) -> c3 -> c4, where side is one commit past c0 on its own ref: the shape of a write-log
 * event that keeps a commit. `chain` is c4's first-parent chain, tip first, read without skip.
 */
async function build(backend: GitomicBackend, repo: string, cleanup: () => Promise<void>): Promise<Fixture> {
  const store = await open({ repo, ref: MAIN, writer: "main", backend })
  const c0 = (await store.transact(async (map) => map.set("c0.md", "0\n"), "c0")).oid
  await backend.publish?.(repo, [{ ref: SIDE, expect: "0".repeat(c0.length), oid: c0 }])
  const sideStore = await open({ repo, ref: SIDE, writer: "side", backend })
  const side = (await sideStore.transact(async (map) => map.set("side.md", "side\n"), "side")).oid
  await store.transact(async (map) => map.set("c1.md", "1\n"), "c1")
  const c2 = (await store.transact(async (map) => map.set("c2.md", "2\n"), "c2 keeps side", { keeps: [side] })).oid
  await store.transact(async (map) => map.set("c3.md", "3\n"), "c3")
  const c4 = (await store.transact(async (map) => map.set("c4.md", "4\n"), "c4")).oid
  const chain = (await backend.readHistory(repo, [c4])).map((meta) => meta.oid)
  expect((await backend.readCommit(repo, c2)).parents).toHaveLength(2)
  expect(chain).not.toContain(side)
  expect(chain.slice(0, 5)).toContain(c0)
  return { backend, repo, chain, side, cleanup }
}

const targets = {
  shell: async () => {
    const bare = await createBareRepo()
    return build(createShellBackend(), bare.repo, bare.cleanup)
  },
  iso: async () => {
    const bare = await createBareRepo()
    return build(createIsoBackend(), bare.repo, bare.cleanup)
  },
  mem: () => build(createMemBackend(), "history-skip-41276", async () => {}),
}

describe.each(Object.keys(targets) as (keyof typeof targets)[])("#41276 readHistory skip on the %s backend", (name) => {
  const build = targets[name]
  test("skip k with limit 1 reads the one commit at first-parent depth k, never the kept side", async () => {
    const fixture = await build()
    try {
      const tip = fixture.chain[0] as string
      for (let depth = 0; depth < fixture.chain.length; depth += 1) {
        const read = await fixture.backend.readHistory(fixture.repo, [tip], { skip: depth, limit: 1 })
        expect(read.map((meta) => meta.oid)).toEqual([fixture.chain[depth]])
      }
      const all = await fixture.backend.readHistory(fixture.repo, [tip], { skip: 2 })
      expect(all.map((meta) => meta.oid)).toEqual(fixture.chain.slice(2))
      expect(all.map((meta) => meta.oid)).not.toContain(fixture.side)
    } finally {
      await fixture.cleanup()
    }
  })

  test("a skip past the chain reads nothing", async () => {
    const fixture = await build()
    try {
      const read = await fixture.backend.readHistory(fixture.repo, [fixture.chain[0] as string], {
        skip: fixture.chain.length,
        limit: 1,
      })
      expect(read).toEqual([])
    } finally {
      await fixture.cleanup()
    }
  })

  test("skip is refused by name with allParents, with path, and when it is not a non-negative integer", async () => {
    const fixture = await build()
    try {
      const tip = fixture.chain[0] as string
      await expect(fixture.backend.readHistory(fixture.repo, [tip], { skip: 1, allParents: true })).rejects.toThrow(
        /skip.*first-parent/,
      )
      if (name !== "mem") {
        await expect(fixture.backend.readHistory(fixture.repo, [tip], { skip: 1, path: "a" })).rejects.toThrow(
          /skip.*first-parent/,
        )
      }
      for (const skip of [-1, 1.5, Number.NaN]) {
        await expect(fixture.backend.readHistory(fixture.repo, [tip], { skip })).rejects.toThrow(
          /skip must be a non-negative integer/,
        )
      }
    } finally {
      await fixture.cleanup()
    }
  })
})
