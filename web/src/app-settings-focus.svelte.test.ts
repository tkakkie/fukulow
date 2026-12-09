import { flushSync, mount, tick, unmount } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { accountSecurityAdapter } from './account-security.svelte'
import { createAccountSecurity } from './account-security'
import { channel, fakeNetwork, ok, settle } from './adapter-test-helpers.svelte'
import type { AccountIdentity, Identity } from './api'
import type { AuthState } from './auth'
import type { SessionModel } from './auth.svelte'
import { channelsAdapter } from './channels.svelte'
import type { NavigationBrowser } from './navigation'
import { repliesAdapter } from './replies.svelte'
import { createSession } from './session'
import { installMiniDom, MiniDomEvent } from './svelte-dom-test-helpers'
import { syncAdapter } from './sync.svelte'
import { topicsAdapter } from './topics.svelte'

type FakeAuthController = {
  view: AuthState
  session: SessionModel | null
  organization: Identity | null
  selectedOrganizationId: string
  organizationStatus: 'loading' | 'ready' | 'unavailable' | 'error'
  busy: boolean
  error: string
  members: null
  security: ReturnType<typeof accountSecurityAdapter> | null
  bindNotificationPage: () => void
  load: () => Promise<void>
  selectOrganization: (id: string) => Promise<void>
  submitSetup: () => Promise<boolean>
  submitSignIn: () => Promise<boolean>
  signOut: () => Promise<boolean>
  acceptInvitation: () => Promise<boolean>
  signOutAndContinue: () => Promise<void>
  hasUnsavedChanges: () => boolean
}

let currentAuth: FakeAuthController
let currentHref = '/o/org-1'

vi.mock('./auth.svelte', () => ({
  createAuth: () => currentAuth,
}))

vi.mock('./invite-acceptance', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./invite-acceptance')>()
  return {
    ...actual,
    inviteFromLocation: () => actual.createInviteAcceptance(null),
  }
})

vi.mock('./navigation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./navigation')>()
  return {
    ...actual,
    createNavigation: () => {
      let href = currentHref
      let historyState: unknown = null
      const browser: NavigationBrowser = {
        location: { get href() { return href } } as Location,
        history: {
          get state() { return historyState },
          pushState(s: unknown, _: string, url?: string | URL | null) {
            historyState = s
            href = String(url)
          },
          replaceState(s: unknown, _: string, url?: string | URL | null) {
            historyState = s
            href = String(url)
          },
        } as History,
        addEventListener: () => {},
        removeEventListener: () => {},
      }
      return actual.createNavigation(browser)
    },
  }
})

import App from './App.svelte'

const dom = installMiniDom()

const ORG_SUMMARY = {
  organization_id: 'org-1',
  name: 'Test Org',
  capabilities: {
    can_create_channels: { allowed: true },
    can_deactivate_members: { allowed: true },
    can_invite: { allowed: true },
    can_manage_roles: { allowed: true },
  },
}

const ACCOUNT_IDENTITY: AccountIdentity = {
  account: { id: 'acc-1', email: 'test@example.com' },
  organizations: [ORG_SUMMARY],
}

const ORG_IDENTITY: Identity = {
  member: { id: 'me', name: 'テスト ユーザー', role: 'owner' },
  organization: ORG_SUMMARY,
}

function makeReadySession(): { session: SessionModel; close: () => void } {
  const net = fakeNetwork()
  const historyGeneration = '00000000-0000-4000-8000-000000001260'
  const raw = createSession({ organizationId: 'org-1', selfId: 'me', onEnded: vi.fn(), ...net.options('me') })
  net.socket.onReady()
  net.lists[0]!.resolve(ok({ history_generation: historyGeneration, channels: [channel('c1', 'general')] }))
  net.pages.c1 = ok({ history_generation: historyGeneration, as_of_seq: 0, observed_seq: 0, messages: [], has_more: false })
  net.timelines.c1 = ok({ authors: { identities: [] }, history_generation: historyGeneration, as_of_seq: 0, observed_seq: 0, items: [], has_more: false })
  net.topicLists.c1 = ok({ history_generation: historyGeneration, as_of_seq: 0, observed_seq: 0, topics: [], has_more: false })
  const session: SessionModel = {
    channels: channelsAdapter(raw.channels),
    sync: syncAdapter(raw.sync),
    topics: (id: string) => topicsAdapter(raw.topics, id),
    replies: (id: string) => repliesAdapter(raw.replies, id),
    close: () => raw.close(),
  }
  return { session, close: () => raw.close() }
}

function makeAuth(): FakeAuthController {
  const security = accountSecurityAdapter(
    createAccountSecurity(vi.fn(), {
      putPassword: vi.fn(async () => ok(undefined)),
      revokeOtherSessions: vi.fn(async () => ok(undefined)),
    }),
  )
  const state = $state({
    view: { screen: 'app', identity: ACCOUNT_IDENTITY } as AuthState,
    session: null as SessionModel | null,
    organization: null as Identity | null,
    selectedOrganizationId: 'org-1',
    organizationStatus: 'loading' as 'loading' | 'ready' | 'unavailable' | 'error',
    busy: false,
    error: '',
    security,
  })
  return {
    get view() { return state.view },
    set view(v) { state.view = v },
    get session() { return state.session },
    set session(v) { state.session = v },
    get organization() { return state.organization },
    set organization(v) { state.organization = v },
    get selectedOrganizationId() { return state.selectedOrganizationId },
    set selectedOrganizationId(v) { state.selectedOrganizationId = v },
    get organizationStatus() { return state.organizationStatus },
    set organizationStatus(v) { state.organizationStatus = v },
    get busy() { return state.busy },
    set busy(v) { state.busy = v },
    get error() { return state.error },
    set error(v) { state.error = v },
    members: null,
    get security() { return state.security },
    set security(v) { state.security = v },
    load: vi.fn(async () => {}),
    selectOrganization: vi.fn(async () => {}),
    submitSetup: vi.fn(async () => false),
    submitSignIn: vi.fn(async () => false),
    signOut: vi.fn(async () => false),
    acceptInvitation: vi.fn(async () => false),
    signOutAndContinue: vi.fn(async () => {}),
    hasUnsavedChanges: () => false,
    bindNotificationPage: () => {},
  }
}

async function flushAll() {
  flushSync()
  await tick()
  await settle()
  flushSync()
  await tick()
}

function findSettingsButton(host: ReturnType<typeof dom.doc.createElement>) {
  return host.querySelector('button[aria-label="設定"]')
}

function findCloseSettingsButton(host: ReturnType<typeof dom.doc.createElement>) {
  return host.querySelectorAll('dialog button').find((btn) => btn.textContent?.trim() === '閉じる') ?? null
}

describe('App.svelte settings focus restoration and fallback hand-off (#1260)', () => {
  afterEach(() => {
    dom.win.innerWidth = 1280
    currentHref = '/o/org-1'
  })

  it('captures the invoking 設定 button via click currentTarget even when focus remains on another control', async () => {
    currentHref = '/o/org-1/c/c1'
    currentAuth = makeAuth()
    const { session, close } = makeReadySession()
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(App, { target: host as unknown as Element })

    try {
      await flushAll()

      const skipLink = host.querySelector('a.skip-link')!
      const fallbackSettingsBtn = findSettingsButton(host)!
      expect(skipLink).not.toBeNull()
      expect(fallbackSettingsBtn).not.toBeNull()

      // Keep focus on another control while a pointer click opens Settings from fallback rail
      skipLink.focus()
      expect(dom.doc.activeElement).toBe(skipLink)

      fallbackSettingsBtn.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      await flushAll()
      expect(host.querySelector('dialog')).not.toBeNull()

      // Closing Settings must return focus to the clicked 設定 button, not skipLink
      findCloseSettingsButton(host)!.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      await flushAll()

      expect(host.querySelector('dialog')).toBeNull()
      expect(dom.doc.activeElement).toBe(fallbackSettingsBtn)

      // Mount Workspace and verify the same for Workspace's 設定 button when focus is on the Composer
      currentAuth.organization = ORG_IDENTITY
      currentAuth.session = session
      currentAuth.organizationStatus = 'ready'
      await flushAll()

      const composer = host.querySelector('#main-content textarea')!
      const workspaceSettingsBtn = findSettingsButton(host)!
      expect(composer).not.toBeNull()
      expect(workspaceSettingsBtn).not.toBeNull()

      composer.focus()
      expect(dom.doc.activeElement).toBe(composer)

      workspaceSettingsBtn.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      await flushAll()
      expect(host.querySelector('dialog')).not.toBeNull()

      findCloseSettingsButton(host)!.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      await flushAll()

      expect(host.querySelector('dialog')).toBeNull()
      expect(dom.doc.activeElement).toBe(workspaceSettingsBtn)
    } finally {
      close()
      unmount(instance)
      host.remove()
    }
  })

  it('returns focus to fallback 設定 on close while Workspace is held, then hands off once to Workspace 設定 on mount', async () => {
    currentAuth = makeAuth()
    const { session, close } = makeReadySession()
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(App, { target: host as unknown as Element })

    try {
      await flushAll()

      const fallbackSettingsBtn = findSettingsButton(host)!
      expect(host.querySelector('.app-fallback')).not.toBeNull()
      expect(fallbackSettingsBtn).not.toBeNull()

      // Open and close Settings while Workspace mounting is still held
      fallbackSettingsBtn.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      await flushAll()
      expect(host.querySelector('dialog')).not.toBeNull()

      findCloseSettingsButton(host)!.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      await flushAll()

      expect(host.querySelector('dialog')).toBeNull()
      expect(dom.doc.activeElement).toBe(fallbackSettingsBtn)

      // Release Workspace mounting: focus must move once to Workspace's 設定 button
      currentAuth.organization = ORG_IDENTITY
      currentAuth.session = session
      currentAuth.organizationStatus = 'ready'
      await flushAll()

      const workspaceSettingsBtn = findSettingsButton(host)!
      expect(host.querySelector('.app-fallback')).toBeNull()
      expect(workspaceSettingsBtn).not.toBeNull()
      expect(workspaceSettingsBtn).not.toBe(fallbackSettingsBtn)
      expect(dom.doc.activeElement).toBe(workspaceSettingsBtn)

      // Once handed off, moving focus elsewhere and triggering updates must not steal focus back
      const focusSpy = vi.spyOn(workspaceSettingsBtn, 'focus')
      const skipLink = host.querySelector('a.skip-link')!
      skipLink.focus()
      expect(dom.doc.activeElement).toBe(skipLink)

      currentAuth.busy = true
      await flushAll()
      currentAuth.busy = false
      await flushAll()

      expect(dom.doc.activeElement).toBe(skipLink)
      expect(focusSpy).not.toHaveBeenCalled()
    } finally {
      close()
      unmount(instance)
      host.remove()
    }
  })

  it('restores focus to Workspace 設定 when Workspace mounts while Settings is open and the opener detaches', async () => {
    currentAuth = makeAuth()
    const { session, close } = makeReadySession()
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(App, { target: host as unknown as Element })

    try {
      await flushAll()

      const fallbackSettingsBtn = findSettingsButton(host)!
      fallbackSettingsBtn.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      await flushAll()
      expect(host.querySelector('dialog')).not.toBeNull()

      // Release Workspace mounting while Settings dialog is open (detaches fallbackSettingsBtn)
      currentAuth.organization = ORG_IDENTITY
      currentAuth.session = session
      currentAuth.organizationStatus = 'ready'
      await flushAll()

      expect(fallbackSettingsBtn.isConnected).toBe(false)
      const workspaceSettingsBtn = findSettingsButton(host)!
      expect(workspaceSettingsBtn).not.toBeNull()

      // Close Settings after the original opener detached
      findCloseSettingsButton(host)!.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      await flushAll()

      expect(host.querySelector('dialog')).toBeNull()
      expect(dom.doc.activeElement).toBe(workspaceSettingsBtn)
    } finally {
      close()
      unmount(instance)
      host.remove()
    }
  })

  it('preserves focus on a surviving control through Workspace mounting and subsequent updates', async () => {
    currentAuth = makeAuth()
    const { session, close } = makeReadySession()
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(App, { target: host as unknown as Element })

    try {
      await flushAll()

      const skipLink = host.querySelector('a.skip-link')!
      skipLink.focus()
      expect(dom.doc.activeElement).toBe(skipLink)

      // Mount Workspace while focus is on the surviving skip link
      currentAuth.organization = ORG_IDENTITY
      currentAuth.session = session
      currentAuth.organizationStatus = 'ready'
      await flushAll()

      expect(dom.doc.activeElement).toBe(skipLink)

      // Subsequent reactive updates must never steal focus from the surviving control
      currentAuth.busy = true
      await flushAll()
      currentAuth.error = '一時的なエラー'
      await flushAll()
      currentAuth.busy = false
      currentAuth.error = ''
      await flushAll()

      expect(dom.doc.activeElement).toBe(skipLink)
    } finally {
      close()
      unmount(instance)
      host.remove()
    }
  })

  it('focuses the visible Channel destination instead of the hidden rail 設定 button on phone Channel route (both close and hand-off)', async () => {
    // Path 1: Settings spans fallback -> Workspace mount on phone Channel route
    dom.win.innerWidth = 375
    currentHref = '/o/org-1/c/c1'
    currentAuth = makeAuth()
    const first = makeReadySession()
    const host1 = dom.doc.createElement('div')
    dom.doc.body.appendChild(host1)
    const instance1 = mount(App, { target: host1 as unknown as Element })

    try {
      await flushAll()

      const fallbackBtn = findSettingsButton(host1)!
      fallbackBtn.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      await flushAll()

      currentAuth.organization = ORG_IDENTITY
      currentAuth.session = first.session
      currentAuth.organizationStatus = 'ready'
      await flushAll()

      const workspaceBtn = findSettingsButton(host1)!
      expect(host1.querySelector('.workspace')?.getAttribute('data-mobile-level')).toBe('view')

      findCloseSettingsButton(host1)!.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      await flushAll()

      const composer = host1.querySelector('#main-content textarea')
      expect(composer).not.toBeNull()
      expect(dom.doc.activeElement).not.toBe(workspaceBtn)
      expect(dom.doc.activeElement).not.toBe(dom.doc.body)
      expect(dom.doc.activeElement).toBe(composer)
    } finally {
      first.close()
      unmount(instance1)
      host1.remove()
    }

    // Path 2: fallback -> Workspace hand-off on phone Channel route
    currentAuth = makeAuth()
    const second = makeReadySession()
    const host2 = dom.doc.createElement('div')
    dom.doc.body.appendChild(host2)
    const instance2 = mount(App, { target: host2 as unknown as Element })

    try {
      await flushAll()

      const fallbackBtn = findSettingsButton(host2)!
      fallbackBtn.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      await flushAll()
      findCloseSettingsButton(host2)!.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      await flushAll()
      expect(dom.doc.activeElement).toBe(fallbackBtn)

      currentAuth.organization = ORG_IDENTITY
      currentAuth.session = second.session
      currentAuth.organizationStatus = 'ready'
      await flushAll()

      const workspaceBtn = findSettingsButton(host2)!
      const composer = host2.querySelector('#main-content textarea')
      expect(composer).not.toBeNull()
      expect(dom.doc.activeElement).not.toBe(workspaceBtn)
      expect(dom.doc.activeElement).not.toBe(dom.doc.body)
      expect(dom.doc.activeElement).toBe(composer)
    } finally {
      second.close()
      unmount(instance2)
      host2.remove()
    }
  })

  it('focuses the visible panel heading instead of the hidden rail 設定 button on phone panel route', async () => {
    dom.win.innerWidth = 375
    currentHref = '/o/org-1/c/c1?panel=topics'
    currentAuth = makeAuth()
    const { session, close } = makeReadySession()
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(App, { target: host as unknown as Element })

    try {
      await flushAll()

      const fallbackBtn = findSettingsButton(host)!
      fallbackBtn.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      await flushAll()

      currentAuth.organization = ORG_IDENTITY
      currentAuth.session = session
      currentAuth.organizationStatus = 'ready'
      await flushAll()

      const workspaceBtn = findSettingsButton(host)!
      expect(host.querySelector('.workspace')?.getAttribute('data-mobile-level')).toBe('panel')

      findCloseSettingsButton(host)!.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      await flushAll()

      const panelContent = host.querySelector('#panel-content')!
      expect(panelContent).not.toBeNull()
      expect(dom.doc.activeElement).not.toBe(workspaceBtn)
      expect(dom.doc.activeElement).not.toBe(dom.doc.body)
      expect(panelContent.contains(dom.doc.activeElement)).toBe(true)
    } finally {
      close()
      unmount(instance)
      host.remove()
    }
  })

  it('falls back to the visible destination when Workspace 設定 is connected but hidden via layout (empty getClientRects)', async () => {
    currentHref = '/o/org-1/c/c1'
    currentAuth = makeAuth()
    const { session, close } = makeReadySession()
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(App, { target: host as unknown as Element })

    try {
      currentAuth.organization = ORG_IDENTITY
      currentAuth.session = session
      currentAuth.organizationStatus = 'ready'
      await flushAll()

      const workspaceBtn = findSettingsButton(host)!
      workspaceBtn.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      await flushAll()

      // Simulate CSS display: none on an ancestor hiding the connected button
      vi.spyOn(workspaceBtn, 'getClientRects').mockReturnValue([])

      findCloseSettingsButton(host)!.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      await flushAll()

      const composer = host.querySelector('#main-content textarea')
      expect(composer).not.toBeNull()
      expect(dom.doc.activeElement).not.toBe(workspaceBtn)
      expect(dom.doc.activeElement).toBe(composer)
    } finally {
      close()
      unmount(instance)
      host.remove()
    }
  })
})
