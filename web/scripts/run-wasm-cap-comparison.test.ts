import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { compareDirectory } from './compare-wasm-cap.ts'
import { startupCaptureConfig } from './first-paint-startup-cells.ts'
import { assertFormalProvenance, assertHostIdle, cExtensionOrder, firstPaintEnv, roundOrder, validateCExtension } from './run-wasm-cap-comparison.ts'
import { withComparisonFixture } from './wasm-cap-comparison.test-fixture.ts'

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

it('runs first paint without startup capture even when the launcher environment sets a startup fault', () => {
  const image = { image: 'fukulow-wasm-cap:P', sha: 'a'.repeat(40), id: 'sha256:' + 'b'.repeat(64) }
  for (const inherited of [{}, { FIRST_PAINT_STARTUP_FAULT: 'hang' }]) {
    const env = { ...inherited, ...firstPaintEnv('/out', image, true) }
    expect('FIRST_PAINT_STARTUP_FAULT' in env && env.FIRST_PAINT_STARTUP_FAULT !== undefined).toBe(false)
    expect(startupCaptureConfig(env)).toBeUndefined()
  }
  expect(() => startupCaptureConfig({ FIRST_PAINT_STARTUP_FAULT: '' })).toThrow('FIRST_PAINT_STARTUP_FAULT must be')
})

it('keeps the registered P/C order when U is omitted from rounds six through nine', () => {
  expect([6, 7, 8, 9].map(cExtensionOrder)).toEqual([
    ['P', 'C'], ['P', 'C'], ['C', 'P'], ['P', 'C'],
  ])
})

it.each([
  { label: 'the round-five report is missing', missing: true, error: 'comparison-round-5.json' },
  { label: 'the registered extension was triggered', extension: true, error: 'extension: false' },
  { label: 'C missed a gate', C: 'MISSED', error: 'C must have no MISSED result' },
  { label: 'P has an extra round', pRounds: [1, 2, 3, 4, 5, 6], error: 'P: expected exactly' },
  { label: 'C is missing a round', cRounds: [1, 2, 3, 4], error: 'C: expected exactly' },
  { label: 'U has five rounds with the wrong IDs', uRounds: [1, 2, 3, 4, 6], error: 'U: expected exactly' },
  { label: 'the C extension output exists', output: true, error: 'Extension output already exists' },
])('refuses the C extension when $label', ({ missing, extension = false, C = 'INCONCLUSIVE',
  pRounds, cRounds, uRounds, output, error }) => {
  const dir = mkdtempSync(join(tmpdir(), 'wasm-cap-extension-'))
  try {
    if (!missing) writeFileSync(join(dir, 'comparison-round-5.json'), JSON.stringify({ extension, C }))
    if (output) writeFileSync(join(dir, 'comparison-c-round-9.json'), '')
    for (const [arm, rounds] of Object.entries({ P: pRounds, C: cRounds, U: uRounds })) {
      for (const round of rounds ?? [1, 2, 3, 4, 5]) mkdirSync(join(dir, 'fp', arm, `round-${round}`), { recursive: true })
    }
    expect(() => validateCExtension(dir)).toThrow(error)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('refuses the C extension when the saved comparison differs from the formal results', () => {
  withComparisonFixture({ receive: {} }, directory => {
    const initial = compareDirectory(directory)
    const report = join(directory, 'comparison-round-5.json')
    writeFileSync(report, JSON.stringify(initial))
    expect(() => validateCExtension(directory)).not.toThrow()

    writeFileSync(report, JSON.stringify({ ...initial, U: 'INCONCLUSIVE' }))
    expect(() => validateCExtension(directory)).toThrow('Round-five comparison differs from the formal results')
  })
})

it('refuses the C extension when there are no formal receive rounds', () => {
  withComparisonFixture({}, directory => {
    const initial = compareDirectory(directory)
    writeFileSync(join(directory, 'comparison-round-5.json'), JSON.stringify(initial))
    expect(() => validateCExtension(directory)).toThrow('C extension requires the five formal receive rounds')
  })
})

it('refuses the C extension when any arm, including the carried-forward U, has a substituted formal round', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wasm-cap-provenance-'))
  try {
    const images = Object.fromEntries((['P', 'C', 'U'] as const).map((arm, index) => [arm, {
      image: `fukulow-wasm-cap:${arm}`, sha: String(index + 1).repeat(40), id: 'sha256:' + String(index + 1).repeat(64),
    }])) as Parameters<typeof assertFormalProvenance>[1]
    const writeRound = (arm: 'P' | 'C' | 'U', number: number, digest: string) => {
      const round = join(dir, 'fp', arm, `round-${number}`)
      mkdirSync(round, { recursive: true })
      writeFileSync(join(round, 'results.json'), JSON.stringify({ imageDigest: digest, sourceSha: images[arm].sha }))
    }
    for (const arm of ['P', 'C', 'U'] as const) for (let number = 1; number <= 5; number++) writeRound(arm, number, images[arm].id)
    expect(() => assertFormalProvenance(dir, images)).not.toThrow()
    writeRound('U', 3, 'sha256:' + 'f'.repeat(64))
    expect(() => assertFormalProvenance(dir, images)).toThrow('First-paint provenance mismatch')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
