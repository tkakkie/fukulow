import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { appendRecord, writeRecord } from '../web/scripts/wasm-cap-pilot/artifacts.ts'
import { writeCoverage } from '../web/scripts/wasm-cap-pilot/coverage.ts'
import { cells } from '../web/scripts/wasm-cap-pilot/plan.ts'

test('paint coverage reports capture defects and marks the timed-out main run ineligible', t => {
  const out = mkdtempSync(join(tmpdir(), 'pilot-coverage-'))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  const attempt = 'paint-1-attempt-1'
  const unit = '1-X'
  const dir = join(out, attempt, unit)
  mkdirSync(dir, { recursive: true })
  writeRecord(join(dir, 'job.json'), { unit: { kind: 'paint', lane: 'X', count: 1, traceOrder: ['trace', 'control'] } })

  const navigations = join(dir, 'navigations.jsonl')
  const cacheEvidence = join(dir, 'cache.jsonl')
  const metrics = { timelineVisibleMs: 10, timelinePaintedMs: 12, wasmInitMs: 8 }
  for (const [index, [path, network]] of cells.entries()) {
    for (const cache of ['cold', 'warm']) {
      const row = { path, network, cache, treatment: 'main' }
      if (index === 0 && cache === 'cold') {
        appendRecord(navigations, { ...row, timeout: 'Navigation timed out' })
      } else if (index === 0) {
        appendRecord(navigations, { ...row, metrics: { ...metrics, wasmInitMs: undefined } })
      } else {
        appendRecord(navigations, { ...row, metrics })
      }
    }
    appendRecord(cacheEvidence, { ok: index !== 0 })
  }
  for (const cache of ['cold', 'warm']) {
    const row = { path: '/', network: 'unthrottled', cache, metrics }
    appendRecord(navigations, { ...row, treatment: 'trace', trace: { file: `${cache}.trace.json`, dataLoss: cache === 'warm' } })
    appendRecord(navigations, { ...row, treatment: 'control' })
  }

  writeCoverage(out, [attempt])
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'coverage.json'), 'utf8')), [{
    attempt, unit, main: 8, expectedMain: 8, timedOut: 1, missingWasmInit: 2, cachePairs: 4, cacheDefects: 1,
    traced: 2, controls: 2, expectedTraced: 2, completeTraces: 1,
    eligibility: { ok: false, failures: ['Result 1: /|unthrottled|cold: raw run 1 has invalid capture data'] },
  }])
})
