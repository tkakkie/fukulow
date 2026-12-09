import { errors, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { captureStartupNavigation } from './first-paint-startup-capture.ts'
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
      verifyAffinity: async () => { expect(capturing).toBe(false); order.push('checked') },
    })
    vi.useFakeTimers()
    await expect(cells[0].navigate(1)).resolves.toMatchObject({ captureError: 'Error: capture ended' })
    expect(order).toEqual(['renderer created', 'checked', 'capture started', 'capture ended', 'checked', 'context closed'])
  } finally {
    vi.useRealTimers()
    rmSync(output, { recursive: true, force: true })
  }
})
