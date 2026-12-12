import type { Result } from './api'

export type NotificationIds = {
  sessionId: string
  organizationId: string
  channelId: string
  messageId: string
}

const titles = {
  dm: '新しいダイレクトメッセージがあります',
  channel: '新しいメンションがあります',
}

/** Browser effects owned by the page's Account Session. */
export function createDesktopNotifications() {
  let accountSession: { tag: string } | undefined
  let sessionId: string | undefined
  let epoch = 0
  let requesting = false
  const listeners = new Set<() => void>()
  const publish = () => listeners.forEach(listener => listener())
  const browser = () => typeof Notification === 'function' && typeof Notification.requestPermission === 'function'
    ? Notification : undefined

  function get() {
    const api = browser()
    if (!api || api.permission === 'denied') return 'unavailable'
    if (requesting) return 'requesting'
    return sessionId && api.permission === 'granted' ? 'on' : 'off'
  }

  function reset() {
    epoch++
    sessionId = undefined
    requesting = false
    publish()
  }

  return {
    get,
    enabled: () => sessionId !== undefined && browser()?.permission === 'granted',
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    async setEnabled(enabled: boolean) {
      if (!enabled) { reset(); return }
      const api = browser()
      if (!accountSession || !api || get() !== 'off') return
      const mine = ++epoch
      requesting = true
      publish()
      try {
        if (await api.requestPermission() === 'granted' && mine === epoch) sessionId = crypto.randomUUID()
      } catch { /* Permission can be unavailable in the browser context. */ }
      if (mine === epoch) {
        requesting = false
        publish()
      }
    },
    reset,
    startSession(tag: string | undefined) {
      accountSession = tag ? { tag } : undefined
      reset()
    },
    captureSession() {
      const issued = accountSession
      return (result: Result<unknown>) => {
        if (!issued || issued !== accountSession) return false
        if ((result.ok || result.sessionTag !== undefined) && result.sessionTag !== issued.tag) {
          accountSession = undefined
          reset()
          return false
        }
        return true
      }
    },
    bindPage() {
      window.addEventListener('pagehide', reset)
      return () => { window.removeEventListener('pagehide', reset); reset() }
    },
    show(kind: keyof typeof titles, ids: Omit<NotificationIds, 'sessionId'>, seq: number,
      open: () => void, forget: () => void) {
      const api = browser()
      if (!api || !sessionId || api.permission !== 'granted' || document.visibilityState !== 'hidden') return
      const data = { ...ids, sessionId }
      let notification: Notification
      try {
        notification = new api(titles[kind], { tag: JSON.stringify([ids.organizationId, ids.channelId, seq]), data })
      } catch { return }
      let active = true
      const forgetOnce = () => {
        if (!active) return
        active = false
        forget()
      }
      notification.onclose = forgetOnce
      notification.onerror = forgetOnce
      notification.onclick = () => {
        window.focus()
        const hint = notification.data as Partial<NotificationIds> | undefined
        if (active && hint?.sessionId === sessionId && hint?.sessionId === data.sessionId &&
          hint.organizationId === ids.organizationId && hint.channelId === ids.channelId && hint.messageId === ids.messageId) open()
        forgetOnce()
        notification.close()
      }
      return () => { forgetOnce(); notification.close() }
    },
  }
}

export type DesktopNotifications = ReturnType<typeof createDesktopNotifications>
