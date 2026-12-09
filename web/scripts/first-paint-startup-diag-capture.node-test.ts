import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { CDPSession, Page } from '@playwright/test'
import { label } from '../../load/startup-1367-diag/plan.ts'
import { captureStartupNavigation } from './first-paint-startup-capture.ts'

const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg=='

test('default capture writes original PNG bytes; screenshots-off preserves probes and the nominal close', async t => {
  const output = await mkdtemp(join(tmpdir(), 'startup-shots-unit-'))
  t.after(() => rm(output, { recursive: true, force: true }))
  async function fixture(mode: 'default' | 'off' | 'on') {
    const frame = {}
    const calls: string[] = []
    const bindings = new Map<string, (...args: unknown[]) => void>()
    const page = Object.assign(new EventEmitter(), {
      exposeBinding: async (name: string, callback: (...args: unknown[]) => void) => { bindings.set(name, callback) },
      mainFrame: () => frame,
      addInitScript: async () => { calls.push('init') },
      goto: async () => { bindings.get('__fpStartupSample')?.({ frame }, {
        timeOrigin: performance.timeOrigin + performance.now(), atMs: 20, state: 'timeline', timelineVisibleMs: 20,
      }) },
      close: async () => { calls.push('close') },
    })
    const cdp = Object.assign(new EventEmitter(), { send: async () => { calls.push('screenshot'); return { data } } })
    const begin = performance.now()
    const result = await captureStartupNavigation({
      run: 1, output, screenshotPrefix: mode, page: page as unknown as Page, cdp: cdp as unknown as CDPSession,
      url: 'https://localhost/', appliedProfile: null,
      proxy: { beginNavigation: () => ({ beginTeardown() {}, end: () => ({
        proxyRequests: [], injections: [], transportErrors: [], heldRequests: 0,
      }) }) },
      ...(mode === 'default' ? {} : { diagnostic: { label, screenshots: mode === 'on', observe() {} } }),
    })
    return { result, calls, bindings: [...bindings.keys()], duration: performance.now() - begin }
  }
  const [original, off, on] = await Promise.all([fixture('default'), fixture('off'), fixture('on')])
  assert.deepEqual(off.bindings, original.bindings)
  assert.deepEqual(off.calls, ['init', 'close'])
  assert.deepEqual(original.calls, ['init', 'screenshot', 'screenshot', 'screenshot', 'close'])
  assert.deepEqual(on.calls, original.calls)
  assert.ok(off.duration >= 4900)
  assert.ok(original.duration >= 4900)
  const { screenshots, timeOrigin: _, ...base } = original.result
  const { screenshots: offShots, timeOrigin: __, ...offEvidence } = off.result
  assert.equal(screenshots.length, 3)
  assert.deepEqual(offShots, [])
  assert.deepEqual(offEvidence, base)
  assert.equal((await readdir(output)).length, 6)
  assert.deepEqual(await readFile(join(output, 'default-timeline.png')), Buffer.from(data, 'base64'))
  assert.ok((await readFile(join(output, 'on-timeline.png'))).includes(Buffer.from(label)))
})
