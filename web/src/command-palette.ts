/**
 * Pure command palette model (`docs/ui.md` §9): builds, filters and groups loaded
 * チャンネル, トピック and 操作 entries with shortcut hints from `keymap.ts`.
 * Never calls server Search or performs I/O.
 */
import { detectPlatform, formatShortcut, type KeymapPlatform } from './keymap'

export type PaletteGroupKind = 'channel' | 'topic' | 'action'

export type PaletteCommand =
  | { readonly kind: 'select-channel'; readonly channelId: string }
  | { readonly kind: 'select-topic'; readonly topicId: string }
  | { readonly kind: 'toggle-panel' }
  | { readonly kind: 'open-shortcuts' }
  | { readonly kind: 'nav-prev' }
  | { readonly kind: 'nav-next' }
  | { readonly kind: 'nav-prev-unread' }
  | { readonly kind: 'nav-next-unread' }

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

export type PaletteSourceInput = {
  readonly channels: readonly PaletteChannelInput[]
  readonly topics: readonly PaletteTopicInput[]
  readonly canTogglePanel: boolean
  readonly panelOpen: boolean
  readonly platform?: KeymapPlatform
}

const GROUP_TITLES: Readonly<Record<PaletteGroupKind, string>> = {
  channel: 'チャンネル',
  topic: 'トピック',
  action: '操作',
}

const GROUP_ORDER: readonly PaletteGroupKind[] = ['channel', 'topic', 'action']

/** Builds all palette entries from already-loaded Channels, Topics and §9 actions. */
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

  if (input.canTogglePanel) {
    items.push({
      id: 'action:toggle-panel',
      group: 'action',
      label: input.panelOpen ? 'パネルを閉じる' : 'パネルを開く',
      shortcut: formatShortcut('toggle-panel', platform),
      keywords: ['パネル', '右パネル', 'panel'],
      command: { kind: 'toggle-panel' },
    })
  }

  items.push(
    {
      id: 'action:open-shortcuts',
      group: 'action',
      label: 'ショートカット一覧を開く',
      shortcut: formatShortcut('open-shortcuts', platform),
      keywords: ['ショートカット', 'キーボード', 'shortcuts', 'help'],
      command: { kind: 'open-shortcuts' },
    },
    {
      id: 'action:nav-prev',
      group: 'action',
      label: '前のチャンネル・トピックへ移動',
      shortcut: formatShortcut('nav-prev', platform),
      keywords: ['前', '移動', 'チャンネル', 'トピック'],
      command: { kind: 'nav-prev' },
    },
    {
      id: 'action:nav-next',
      group: 'action',
      label: '次のチャンネル・トピックへ移動',
      shortcut: formatShortcut('nav-next', platform),
      keywords: ['次', '移動', 'チャンネル', 'トピック'],
      command: { kind: 'nav-next' },
    },
    {
      id: 'action:nav-prev-unread',
      group: 'action',
      label: '前の未読へ移動',
      shortcut: formatShortcut('nav-prev-unread', platform),
      keywords: ['前', '未読', 'unread'],
      command: { kind: 'nav-prev-unread' },
    },
    {
      id: 'action:nav-next-unread',
      group: 'action',
      label: '次の未読へ移動',
      shortcut: formatShortcut('nav-next-unread', platform),
      keywords: ['次', '未読', 'unread'],
      command: { kind: 'nav-next-unread' },
    },
  )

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

/** Steps the active listbox option index with wrap-around. */
export function stepPaletteIndex(current: number, total: number, direction: 'next' | 'prev'): number {
  if (total <= 0) return -1
  if (current < 0 || current >= total) {
    return direction === 'next' ? 0 : total - 1
  }
  return direction === 'next' ? (current + 1) % total : (current - 1 + total) % total
}
