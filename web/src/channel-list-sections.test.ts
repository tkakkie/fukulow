import { describe, expect, it, vi } from 'vitest'
import {
  createChannelListSections,
  type ChannelListSectionsHost,
  type ChannelListSectionsMutations,
} from './channel-list-sections'
import { sectionGroupKey } from './column-navigation'
import type { SectionGroup } from './sections'
import { row } from './sections-test-helpers'

function makeHarness(overrides: Partial<ChannelListSectionsHost> = {}) {
  let writing = false
  let controlsDisabled = false
  let layoutRevision = 1
  let customGroups: Extract<SectionGroup, { id: string }>[] = [
    { id: 's1', name: '第一', channels: [row('A'), row('B')] },
    { id: 's2', name: '第二', channels: [] },
  ]
  let uuidSeq = 0
  const expandSection = vi.fn()
  const resolvePendingFocus = vi.fn<ChannelListSectionsHost['resolvePendingFocus']>(() => ({
    candidates: [],
    fallback: [],
  }))
  const mutations: { [K in keyof ChannelListSectionsMutations]: ReturnType<typeof vi.fn<ChannelListSectionsMutations[K]>> } = {
    create: vi.fn(async () => ({ ok: true as const, data: { id: 'created', generation: '2' } })),
    rename: vi.fn(async () => ({ ok: true as const, data: undefined })),
    reorder: vi.fn(async () => ({ ok: true as const, data: undefined })),
    moveChannel: vi.fn(async () => ({ ok: true as const, data: undefined })),
    reorderChannels: vi.fn(async () => ({ ok: true as const, data: undefined })),
    delete: vi.fn(async () => ({ ok: true as const, data: undefined })),
  }

  const controller = createChannelListSections({
    getSections: () => mutations,
    getCustomGroups: () => customGroups,
    getWriting: () => writing,
    getControlsDisabled: () => controlsDisabled,
    getLayoutRevision: () => layoutRevision,
    getDialogFocusFallback: () => null,
    resolvePendingFocus,
    expandSection,
    waitTick: () => Promise.resolve(),
    getDoc: () => null,
    randomUUID: () => `uuid-${++uuidSeq}`,
    ...overrides,
  })

  return {
    controller,
    mutations,
    expandSection,
    resolvePendingFocus,
    setWriting(v: boolean) { writing = v },
    setControlsDisabled(v: boolean) { controlsDisabled = v },
    setLayoutRevision(v: number) { layoutRevision = v },
    setCustomGroups(v: Extract<SectionGroup, { id: string }>[]) { customGroups = v },
  }
}

describe('createChannelListSections', () => {
  it('reuses create idempotency ID across same-name retries and rotates it on name change or id conflict/deleted', async () => {
    const h = makeHarness()
    h.controller.openDialog({ kind: 'create' })

    // Retryable failure with same name keeps uuid-1.
    h.mutations.create.mockResolvedValueOnce({ ok: false, kind: 'network' })
    await h.controller.createSection('開発')
    expect(h.mutations.create).toHaveBeenLastCalledWith({ id: 'uuid-1', name: '開発' })
    expect(h.controller.get().dialogError).toContain('更新を確認できませんでした')
    expect(h.controller.get().dialogMode).toEqual({ kind: 'create' })

    h.mutations.create.mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'section_id_conflict' })
    await h.controller.createSection('開発')
    expect(h.mutations.create).toHaveBeenLastCalledWith({ id: 'uuid-1', name: '開発' })

    // section_id_conflict rotated the key to uuid-2.
    h.mutations.create.mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'section_deleted' })
    await h.controller.createSection('開発')
    expect(h.mutations.create).toHaveBeenLastCalledWith({ id: 'uuid-2', name: '開発' })

    // section_deleted rotated the key to uuid-3, and changing the name rotates again to uuid-4.
    h.mutations.create.mockResolvedValueOnce({ ok: true, data: { id: 'uuid-4', generation: '2' } })
    await h.controller.createSection('運用')
    expect(h.mutations.create).toHaveBeenLastCalledWith({ id: 'uuid-4', name: '運用' })
    expect(h.controller.get().dialogMode).toBeNull()
    expect(h.controller.get().dialogError).toBe('')

    h.controller.destroy()
  })

  it('expands a collapsed destination section only when moveChannel succeeds', async () => {
    const h = makeHarness()
    h.controller.openDialog({ kind: 'move', channelId: 'A' })

    h.mutations.moveChannel.mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'channel_archived' })
    await h.controller.moveChannel('A', 's2')
    expect(h.expandSection).not.toHaveBeenCalled()
    expect(h.controller.get().dialogError).toContain('アーカイブ済み')

    h.mutations.moveChannel.mockResolvedValueOnce({ ok: true, data: undefined })
    await h.controller.moveChannel('A', null)
    expect(h.expandSection).toHaveBeenCalledWith(sectionGroupKey(null))
    expect(h.controller.get().dialogMode).toBeNull()

    h.controller.destroy()
  })

  it('surfaces inlineError on reorder failures and ignores out-of-bounds reorders', async () => {
    const h = makeHarness()

    await h.controller.reorderSection('s1', 0, 'up')
    expect(h.mutations.reorder).not.toHaveBeenCalled()

    h.mutations.reorder.mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'section_layout_changed' })
    await h.controller.reorderSection('s2', 1, 'up')
    expect(h.mutations.reorder).toHaveBeenCalledWith({ section_ids: ['s2', 's1'] })
    expect(h.controller.get().inlineError).toContain('別の操作でセクション一覧が更新')

    const channels = [row('A'), row('B')]
    await h.controller.reorderChannel('s1', channels, 1, 'down')
    expect(h.mutations.reorderChannels).not.toHaveBeenCalled()
    expect(h.controller.get().inlineError).toBe('')

    h.mutations.reorderChannels.mockResolvedValueOnce({ ok: false, kind: 'network' })
    await h.controller.reorderChannel('s1', channels, 1, 'up')
    expect(h.mutations.reorderChannels).toHaveBeenCalledWith({ section_id: 's1', channel_ids: ['B', 'A'] })
    expect(h.controller.get().inlineError).toContain('更新を確認できませんでした')

    h.controller.clearInlineError()
    expect(h.controller.get().inlineError).toBe('')
    h.controller.destroy()
  })

  it('ignores openDialog when controlsDisabled and ignores closeDialog while writing', () => {
    const h = makeHarness()
    h.setControlsDisabled(true)
    h.controller.openDialog({ kind: 'create' })
    expect(h.controller.get().dialogMode).toBeNull()

    h.setControlsDisabled(false)
    h.controller.openDialog({ kind: 'create' })
    expect(h.controller.get().dialogMode).toEqual({ kind: 'create' })

    h.setWriting(true)
    h.controller.closeDialog()
    expect(h.controller.get().dialogMode).toEqual({ kind: 'create' })

    h.setWriting(false)
    h.controller.closeDialog()
    expect(h.controller.get().dialogMode).toBeNull()
    h.controller.destroy()
  })

  it.each([
    {
      name: 'section-move (1 tick)',
      expectedTicks: 1,
      trigger: (h: ReturnType<typeof makeHarness>) => h.controller.reorderSection('s2', 1, 'up'),
      customGroupIds: ['s2', 's1'],
      expectedIntent: { kind: 'section-move', sectionId: 's2', direction: 'up' },
    },
    {
      name: 'channel-move-order (1 tick)',
      expectedTicks: 1,
      trigger: (h: ReturnType<typeof makeHarness>) => h.controller.reorderChannel('s1', [row('A'), row('B')], 1, 'up'),
      customGroupIds: ['s1', 's2'],
      expectedIntent: { kind: 'channel-move-order', channelId: 'B', direction: 'up' },
    },
    {
      name: 'channel-move-group (2 ticks)',
      expectedTicks: 2,
      trigger: (h: ReturnType<typeof makeHarness>) => h.controller.moveChannel('A', 's2'),
      customGroupIds: ['s1', 's2'],
      expectedIntent: { kind: 'channel-move-group', channelId: 'A', destinationKey: sectionGroupKey('s2') },
    },
    {
      name: 'section-delete (2 ticks)',
      expectedTicks: 2,
      trigger: (h: ReturnType<typeof makeHarness>) => h.controller.deleteSection('s1'),
      customGroupIds: ['s2'],
      expectedIntent: { kind: 'section-delete', deletedId: 's1', nextSectionIds: ['s2'], prevSectionIds: [] },
    },
  ])('waits the expected ticks and hands intent and layout to resolvePendingFocus for $name', async ({
    expectedTicks,
    trigger,
    customGroupIds,
    expectedIntent,
  }) => {
    const tickResolvers: Array<() => void> = []
    const focus = vi.fn()
    const resolvePendingFocus = vi.fn<ChannelListSectionsHost['resolvePendingFocus']>(() => ({
      candidates: [() => ({ focus })],
      fallback: [],
    }))
    const h = makeHarness({
      waitTick: () => new Promise<void>((resolve) => { tickResolvers.push(resolve) }),
      resolvePendingFocus,
    })

    await trigger(h)
    h.controller.syncPendingFocus({
      layoutRevision: 2,
      writing: false,
      dialogOpen: false,
      customGroupIds,
      otherIsVisible: true,
    })

    for (let i = 0; i < expectedTicks; i++) {
      expect(tickResolvers).toHaveLength(1)
      expect(resolvePendingFocus).not.toHaveBeenCalled()
      expect(focus).not.toHaveBeenCalled()
      tickResolvers.shift()!()
      await Promise.resolve()
    }
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(tickResolvers).toHaveLength(0)
    expect(resolvePendingFocus).toHaveBeenCalledWith(expectedIntent, {
      customGroupIds,
      otherIsVisible: true,
    })
    expect(focus).toHaveBeenCalledTimes(1)
    h.controller.destroy()
  })
})
