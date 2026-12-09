import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import type { Page } from '@playwright/test'
import { initialReads, routePath } from '../../load/startup-1367-diag/browser-reads.ts'
import { channel, org } from '../../load/startup-1367-diag/plan.ts'
import { browserAttempt } from './first-paint-startup-diag-attempt.ts'
import { pageTimings, scriptDocument } from './first-paint-startup-diag-page.ts'

test('root capture confirms the original document after history.replaceState', async () => {
  const path = routePath('root')
  const resolvedPath = routePath('channel')
  const url = new URL('https://localhost/?token=discard')
  let navigation = [{ name: url.href, initiatorType: 'navigation' }]
  const history = { replaceState(_state: null, _title: string, path: string) { url.pathname = path } }
  const page = { evaluate: (callback: () => unknown) => runInNewContext(`(${callback})()`, {
    window: {}, location: url, PerformanceObserver: { supportedEntryTypes: [] },
    performance: { now: () => 10, timeOrigin: 20, getEntriesByType: (type: string) => type === 'navigation' ? navigation : [],
      getEntriesByName: () => [] },
  }) } as unknown as Page
  const failures = (page: Awaited<ReturnType<typeof pageTimings>>, document: { path: string; resolvedPath?: string }) =>
    browserAttempt({ page, hops: [], expected: [], document, failures: [] }).failures

  const initial = await pageTimings(page)
  assert.deepEqual(failures(initial, { path }), [])
  assert.deepEqual(failures(initial, { path, resolvedPath }), ['resolved-route-unconfirmed'])
  history.replaceState(null, '', resolvedPath)
  const timing = await pageTimings(page)
  assert.equal(timing.navigationPath, '/')
  assert.equal(timing.resolvedPath, resolvedPath)
  assert.equal(timing.resources[0].path, '/')
  assert.deepEqual(failures(timing, { path }), [])
  assert.deepEqual(failures(timing, { path, resolvedPath }), [])
  navigation = []
  assert.deepEqual(failures(await pageTimings(page), { path, resolvedPath }), ['document-route-unconfirmed'])
})

test('synthetic page issues independent no-store fetches and waits for every JSON parse', async () => {
  const reads = initialReads('Aprime', 'channel')
  const results: Record<string, object> = {
    account: { account: { id: 'fixture', email: 'm2@a.invalid' }, organizations: [{ organization_id: org }] },
    me: { organization: { organization_id: org }, member: { id: 'fixture' } },
    L: { channel_list: { channels: Array(50).fill({}) }, timeline: null },
    T: { timeline: { channel_id: channel, page: {}, authors: {} } },
  }
  const html = scriptDocument(reads)
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  let finishList: (value: object) => void = () => { throw new Error('List fetch missing') }
  const issued: string[] = []
  const window: { diagnosticReads?: Promise<Array<{ name: string; status: number; shape: boolean; parse: number }>> } = {}
  runInNewContext(script, {
    window, performance, crypto: { randomUUID }, setTimeout,
    async fetch(path: string, options: { cache: string; headers: Record<string, string> }) {
      const read = reads.find(read => read.path === path)
      assert.ok(read)
      assert.equal(options.cache, 'no-store')
      if (read.name === 'L') assert.match(options.headers['x-fukulow-read-id'], /^diag-/)
      issued.push(read.name)
      return { status: 200, json: () => read.name === 'L' ?
        new Promise(resolve => { finishList = resolve }) : Promise.resolve(results[read.name]) }
    },
  })
  assert.deepEqual(issued, ['account', 'me', 'L', 'T'])
  let complete = false
  const result = window.diagnosticReads?.then(values => { complete = true; return values })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(complete, false)
  finishList(results.L)
  const values = await result
  assert.equal(values?.length, 4)
  assert.ok(values?.every(({ status, shape, parse }) => status === 200 && shape && Number.isFinite(parse)))
})
