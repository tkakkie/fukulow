import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { performance, PerformanceObserver } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { SyncCore } from '../../src/protocol-types.ts'
import { makeMessage } from '../measure-wasm-core.ts'
import { assertTeardown, seedTeardownCore, TEARDOWN_WARMUPS } from '../measure-wasm-teardown.ts'
import { appendRecord, stamp, writeRecord } from './artifacts.ts'
import { cpuSnapshot, recordProcess } from './placement.ts'
import { type Pins, glueFile, wasmDir, wasmFile } from './pins.ts'
import type { Unit } from './plan.ts'

const input = { type: 'organization_unavailable' } as const

async function loadProductionCore(source: string) {
  const web = join(source, 'web')
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('.') && context.parentURL?.startsWith(pathToFileURL(web + '/').href)) {
        const base = resolve(dirname(fileURLToPath(context.parentURL)), specifier)
        for (const extension of ['.ts', '.js']) {
          if (existsSync(base + extension)) return nextResolve(pathToFileURL(base + extension).href, context)
        }
      }
      return nextResolve(specifier, context)
    },
  })
  try {
    const glue = await import(pathToFileURL(join(source, wasmDir, glueFile)).href)
    await glue.default({ module_or_path: readFileSync(join(source, wasmDir, wasmFile)) })
    const bridge = await import(pathToFileURL(join(web, 'src/core-wasm.ts')).href)
    return bridge.createCore as (selfId: string) => SyncCore
  } finally {
    hook.deregister()
  }
}

function trial(createCore: Awaited<ReturnType<typeof loadProductionCore>>, trace: boolean, crossCheck: boolean) {
  const setup = seedTeardownCore(createCore, 1, makeMessage)
  const before = setup.core.get()
  const cpuBefore = trace ? cpuSnapshot('/proc/thread-self') : undefined
  const start = stamp()
  const hrStart = crossCheck ? process.hrtime.bigint() : undefined
  const t0 = performance.now()
  const result = setup.core.step(input)
  const elapsedUs = (performance.now() - t0) * 1000
  const hrElapsedUs = hrStart === undefined ? undefined : Number(process.hrtime.bigint() - hrStart) / 1000
  const end = stamp()
  const cpuAfter = trace ? cpuSnapshot('/proc/thread-self') : undefined
  assertTeardown(setup, input.type, result, before)
  return { start, end, nodePerformanceStartMs: t0, elapsedUs, hrElapsedUs, cpuBefore, cpuAfter }
}

export async function runReceive(out: string, unit: Extract<Unit, { kind: 'receive' }>, pins: Pins) {
  const gc = global.gc
  if (typeof gc !== 'function') throw new Error('Pilot receive requires --expose-gc')
  const release = async () => { gc(); await delay(0); gc(); await delay(0) }
  recordProcess(out, 'client', process.pid, 'receive:start')
  const started = stamp()
  writeRecord(join(out, 'process.json'), {
    pid: process.pid, lane: unit.lane, trace: unit.trace, started, timeOrigin: performance.timeOrigin,
    node: process.version, input, channels: 1, warmups: TEARDOWN_WARMUPS, trials: unit.count, values: 'prod',
  })
  const gcRecords: unknown[] = []
  const observer = unit.trace ? new PerformanceObserver(list => {
    gcRecords.push(...list.getEntries().map(entry => entry.toJSON()))
  }) : undefined
  observer?.observe({ entryTypes: ['gc'] })
  const trials: unknown[] = []
  try {
    const createCore = await loadProductionCore(pins.parentSource)
    await release()
    for (let index = 1 - TEARDOWN_WARMUPS; index <= unit.count; index++) {
      const sample = trial(createCore, unit.trace, unit.trace && index >= 1 && index <= 50)
      trials.push({ index, warmup: index <= 0, ...sample })
      await release()
    }
    recordProcess(out, 'client', process.pid, 'receive:end')
  } finally {
    if (observer) {
      for (const entry of observer.takeRecords()) gcRecords.push(entry.toJSON())
      observer.disconnect()
      for (const record of gcRecords) appendRecord(join(out, 'gc.jsonl'), record)
    }
    for (const record of trials) appendRecord(join(out, 'trials.jsonl'), record)
  }
}
