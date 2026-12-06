import type { Channel } from './api'
import { buildPendingFocusPlan, type PendingFocusIntent } from './channel-list-focus-plan'
import { sectionGroupKey } from './column-navigation'
import type { FocusableTarget } from './focus-management'
import { createPendingFocus, defaultFocusDocument, type FocusDocument } from './pending-focus'
import { reorderList, sectionWriteError } from './section-ui'
import type { SectionGroup, Sections } from './sections'

export type DialogIntent =
  | { kind: 'create' }
  | { kind: 'rename'; sectionId: string; currentName: string }
  | { kind: 'delete'; sectionId: string; sectionName: string }
  | { kind: 'move'; channelId: string }
  | null

type PendingFocusWrite = {
  token: number
  intent: PendingFocusIntent
  phase: 'writing' | 'awaiting-layout' | 'applying'
  baselineLayoutRevision: number
}

export type ChannelListSectionsState = {
  readonly dialogMode: DialogIntent
  readonly dialogError: string
  readonly inlineError: string
  readonly pendingFocusTrigger: number
}

export type ChannelListSectionsMutations = Pick<
  Sections,
  'create' | 'rename' | 'reorder' | 'moveChannel' | 'reorderChannels' | 'delete'
>

export type ChannelListSectionsHost = {
  getSections: () => ChannelListSectionsMutations | undefined
  getCustomGroups: () => readonly Extract<SectionGroup, { id: string }>[]
  getWriting: () => boolean
  getControlsDisabled: () => boolean
  getLayoutRevision: () => number
  getDialogFocusFallback: () => FocusableTarget | null
  getContainerEl: () => Pick<HTMLElement, 'querySelector'> | null
  getChannelListHeading: () => FocusableTarget | null
  expandSection: (key: string) => void
  waitTick: () => Promise<void>
  getDoc?: () => FocusDocument | null
  randomUUID?: () => string
}

export type PendingFocusSyncSnapshot = {
  readonly layoutRevision: number
  readonly writing: boolean
  readonly dialogOpen: boolean
  readonly customGroupIds: readonly string[]
  readonly otherIsVisible: boolean
}

export function findAuthorizedChannel(
  groups: readonly SectionGroup[],
  channelId: string,
): { channel: Channel; sectionId: string | null } | null {
  for (const g of groups) {
    const ch = g.channels.find((c) => c.id === channelId)
    if (ch) return { channel: ch, sectionId: g.id }
  }
  return null
}

/** Coordinates personal-section editing actions for `ChannelList`. */
export function createChannelListSections(host: ChannelListSectionsHost) {
  const getDoc = host.getDoc ?? defaultFocusDocument
  const randomUUID = host.randomUUID ?? (() => crypto.randomUUID())

  let dialogMode: DialogIntent = null
  let dialogError = ''
  let inlineError = ''
  let pendingCreateId = ''
  let pendingCreateName = ''
  let pendingWrite: PendingFocusWrite | null = null
  let pendingFocusTrigger = 0
  let unmounted = false
  let dialogOpener: unknown = null

  const listeners = new Set<() => void>()
  let snapshot: ChannelListSectionsState = {
    dialogMode,
    dialogError,
    inlineError,
    pendingFocusTrigger,
  }

  function emit() {
    snapshot = {
      dialogMode,
      dialogError,
      inlineError,
      pendingFocusTrigger,
    }
    for (const listener of listeners) {
      listener()
    }
  }

  const pendingFocus = createPendingFocus({
    getDoc: host.getDoc,
    cancelOnPointerDown: true,
    requireVisible: true,
    onUserCancel: () => {
      pendingWrite = null
    },
  })

  function clearPendingFocus() {
    pendingWrite = null
    pendingFocus.cancel()
  }

  function startPendingFocus(intent: PendingFocusIntent, extraAllowed?: readonly unknown[]): number {
    const token = pendingFocus.begin(extraAllowed)
    pendingWrite = {
      token,
      intent,
      phase: 'writing',
      baselineLayoutRevision: -1,
    }
    pendingFocusTrigger++
    emit()
    return token
  }

  function armPendingFocusAfterWrite(token: number) {
    if (unmounted || !pendingWrite || pendingWrite.token !== token || !pendingFocus.isActive(token)) return
    if (pendingFocus.hasUserMovedFocus(token)) {
      clearPendingFocus()
      return
    }
    const dialogFocusFallback = host.getDialogFocusFallback()
    if (dialogFocusFallback) pendingFocus.allow(dialogFocusFallback, token)
    pendingWrite.baselineLayoutRevision = host.getLayoutRevision()
    pendingWrite.phase = 'awaiting-layout'
    pendingFocusTrigger++
    emit()
  }

  function openDialog(mode: Exclude<DialogIntent, null>) {
    if (host.getControlsDisabled()) return
    inlineError = ''
    dialogError = ''
    dialogOpener = getDoc()?.activeElement ?? null
    if (mode.kind === 'create') {
      pendingCreateId = randomUUID()
      pendingCreateName = ''
    }
    dialogMode = mode
    emit()
  }

  function closeDialog() {
    if (host.getWriting()) return
    dialogMode = null
    dialogError = ''
    emit()
  }

  function clearDialog() {
    if (dialogMode === null && dialogError === '') return
    dialogMode = null
    dialogError = ''
    emit()
  }

  function clearDialogError() {
    if (dialogError === '') return
    dialogError = ''
    emit()
  }

  function clearInlineError() {
    if (inlineError === '') return
    inlineError = ''
    emit()
  }

  async function createSection(name: string) {
    const sections = host.getSections()
    if (!sections || host.getControlsDisabled()) return
    dialogError = ''
    emit()
    if (!pendingCreateId || (pendingCreateName !== '' && pendingCreateName !== name)) {
      pendingCreateId = randomUUID()
    }
    pendingCreateName = name
    const result = await sections.create({ id: pendingCreateId, name })
    if (!result.ok) {
      if (result.kind === 'http' && (result.error === 'section_id_conflict' || result.error === 'section_deleted')) {
        pendingCreateId = randomUUID()
      }
      dialogError = sectionWriteError(result)
      emit()
      return
    }
    pendingCreateId = ''
    pendingCreateName = ''
    dialogMode = null
    emit()
  }

  async function renameSection(sectionId: string, name: string) {
    const sections = host.getSections()
    if (!sections || host.getControlsDisabled()) return
    dialogError = ''
    emit()
    const result = await sections.rename(sectionId, { name })
    if (!result.ok) {
      dialogError = sectionWriteError(result)
      emit()
      return
    }
    dialogMode = null
    emit()
  }

  async function deleteSection(sectionId: string) {
    const sections = host.getSections()
    if (!sections || host.getControlsDisabled()) return
    dialogError = ''
    const customGroups = host.getCustomGroups()
    const idx = customGroups.findIndex((g) => g.id === sectionId)
    const token = startPendingFocus(
      {
        kind: 'section-delete',
        deletedId: sectionId,
        nextSectionIds: idx >= 0 ? customGroups.slice(idx + 1).map((g) => g.id) : [],
        prevSectionIds: idx >= 0 ? customGroups.slice(0, idx).reverse().map((g) => g.id) : [],
      },
      [dialogOpener, host.getDialogFocusFallback()],
    )
    const result = await sections.delete(sectionId)
    if (unmounted) return
    if (!result.ok) {
      if (pendingWrite?.token === token) clearPendingFocus()
      dialogError = sectionWriteError(result)
      emit()
      return
    }
    armPendingFocusAfterWrite(token)
    dialogMode = null
    emit()
  }

  async function moveChannel(channelId: string, destinationId: string | null) {
    const sections = host.getSections()
    if (!sections || host.getControlsDisabled()) return
    dialogError = ''
    const destinationKey = sectionGroupKey(destinationId)
    const token = startPendingFocus(
      { kind: 'channel-move-group', channelId, destinationKey },
      [dialogOpener, host.getDialogFocusFallback()],
    )
    const result = await sections.moveChannel(channelId, { section_id: destinationId })
    if (unmounted) return
    if (!result.ok) {
      if (pendingWrite?.token === token) clearPendingFocus()
      dialogError = sectionWriteError(result)
      emit()
      return
    }
    host.expandSection(destinationKey)
    armPendingFocusAfterWrite(token)
    dialogMode = null
    emit()
  }

  async function reorderSection(sectionId: string, index: number, direction: 'up' | 'down') {
    const sections = host.getSections()
    if (!sections || host.getControlsDisabled()) return
    inlineError = ''
    emit()
    const next = reorderList(host.getCustomGroups().map((g) => g.id), index, direction)
    if (!next) return
    const token = startPendingFocus({ kind: 'section-move', sectionId, direction })
    const result = await sections.reorder({ section_ids: next })
    if (unmounted) return
    if (!result.ok) {
      if (pendingWrite?.token === token) clearPendingFocus()
      inlineError = sectionWriteError(result)
      emit()
      return
    }
    armPendingFocusAfterWrite(token)
  }

  async function reorderChannel(
    sectionId: string | null,
    groupChannels: readonly Channel[],
    index: number,
    direction: 'up' | 'down',
  ) {
    const sections = host.getSections()
    if (!sections || host.getControlsDisabled()) return
    inlineError = ''
    emit()
    const ids = groupChannels.map((c) => c.id)
    const next = reorderList(ids, index, direction)
    if (!next) return
    const token = startPendingFocus({ kind: 'channel-move-order', channelId: ids[index], direction })
    const result = await sections.reorderChannels({ section_id: sectionId, channel_ids: next })
    if (unmounted) return
    if (!result.ok) {
      if (pendingWrite?.token === token) clearPendingFocus()
      inlineError = sectionWriteError(result)
      emit()
      return
    }
    armPendingFocusAfterWrite(token)
  }

  function syncPendingFocus(state: PendingFocusSyncSnapshot) {
    const p = pendingWrite
    if (!p || p.phase !== 'awaiting-layout' || state.writing || state.dialogOpen) return
    if (!pendingFocus.isActive(p.token)) {
      pendingWrite = null
      return
    }
    if (pendingFocus.hasUserMovedFocus(p.token)) {
      clearPendingFocus()
      return
    }
    if (state.layoutRevision <= p.baselineLayoutRevision) return
    if (p.intent.kind === 'section-delete') {
      const { deletedId } = p.intent
      if (state.customGroupIds.includes(deletedId)) return
    }
    p.phase = 'applying'
    const plan = buildPendingFocusPlan(p.intent, {
      customGroupIds: state.customGroupIds,
      otherIsVisible: state.otherIsVisible,
    })
    const wait = plan.ticks === 2 ? host.waitTick().then(() => host.waitTick()) : host.waitTick()
    void wait.then(() => {
      if (unmounted || pendingWrite !== p) return
      pendingFocus.apply(
        plan.selectors.map((sel) => () => host.getContainerEl()?.querySelector<HTMLElement>(sel)),
        {
          token: p.token,
          fallback: [
            () => host.getChannelListHeading(),
            () => host.getContainerEl()?.querySelector<HTMLElement>('[data-section-heading]'),
            () => host.getContainerEl()?.querySelector<HTMLElement>('.section-channel-list__toolbar button'),
          ],
        },
      )
      if (pendingWrite === p) pendingWrite = null
    })
  }

  function destroy() {
    unmounted = true
    pendingWrite = null
    pendingFocus.destroy()
  }

  return {
    get: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    openDialog,
    closeDialog,
    clearDialog,
    clearDialogError,
    clearInlineError,
    createSection,
    renameSection,
    deleteSection,
    moveChannel,
    reorderSection,
    reorderChannel,
    syncPendingFocus,
    destroy,
  }
}

export type ChannelListSections = ReturnType<typeof createChannelListSections>
