import { errors, type BrowserContext, type Page } from '@playwright/test'
import { expect, it, vi } from 'vitest'
import { primeStartupCache } from './first-paint-startup-cells.ts'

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
