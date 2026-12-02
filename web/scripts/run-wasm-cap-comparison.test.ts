import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { assertHostIdle, roundOrder } from './run-wasm-cap-comparison.ts'

it('rejects an occupied host and prints orders with five receive rounds only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wasm-cap-runner-'))
  try {
    const busy = join(dir, 'HOST-BUSY')
    expect(() => assertHostIdle([busy])).not.toThrow()
    writeFileSync(busy, 'a separate run')
    expect(() => assertHostIdle([busy])).toThrow('Host busy')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  expect(roundOrder(1)).toEqual({ firstPaint: ['P', 'C', 'U'], receive: ['P', 'C'] })
  expect(roundOrder(2)).toEqual({ firstPaint: ['C', 'U', 'P'], receive: ['C', 'P'] })
  expect(roundOrder(3)).toEqual({ firstPaint: ['U', 'P', 'C'], receive: ['P', 'C'] })
  expect(roundOrder(6)).toEqual({ firstPaint: ['U', 'P', 'C'], receive: [] })
})
