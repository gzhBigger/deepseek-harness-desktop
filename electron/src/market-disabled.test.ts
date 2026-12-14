/**
 * The disabled marker is bookkeeping, not runtime truth: every case here is about staying useful when
 * the file is wrong (corrupt, stale, hand-edited) instead of trusting it blindly.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { disabledMarkerPath, pruneDisabled, readDisabledNames, writeDisabledNames } from './market-disabled.ts'

test('a profile that never disabled anything has no marker and reads empty', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-disabled-'))
  try {
    assert.equal(readDisabledNames(dir).size, 0)
    assert.equal(disabledMarkerPath(dir), join(dir, '.market', 'disabled.json'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('names round-trip through the marker, deduplicated and sorted, with the directory created on demand', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-disabled-'))
  try {
    writeDisabledNames(dir, ['dsh-ops', 'dsh-git-panel', 'dsh-ops'])
    assert.deepEqual([...readDisabledNames(dir)], ['dsh-git-panel', 'dsh-ops'])
    writeDisabledNames(dir, [])
    assert.equal(readDisabledNames(dir).size, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a corrupt or hand-edited marker degrades to empty instead of throwing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-disabled-'))
  try {
    mkdirSync(join(dir, '.market'), { recursive: true })
    writeFileSync(join(dir, '.market', 'disabled.json'), '{ not json', 'utf8')
    assert.equal(readDisabledNames(dir).size, 0)
    writeFileSync(join(dir, '.market', 'disabled.json'), JSON.stringify({ disabled: ['dsh-ops', 7] }), 'utf8')
    assert.deepEqual([...readDisabledNames(dir)], ['dsh-ops'])
    writeFileSync(join(dir, '.market', 'disabled.json'), JSON.stringify(['dsh-ops']), 'utf8')
    assert.equal(readDisabledNames(dir).size, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pruning drops names that were removed, re-enabled or never dependencies', () => {
  const kept = pruneDisabled(['gone', 'back', 'paused'], { back: '^1.0.0', paused: '^1.0.0' }, ['back'])
  assert.deepEqual([...kept], ['paused'])
})
