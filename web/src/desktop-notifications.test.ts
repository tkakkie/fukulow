import { afterEach, expect, it, vi } from 'vitest'
import { createDesktopNotifications } from './desktop-notifications'
import { browserNotifications } from './notification-test-helpers'
import { deferred } from './topic-test-helpers'

afterEach(() => vi.unstubAllGlobals())

it('keeps desktop notifications off by default on reload and in a new tab even with browser permission', async () => {
  const browser = browserNotifications()
  const account = createDesktopNotifications()
  account.startSession('page-session')
  expect(account.get()).toBe('off')
  expect(browser.api.requestPermission).not.toHaveBeenCalled()
  await account.setEnabled(true)
  expect(account.get()).toBe('on')
  expect(browser.api.requestPermission).toHaveBeenCalledOnce()
  expect(createDesktopNotifications().get()).toBe('off')
  expect(createDesktopNotifications().get()).toBe('off')
})

it('makes desktop notifications unavailable with denied permission or no API', async () => {
  const browser = browserNotifications('default')
  browser.api.requestPermission.mockImplementationOnce(async () => {
    browser.api.permission = 'denied'
    return 'denied'
  })
  const denied = createDesktopNotifications()
  denied.startSession('page-session')
  await denied.setEnabled(true)
  expect(denied.get()).toBe('unavailable')
  await denied.setEnabled(true)
  expect(browser.api.requestPermission).toHaveBeenCalledOnce()
  vi.stubGlobal('Notification', undefined)
  const unsupported = createDesktopNotifications()
  await unsupported.setEnabled(true)
  expect(unsupported.get()).toBe('unavailable')
})

it('ignores a permission result that resolves after the Account Session ends', async () => {
  const browser = browserNotifications('default')
  const permission = deferred<NotificationPermission>()
  browser.api.requestPermission.mockReturnValueOnce(permission.promise)
  const account = createDesktopNotifications()
  account.startSession('page-session')
  const enabling = account.setEnabled(true)
  expect(account.get()).toBe('requesting')
  account.reset()
  browser.api.permission = 'granted'
  permission.resolve('granted')
  await enabling
  expect(account.get()).toBe('off')
})

it('ignores a late tag mismatch from a retired Account Session', async () => {
  browserNotifications()
  const account = createDesktopNotifications()
  account.startSession('first')
  const acceptsFirst = account.captureSession()
  account.startSession('second')
  await account.setEnabled(true)
  expect(acceptsFirst({ ok: true, data: {}, sessionTag: 'first' })).toBe(false)
  expect(acceptsFirst({ ok: true, data: {}, sessionTag: 'another-session' })).toBe(false)
  expect(account.get()).toBe('on')
})
