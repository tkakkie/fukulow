import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { summarizeSamples } from './measure-stats.ts'

it('feeds only canonical UUIDs to production values throughout a harness smoke run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wasm-core-prod-'))
  const script = fileURLToPath(new URL('./measure-wasm-core.ts', import.meta.url))
  const prodValues = new URL('../src/core-values.ts', import.meta.url).href
  const testValues = new URL('./core-test-values.ts', import.meta.url).href
  // Wrap the real production module in the child process to check both wasm variants at their shared input boundary.
  const wrapper = `
    import { createValues as productionValues } from ${JSON.stringify(`${prodValues}?identity`)}
    const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
    const idFields = /^(?:id|channel|selfId|sender|reply_to|generation|history_generation)$|_id$|Id$/
    function checkId(id, field) {
      if (!uuid.test(id)) throw new Error('Non-canonical UUID in ' + field + ': ' + id)
    }
    function checkInput(input) {
      for (const [key, value] of Object.entries(input)) {
        if (typeof value === 'string' && idFields.test(key)) checkId(value, key)
        else if (value && typeof value === 'object') checkInput(value)
      }
    }
    export function createValues() {
      const values = productionValues()
      return {
        ...values,
        coreId(id) { checkId(id, 'coreId'); return values.coreId(id) },
        coreInput(input) { checkInput(input); return values.coreInput(input) },
      }
    }
  `
  const preload = `
    import { registerHooks } from 'node:module'
    registerHooks({ load(url, context, nextLoad) {
      if (url === ${JSON.stringify(testValues)}) throw new Error('Test values loaded in prod mode')
      if (url === ${JSON.stringify(prodValues)}) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(wrapper)} }
      return nextLoad(url, context)
    } })
  `
  try {
    await promisify(execFile)(process.execPath, [
      '--expose-gc', '--import', `data:text/javascript,${encodeURIComponent(preload)}`,
      script, '--smoke', '--values', 'prod', '--out', dir,
    ], { timeout: 100_000 })
    const records = readFileSync(join(dir, 'round-1-wasm.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    expect(records[0]).toMatchObject({ type: 'meta', smoke: true })
    expect(records.at(-1)).toMatchObject({ type: 'g3_integrity', passed: true })
    expect(new Set(records.map((record) => record.values))).toEqual(new Set(['prod']))
    const teardown = records.filter(record => record.type === 'teardown')
    expect(teardown.map(({ subCase, channelsCount }) => [subCase, channelsCount])).toEqual([
      ['stop', 1], ['stop', 8], ['stop', 16],
      ['organization_unavailable', 1], ['organization_unavailable', 8], ['organization_unavailable', 16],
    ])
    for (const cell of teardown) {
      expect(cell).toMatchObject({ arm: 'W', round: 1, core: 'wasm', unit: 'us', warmups: 30, repetitions: 100 })
      expect(cell.samples).toHaveLength(100)
      expect(cell.samples.every((sample: number) => Number.isFinite(sample) && sample > 0)).toBe(true)
      expect(cell).toMatchObject(summarizeSamples(cell.samples))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 110_000)

it('rejects an unknown --values mode before measuring', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wasm-core-values-'))
  const script = fileURLToPath(new URL('./measure-wasm-core.ts', import.meta.url))
  try {
    await expect(promisify(execFile)(process.execPath, ['--expose-gc', script, '--core', 'wasm', '--values', 'other', '--out', dir]))
      .rejects.toMatchObject({ stderr: expect.stringMatching(/--values must be prod or test/) })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
