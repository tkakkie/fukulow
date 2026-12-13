/**
 * Pure command palette model (`docs/ui.md` §9): builds, filters and groups loaded
 * チャンネル, トピック and 操作 entries with shortcut hints from `keymap-format.ts`.
 * Never calls server Search or performs I/O.
 */
import { channelMuteLabel, detectPlatform, type KeymapPlatform } from './keymap'
import { formatShortcut } from './keymap-format'

export type PaletteGroupKind = 'channel' | 'topic' | 'action'

export type PaletteCommand =
  | { readonly kind: 'select-channel'; readonly channelId: string }
  | { readonly kind: 'select-topic'; readonly topicId: string }
  | { readonly kind: 'open-saved' }
  | { readonly kind: 'set-channel-mute'; readonly channelId: string; readonly muted: boolean }
  | { readonly kind: 'toggle-panel' }
  | { readonly kind: 'open-shortcuts' }
  | { readonly kind: 'copy-message-link' }
  | { readonly kind: 'quote-message' }
  | { readonly kind: 'nav-prev' }
  | { readonly kind: 'nav-next' }
  | { readonly kind: 'nav-prev-unread' }
  | { readonly kind: 'nav-next-unread' }
  | { readonly kind: 'jump-first-unread' }

export type PaletteItem = {
  readonly id: string
  readonly group: PaletteGroupKind
  readonly label: string
  readonly detail?: string
  readonly shortcut?: string
  readonly unread?: boolean
  readonly keywords?: readonly string[]
  readonly command: PaletteCommand
}

export type PaletteGroup = {
  readonly kind: PaletteGroupKind
  readonly title: string
  readonly items: readonly PaletteItem[]
}

export type PaletteChannelInput = {
  readonly id: string
  readonly name: string
  readonly isDm?: boolean
  readonly unread?: boolean
}

export type PaletteTopicInput = {
  readonly topicId: string
  readonly name: string
  readonly channelName?: string
  readonly unread?: boolean
}

export type PaletteActionAvailability = {
  readonly channelMute?: { readonly channelId: string; readonly muted: boolean }
  readonly openSaved?: boolean
  readonly togglePanel: boolean
  readonly copyMessageLink?: boolean
  readonly quoteMessage?: boolean
  readonly navPrev: boolean
  readonly navNext: boolean
  readonly navPrevUnread: boolean
  readonly navNextUnread: boolean
  readonly jumpFirstUnread?: boolean
}

export type PaletteSourceInput = {
  readonly channels: readonly PaletteChannelInput[]
  readonly topics: readonly PaletteTopicInput[]
  readonly panelOpen: boolean
  readonly availability: PaletteActionAvailability
  readonly platform?: KeymapPlatform
}

const GROUP_TITLES: Readonly<Record<PaletteGroupKind, string>> = {
  channel: 'チャンネル',
  topic: 'トピック',
  action: '操作',
}

const GROUP_ORDER: readonly PaletteGroupKind[] = ['channel', 'topic', 'action']

/** Builds all palette entries from already-loaded Channels, Topics and available §9 actions. */
export function buildPaletteItems(input: PaletteSourceInput): PaletteItem[] {
  const platform = input.platform ?? detectPlatform()
  const items: PaletteItem[] = []

  for (const ch of input.channels) {
    items.push({
      id: `channel:${ch.id}`,
      group: 'channel',
      label: ch.isDm ? ch.name : `# ${ch.name}`,
      detail: ch.unread ? '未読' : undefined,
      unread: ch.unread,
      keywords: [ch.name, ch.isDm ? 'ダイレクトメッセージ' : 'チャンネル'],
      command: { kind: 'select-channel', channelId: ch.id },
    })
  }

  for (const topic of input.topics) {
    const label = topic.name || 'トピック'
    items.push({
      id: `topic:${topic.topicId}`,
      group: 'topic',
      label,
      detail: topic.channelName ? `# ${topic.channelName}` : undefined,
      unread: topic.unread,
      keywords: [label, topic.channelName ?? '', 'トピック'],
      command: { kind: 'select-topic', topicId: topic.topicId },
    })
  }

  const channelMute = input.availability.channelMute
  if (channelMute) {
    items.push({
      id: `action:channel-mute:${channelMute.channelId}:${channelMute.muted}`,
      group: 'action',
      label: channelMuteLabel(channelMute.muted),
      command: { kind: 'set-channel-mute', channelId: channelMute.channelId, muted: !channelMute.muted },
    })
  }

  if (input.availability.openSaved) {
    items.push({
      id: 'action:open-saved',
      group: 'action',
      label: '保存済みを開く',
      keywords: ['保存済み', '保存', 'saved'],
      command: { kind: 'open-saved' },
    })
  }

  if (input.availability.togglePanel) {
    items.push({
      id: 'action:toggle-panel',
      group: 'action',
      label: input.panelOpen ? 'パネルを閉じる' : 'パネルを開く',
      shortcut: formatShortcut('toggle-panel', platform),
      keywords: ['パネル', '右パネル', 'panel'],
      command: { kind: 'toggle-panel' },
    })
  }

  if (input.availability.copyMessageLink) {
    items.push({
      id: 'action:copy-message-link',
      group: 'action',
      label: 'メッセージのリンクをコピー',
      shortcut: formatShortcut('message-copy-link', platform),
      keywords: ['リンク', 'コピー', 'メッセージ', 'url', 'link', 'copy'],
      command: { kind: 'copy-message-link' },
    })
  }

  if (input.availability.quoteMessage) {
    items.push({
      id: 'action:quote-message',
      group: 'action',
      label: 'メッセージを引用',
      shortcut: formatShortcut('message-quote', platform),
      keywords: ['引用', 'メッセージ', 'quote'],
      command: { kind: 'quote-message' },
    })
  }

  items.push({
    id: 'action:open-shortcuts',
    group: 'action',
    label: 'ショートカット一覧を開く',
    shortcut: formatShortcut('open-shortcuts', platform),
    keywords: ['ショートカット', 'キーボード', 'shortcuts', 'help'],
    command: { kind: 'open-shortcuts' },
  })

  if (input.availability.navPrev) {
    items.push({
      id: 'action:nav-prev',
      group: 'action',
      label: '前のチャンネル・トピックへ移動',
      shortcut: formatShortcut('nav-prev', platform),
      keywords: ['前', '移動', 'チャンネル', 'トピック'],
      command: { kind: 'nav-prev' },
    })
  }

  if (input.availability.navNext) {
    items.push({
      id: 'action:nav-next',
      group: 'action',
      label: '次のチャンネル・トピックへ移動',
      shortcut: formatShortcut('nav-next', platform),
      keywords: ['次', '移動', 'チャンネル', 'トピック'],
      command: { kind: 'nav-next' },
    })
  }

  if (input.availability.navPrevUnread) {
    items.push({
      id: 'action:nav-prev-unread',
      group: 'action',
      label: '前の未読へ移動',
      shortcut: formatShortcut('nav-prev-unread', platform),
      keywords: ['前', '未読', 'unread'],
      command: { kind: 'nav-prev-unread' },
    })
  }

  if (input.availability.navNextUnread) {
    items.push({
      id: 'action:nav-next-unread',
      group: 'action',
      label: '次の未読へ移動',
      shortcut: formatShortcut('nav-next-unread', platform),
      keywords: ['次', '未読', 'unread'],
      command: { kind: 'nav-next-unread' },
    })
  }

  if (input.availability.jumpFirstUnread) {
    items.push({
      id: 'action:jump-first-unread',
      group: 'action',
      label: '最初の未読へ移動',
      keywords: ['最初', '未読', '移動', 'unread', 'first'],
      command: { kind: 'jump-first-unread' },
    })
  }

  return items
}

function itemMatchesTokens(item: PaletteItem, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true
  const haystack = [
    item.label,
    item.detail ?? '',
    item.shortcut ?? '',
    ...(item.keywords ?? []),
  ]
    .join(' ')
    .toLowerCase()
  return tokens.every((token) => haystack.includes(token))
}

/** Filters items by whitespace-separated query tokens and groups them as チャンネル / トピック / 操作. */
export function filterAndGroupPaletteItems(
  items: readonly PaletteItem[],
  query: string,
): { readonly groups: readonly PaletteGroup[]; readonly flat: readonly PaletteItem[] } {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0)

  const filtered = tokens.length === 0 ? items : items.filter((item) => itemMatchesTokens(item, tokens))

  const groups: PaletteGroup[] = []
  const flat: PaletteItem[] = []
  for (const kind of GROUP_ORDER) {
    const groupItems = filtered.filter((item) => item.group === kind)
    if (groupItems.length === 0) continue
    groups.push({ kind, title: GROUP_TITLES[kind], items: groupItems })
    flat.push(...groupItems)
  }

  return { groups, flat }
}

/**
 * Resolves the active listbox option by stable ID across live list updates.
 * Returns `null` when `activeId` is absent or was removed from `flat` so live updates
 * never silently retarget Enter to an unrelated option.
 */
export function resolveActivePaletteItem(
  flat: readonly PaletteItem[],
  activeId: string | null,
): PaletteItem | null {
  if (activeId === null || flat.length === 0) return null
  return flat.find((item) => item.id === activeId) ?? null
}

/** Steps the active listbox option ID with wrap-around, selecting the first or last option when none is active. */
export function stepPaletteActiveId(
  flat: readonly PaletteItem[],
  activeId: string | null,
  direction: 'next' | 'prev',
): string | null {
  if (flat.length === 0) return null
  const foundIndex = activeId !== null ? flat.findIndex((item) => item.id === activeId) : -1
  if (foundIndex === -1) {
    return direction === 'next' ? flat[0].id : flat[flat.length - 1].id
  }
  const nextIndex = direction === 'next'
    ? (foundIndex + 1) % flat.length
    : (foundIndex - 1 + flat.length) % flat.length
  return flat[nextIndex].id
}
