import fs from "node:fs"
import { join } from "node:path"

/** A `tmp_pack_*` older than this cannot belong to a live git child, which rewrites its temporary as it runs. */
export const PACK_TEMPORARY_MAX_AGE_MS = 60 * 60 * 1000

/** Remove the pack temporaries a killed git child left in `repo`, leaving any a live one is still writing. */
export function sweepAbandonedPackTemporaries(repo: string, now = Date.now()): void {
  const packDir = join(repo, "objects", "pack")
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(packDir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return // no pack directory yet: nothing was written
    throw error
  }
  const cutoff = now - PACK_TEMPORARY_MAX_AGE_MS
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith("tmp_pack_")) continue
    const path = join(packDir, entry.name)
    try {
      if (fs.statSync(path).mtimeMs > cutoff) continue
      fs.rmSync(path, { force: true })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") continue // another sweep removed it first
      throw error
    }
  }
}
