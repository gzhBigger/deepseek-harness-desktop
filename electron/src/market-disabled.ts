/**
 * The shell's own record of deliberately disabled plugins.
 *
 * DSH has no disabled state of its own: a profile loads exactly the names in `dsh.profile.bundles`,
 * so from the harness side "the user paused this" and "this was never registered" look identical —
 * both contribute no layer. The shell wants to tell them apart (stay quiet about a deliberate pause,
 * keep warning about the half-state), so it keeps this marker next to `sources.json`.
 *
 * The marker never wins an argument: `bundles` is the runtime truth. A name recorded here but still
 * in `bundles` counts as enabled, and `pruneDisabled` drops entries that stopped making sense.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Where the marker lives for a profile (shared with the rest of the market state). */
export function disabledMarkerPath(profileDir: string): string {
  return join(profileDir, '.market', 'disabled.json')
}

/**
 * The names the shell believes it disabled. A missing, unreadable or malformed marker reads as empty:
 * losing the marker only costs a better warning message, never a plugin.
 */
export function readDisabledNames(profileDir: string): ReadonlySet<string> {
  const path = disabledMarkerPath(profileDir)
  if (!existsSync(path)) return new Set()
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return new Set()
    const list = (parsed as { disabled?: unknown }).disabled
    if (!Array.isArray(list)) return new Set()
    return new Set(list.filter((entry): entry is string => typeof entry === 'string'))
  } catch {
    return new Set()
  }
}

/**
 * Replace the marker atomically (temp file + rename), so a crash mid-write cannot leave half a JSON
 * document behind. Names are deduplicated and sorted to keep the file diffable by eye.
 */
export function writeDisabledNames(profileDir: string, names: Iterable<string>): void {
  const path = disabledMarkerPath(profileDir)
  mkdirSync(dirname(path), { recursive: true })
  const list = [...new Set(names)].sort()
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify({ disabled: list }, null, 2)}\n`, 'utf8')
  renameSync(temporary, path)
}

/**
 * Keep only the entries that still describe a paused plugin: still a dependency, still absent from
 * `bundles`. Called before every write so the marker cannot accumulate stale names (reinstalled,
 * removed, or re-enabled from DSH's own side).
 */
export function pruneDisabled(
  names: Iterable<string>,
  dependencies: Readonly<Record<string, string>>,
  bundles: readonly string[],
): ReadonlySet<string> {
  const kept = [...names].filter(name => dependencies[name] !== undefined && !bundles.includes(name))
  return new Set(kept)
}
