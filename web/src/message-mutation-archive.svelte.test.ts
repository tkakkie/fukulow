import { mount, unmount } from 'svelte'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import type { Result } from './api'
import { messageDeleteAdapter } from './message-delete.svelte'
import { messageEditAdapter } from './message-edit.svelte'
import { createSession } from './session'
import { buttonsByText, installMiniDom } from './svelte-dom-test-helpers'
import { createTopicWorkspaceNavigation, createTopicWorkspaceSession, HISTORY_GENERATION, topicWorkspaceOrganization } from './topic-workspace-test-helpers'
import { deferred } from './unread-test-helpers'
import Workspace from './Workspace.svelte'

const dom = installMiniDom({
  observers: true,
  initialScrollHeight: 600,
  initialClientHeight: 600,
  zeroRect: true,
  stopBubbleAtDocument: true,
  invokeDelegatedProp: true,
  allowDetachedFocus: true,
  dispatchFocusIn: false,
  clickSubmit: 'always',
})

beforeEach(() => { vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible' })) })
afterEach(() => { vi.unstubAllGlobals() })

it('blocks Edit Save and Delete Confirm while the open Channel archive state is pending', async () => {
  const host = dom.doc.createElement('div')
  dom.doc.body.appendChild(host)
  const net = fakeNetwork()
  const message = { ...record(1, 'a'), sender: 'me' }
  const currentChannel = channel('a', 'General')
  net.pages.a = ok({
    as_of_seq: 1, observed_seq: 1, has_more: false,
    history_generation: HISTORY_GENERATION,
    messages: [message],
  })
  const options = net.options('me')
  const openChannel = deferred<Result<typeof currentChannel>>()
  const getChannel = vi.fn(() => openChannel.promise)
  const unavailable = { ok: false, kind: 'http', status: 503 } as const
  const editApi = vi.fn(async () => unavailable)
  const deleteApi = vi.fn(async () => unavailable)
  const rawSession = createSession({
    ...options,
    selfId: 'me', organizationId: 'org-1', onEnded: () => {},
    channelsApi: { ...options.channelsApi!, getChannel },
    messageWritesEnabled: true, editMessageApi: editApi, deleteMessageApi: deleteApi,
  })
  const session = {
    ...createTopicWorkspaceSession(rawSession),
    messageEdit: messageEditAdapter(rawSession.messageEdit),
    messageDelete: messageDeleteAdapter(rawSession.messageDelete),
  }
  net.socket.onReady()
  net.lists[0].resolve(ok({ channels: [currentChannel], history_generation: HISTORY_GENERATION }))
  await settle()
  const { navigation } = createTopicWorkspaceNavigation('/o/org-1/c/a', () => 1280)
  const inst = mount(Workspace, {
    target: host as unknown as HTMLElement,
    props: { session, organization: topicWorkspaceOrganization(), selectedOrganizationId: 'org-1', navigation },
  })
  try {
    await settle()
    net.subscribed('a', 1)
    await settle()
    expect(rawSession.messageEdit.start('a', message)).toBe('started')
    rawSession.messageEdit.setDraft('keep my draft')
    rawSession.messageDelete.open('a', message, 'Alice')
    await settle()
    const save = () => buttonsByText(host, '保存')[0]
    const confirm = () => buttonsByText(host.querySelector('dialog[open]')!, '削除')[0]
    expect(save()?.hasAttribute('disabled')).toBe(false)
    expect(confirm()?.hasAttribute('disabled')).toBe(false)

    const refresh = rawSession.channels.load()
    await settle()
    net.lists.at(-1)!.resolve(ok({ channels: [], history_generation: HISTORY_GENERATION }))
    await refresh
    await settle()
    expect(rawSession.channels.get()).toMatchObject({ openChannelPending: true, openChannel: currentChannel })
    await vi.waitFor(() => expect(getChannel).toHaveBeenCalled())
    expect.soft(save()?.hasAttribute('disabled'), 'Save button').toBe(true)
    expect.soft(confirm()?.hasAttribute('disabled'), 'Delete confirmation button').toBe(true)
    expect(await rawSession.messageEdit.save()).toBe(false)
    expect(await rawSession.messageDelete.confirm()).toEqual({ ok: false })
    expect.soft(editApi, 'Edit submission guard').not.toHaveBeenCalled()
    expect.soft(deleteApi, 'Delete submission guard').not.toHaveBeenCalled()
    expect(rawSession.messageEdit.get()?.draft).toBe('keep my draft')
    expect(rawSession.messageDelete.get()?.messageId).toBe(message.id)

    openChannel.resolve(ok(currentChannel))
    await settle()
    expect(rawSession.channels.get().openChannelPending).toBe(false)
    expect(save()?.hasAttribute('disabled')).toBe(false)
    expect(confirm()?.hasAttribute('disabled')).toBe(false)
  } finally {
    unmount(inst)
    rawSession.close()
    host.remove()
  }
})
