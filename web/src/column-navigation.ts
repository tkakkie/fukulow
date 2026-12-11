/**
 * Column-order navigation for `Alt+↑`/`Alt+↓` and `Alt+Shift+↑`/`Alt+Shift+↓` (`docs/ui.md` §9).
 * Uses only already-loaded Channel, Section, Topic, DM and Unread state (no server requests).
 */

export const COLUMN_RECENT_TOPICS_MAX = 5
export const OTHER_SECTION_KEY = '__other__'

export type ColumnNavItem =
  | { readonly kind: 'channel'; readonly channelId: string; readonly unread: boolean; readonly collapsed?: boolean }
  | {
      readonly kind: 'topic'
      readonly channelId: string
      readonly topicId: string
      readonly unread: boolean
      readonly collapsed?: boolean
    }

export type ColumnNavGroupInput = {
  readonly id: string | null
  readonly channels: readonly { readonly id: string }[]
}

export type ColumnNavInput = {
  readonly channels: readonly { readonly id: string }[]
  readonly sectionGroups?: readonly ColumnNavGroupInput[]
  readonly collapsedSections?: Readonly<Record<string, boolean>>
  readonly selectedChannelId: string | null
  readonly selectedChannelTopics?: readonly { readonly topicId: string }[]
  readonly dmChannelIds?: readonly string[]
  readonly channelUnreadCount?: (channelId: string) => number | null
  readonly channelMentionUnreadCount?: (channelId: string) => number | null
  readonly mutedChannelIds?: ReadonlySet<string>
  readonly topicUnreadCounts?: Readonly<Record<string, { readonly unreadCount: number | null; readonly mentionUnreadCount?: number | null }>>
}

/** Stable key identifying a Section group in UI collapse maps (`null` = ungrouped Channels). */
export function sectionGroupKey(id: string | null): string {
  return id ?? OTHER_SECTION_KEY
}

/**
 * Shared rendered section order for `ChannelList.svelte` and column navigation:
 * custom sections in order, followed by the ungrouped section only when non-empty.
 */
export function orderVisibleSectionGroups<G extends ColumnNavGroupInput>(groups: readonly G[]): G[] {
  const custom = groups.filter((g) => g.id !== null)
  const other = groups.find((g) => g.id === null)
  return [...custom, ...(other && other.channels.length > 0 ? [other] : [])]
}

function isChannelUnread(channelId: string, unreadCount?: (id: string) => number | null): boolean {
  const count = unreadCount?.(channelId)
  return typeof count === 'number' && count > 0
}

function isTopicUnread(
  topicId: string,
  counts?: Readonly<Record<string, { readonly unreadCount: number | null; readonly mentionUnreadCount?: number | null }>>,
): boolean {
  const count = counts?.[topicId]?.unreadCount
  return typeof count === 'number' && count > 0
}

/**
 * Builds the flat column-order list matching `ChannelList.svelte` + `DmList.svelte`:
 * custom sections in order, then other channels (keeping collapsed section rows marked `collapsed: true`
 * as position anchors while skipping them as destinations),
 * with the selected Channel's recent Topics (up to 5, newest first) directly beneath it, followed by loaded DMs.
 */
export function buildColumnNavItems(input: ColumnNavInput): ColumnNavItem[] {
  const orderedChannels: { readonly id: string; readonly collapsed: boolean }[] = []
  const groups = input.sectionGroups ?? []
  if (groups.length > 0) {
    const visibleGroups = orderVisibleSectionGroups(groups)
    for (const group of visibleGroups) {
      const collapsed = Boolean(input.collapsedSections?.[sectionGroupKey(group.id)])
      for (const ch of group.channels) {
        orderedChannels.push({ id: ch.id, collapsed })
      }
    }
  } else {
    for (const ch of input.channels) {
      orderedChannels.push({ id: ch.id, collapsed: false })
    }
  }

  const recentTopics = input.selectedChannelTopics
    ? [...input.selectedChannelTopics].reverse().slice(0, COLUMN_RECENT_TOPICS_MAX)
    : []

  const items: ColumnNavItem[] = []
  for (const { id: channelId, collapsed } of orderedChannels) {
    const muted = input.mutedChannelIds?.has(channelId)
    items.push({
      kind: 'channel',
      channelId,
      unread: !collapsed && (muted
        ? (input.channelMentionUnreadCount?.(channelId) ?? 0) > 0
        : isChannelUnread(channelId, input.channelUnreadCount)),
      ...(collapsed ? { collapsed: true } : {}),
    })
    if (channelId === input.selectedChannelId) {
      for (const topic of recentTopics) {
        items.push({
          kind: 'topic',
          channelId,
          topicId: topic.topicId,
          unread: !collapsed && (muted
            ? (input.topicUnreadCounts?.[topic.topicId]?.mentionUnreadCount ?? 0) > 0
            : isTopicUnread(topic.topicId, input.topicUnreadCounts)),
          ...(collapsed ? { collapsed: true } : {}),
        })
      }
    }
  }

  if (input.dmChannelIds) {
    for (const dmId of input.dmChannelIds) {
      items.push({
        kind: 'channel',
        channelId: dmId,
        unread: isChannelUnread(dmId, input.channelUnreadCount),
      })
    }
  }

  return items
}

/**
 * Steps to the previous or next visible item (optionally restricted to Unread items) in column order.
 * Keeps a collapsed current row as the position anchor while skipping collapsed rows as destinations.
 * Returns `null` if no distinct visible destination exists.
 */
export function stepColumnNav(
  items: readonly ColumnNavItem[],
  current: { readonly channelId: string | null; readonly topicId: string | null },
  direction: 'prev' | 'next',
  unreadOnly: boolean,
): ColumnNavItem | null {
  const len = items.length
  if (len === 0) return null

  let currentIndex = -1
  if (current.channelId && current.topicId) {
    currentIndex = items.findIndex(
      (item) => item.kind === 'topic' && item.channelId === current.channelId && item.topicId === current.topicId,
    )
  }
  if (currentIndex === -1 && current.channelId) {
    currentIndex = items.findIndex((item) => item.kind === 'channel' && item.channelId === current.channelId)
  }

  const delta = direction === 'next' ? 1 : -1

  if (currentIndex === -1) {
    for (let step = 0; step < len; step++) {
      const idx = direction === 'next' ? step : len - 1 - step
      const candidate = items[idx]
      if (candidate.collapsed) continue
      if (unreadOnly && !candidate.unread) continue
      return candidate
    }
    return null
  }

  for (let offset = 1; offset < len; offset++) {
    const idx = (currentIndex + delta * offset + len) % len
    const candidate = items[idx]
    if (candidate.collapsed) continue
    if (unreadOnly && !candidate.unread) continue
    return candidate
  }
  return null
}
