import { errors, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { captureStartupNavigation } from './first-paint-startup-capture.ts'
import { affinityReceiptFile, recordStartupAffinity } from './first-paint-startup-affinity-receipt.ts'
import { startupObservation } from './first-paint-startup-observation.ts'
import { summarizeStartupCriteria, summarizeStartupMatrix } from './first-paint-startup-summary.ts'
import { startupCells, startupCellId, type ScheduleResult } from './first-paint-startup-schedule.ts'
import { prepareStartupFaultCells, primeStartupCache } from './first-paint-startup-cells.ts'

vi.mock('./first-paint-startup-capture.ts', () => ({ captureStartupNavigation: vi.fn() }))

it.each(['assets-ready', 'asset-timeout', 'server-error'])('primes one unscored page in the existing context (%s)', async (outcome) => {
  const url = 'https://localhost:1234/o/a/c/b'
  const page = {
    goto: vi.fn(async () => ({ ok: () => outcome !== 'server-error' })),
    waitForFunction: vi.fn(async () => {
      if (outcome === 'asset-timeout') throw new errors.TimeoutError('The app did not load its assets')
    }),
    close: vi.fn(async () => {}),
  }
  const context = { newPage: vi.fn(async () => page) }
  const prepare = vi.fn(async () => {
    expect(page.goto).not.toHaveBeenCalled()
  })
  await primeStartupCache(context as unknown as BrowserContext, url, prepare)
  expect(context.newPage).toHaveBeenCalledTimes(1)
  expect(prepare).toHaveBeenCalledExactlyOnceWith(page as unknown as Page)
  expect(page.goto).toHaveBeenCalledExactlyOnceWith(url, { waitUntil: 'load', timeout: 20_000 })
  expect(page.waitForFunction).toHaveBeenCalledTimes(outcome === 'server-error' ? 0 : 1)
  expect(page.close).toHaveBeenCalledTimes(1)
})

it('checks affinity after the renderer starts and after capture, outside the scored window', async () => {
  const output = mkdtempSync(join(tmpdir(), 'fp1367-affinity-'))
  try {
    const order: string[] = []
    const context = {
      newPage: async () => { order.push('renderer created'); return {} },
      close: async () => { order.push('context closed') },
    }
    let capturing = false
    vi.mocked(captureStartupNavigation).mockImplementationOnce(async () => {
      order.push('capture started')
      capturing = true
      try {
        await vi.advanceTimersByTimeAsync(5_000)
        throw new Error('capture ended')
      } finally {
        capturing = false
        order.push('capture ended')
      }
    })
    const { cells } = await prepareStartupFaultCells({
      config: { fault: { kind: 'none' }, faultMode: 'first-only', path: '/', profile: 'unthrottled', arm: 'B',
        target: 'startup', mode: '--rehearsal' },
      paths: [{ label: '/', path: '/' }], profiles: [{ label: 'unthrottled', rttMs: null, cdp: null }],
      browser: { newContext: async () => context } as unknown as Browser, contextOptions: {},
      proxy: { origin: 'https://example.test' } as Parameters<typeof prepareStartupFaultCells>[0]['proxy'],
      output, runsPerCell: 1, prime: async () => {},
      preparePage: async () => ({} as Awaited<ReturnType<Parameters<typeof prepareStartupFaultCells>[0]['preparePage']>>),
      verifyAffinity: async (boundary, run) => {
        expect(capturing).toBe(false)
        order.push(`${boundary} ${run}`)
      },
    })
    vi.useFakeTimers()
    await expect(cells[0].navigate(1)).resolves.toMatchObject({ captureError: 'Error: capture ended' })
    expect(order).toEqual(['renderer created', 'page-setup 1', 'capture started', 'capture ended', 'after-capture 1', 'context closed'])
  } finally {
    vi.useRealTimers()
    rmSync(output, { recursive: true, force: true })
  }
})

it('keeps the navigation and C1–C7 summaries identical when writing affinity receipts', async () => {
  const output = mkdtempSync(join(tmpdir(), 'fp1367-score-parity-'))
  try {
    const opts: Parameters<typeof prepareStartupFaultCells>[0] = {
      config: { fault: { kind: 'none' }, faultMode: 'first-only', path: '/', profile: 'unthrottled', arm: 'B',
        target: 'startup', mode: '--rehearsal' },
      paths: [{ label: '/', path: '/' }], profiles: [{ label: 'unthrottled', rttMs: null, cdp: null }],
      browser: { newContext: async () => ({ newPage: async () => ({}), close: async () => {} }) } as unknown as Browser,
      contextOptions: {}, proxy: { origin: 'https://example.test' } as Parameters<typeof prepareStartupFaultCells>[0]['proxy'],
      output, runsPerCell: 1, prime: async () => {},
      preparePage: async () => ({} as Awaited<ReturnType<Parameters<typeof prepareStartupFaultCells>[0]['preparePage']>>),
    }
    const evidence = { run: 1, fcpMs: 15, timelineVisibleMs: 30, reachedTimeline: true, startupPath: 'startup',
      proxyRequests: [], startupRequests: [], screenStates: [], timeOrigin: 100, documentStatus: 200,
      capMs: 20_000, appliedProfile: null, observation: startupObservation('B', 100, [], []),
      injections: [], transportErrors: [], screenshots: [], requests: [], assets: ['js', 'css', 'wasm'].map(ext =>
        ({ path: `/assets/main.${ext}`, transferSize: 0, decodedBodySize: 1 })),
    } as unknown as Awaited<ReturnType<typeof captureStartupNavigation>>
    vi.mocked(captureStartupNavigation).mockResolvedValue(evidence)
    const baseline = await prepareStartupFaultCells(opts)
    const enabled = await prepareStartupFaultCells({
      ...opts,
      verifyAffinity: async (boundary, run) => {
        if (!boundary) throw new Error('Missing capture boundary')
        recordStartupAffinity(output, boundary, run, 42, 'test', [1], false, undefined,
          path => path.endsWith('cgroup.procs') ? '42\n' : path.endsWith('/status') ? 'Cpus_allowed_list: 1\n' : '1\n',
          () => ['42'])
      },
    })
    // The fixture controls request observations so only the receipt setting differs.
    const [before, after] = [await baseline.cells[0].navigate(1), await enabled.cells[0].navigate(1)]
    expect(after).toEqual(before)
    expect(after.validityFailures).toEqual([])
    const scored = (attempt: typeof before) => {
      const matrix = Object.fromEntries(startupCells.map(cell => {
        const endpoints = cell.arm === 'A' ? ['me', 'startup'] : ['me', 'startup?timeline=false', 'initial-timeline']
        const run = { ...attempt, proxyRequests: endpoints.map(endpoint => ({
          path: `/api/v1/orgs/a/${endpoint}`, method: 'GET', startAt: 101, endAt: 103, upstreamMs: 2,
          outcome: 'response', status: 200,
        })) } as ScheduleResult[string]['runs'][number]
        return [startupCellId(cell), { runs: Array(15).fill(run), reports: [], failures: [] }]
      }))
      const summary = summarizeStartupMatrix(matrix, false)
      return { cells: summary.map(cell => cell.criteria), criteria: summarizeStartupCriteria(summary, false) }
    }
    const withReceipts = scored(after)
    expect(withReceipts).toEqual(scored(before))
    for (const criterion of ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7']) {
      expect(withReceipts.criteria['A′'][criterion].MET).toBeGreaterThan(0)
    }
    expect(readFileSync(join(output, affinityReceiptFile), 'utf8').trimEnd().split('\n')).toHaveLength(2)
  } finally {
    vi.mocked(captureStartupNavigation).mockReset()
    rmSync(output, { recursive: true, force: true })
  }
})
