/**
 * Presentation formatting for keyboard shortcuts derived from `keymap.ts` (`docs/ui.md` §6, §9):
 * platform keycap labels (`⌘` on macOS, `Ctrl` elsewhere), `aria-label` hints, and shortcut-list groups.
 */
import {
  detectPlatform,
  getShortcutDefinition,
  getShortcuts,
  type KeyChord,
  type KeymapPlatform,
  type ShortcutCategory,
  type ShortcutId,
} from './keymap'

const CATEGORY_TITLES: Readonly<Record<ShortcutCategory, string>> = {
  navigation: '移動と画面',
  messages: 'メッセージ一覧',
  composer: 'メッセージ入力',
}

const CATEGORY_ORDER: readonly ShortcutCategory[] = ['navigation', 'messages', 'composer']

function formatKeyToken(key: string): string {
  switch (key) {
    case 'ArrowUp':
      return '↑'
    case 'ArrowDown':
      return '↓'
    case 'Escape':
      return 'Esc'
    default:
      return key.length === 1 && /^[a-z]$/.test(key) ? key.toUpperCase() : key
  }
}

function formatChord(chord: KeyChord, platform: KeymapPlatform): string {
  const key = formatKeyToken(chord.key)
  if (chord.mod) {
    if (platform === 'mac') {
      const parts = ['⌘']
      if (chord.alt) parts.push('⌥')
      if (chord.shift) parts.push('⇧')
      return `${parts.join('')}${key}`
    }
    const parts = ['Ctrl']
    if (chord.alt) parts.push('Alt')
    if (chord.shift) parts.push('Shift')
    parts.push(key)
    return parts.join('+')
  }

  const parts: string[] = []
  if (chord.alt) parts.push('Alt')
  if (chord.shift) parts.push('Shift')
  parts.push(key)
  return parts.join('+')
}

/** Formats the shortcut key hint for display in the palette, shortcut list, or `aria-label`. */
export function formatShortcut(id: ShortcutId, platform: KeymapPlatform = detectPlatform()): string {
  const def = getShortcutDefinition(id)
  if (!def) return ''
  return def.chords.map((chord) => formatChord(chord, platform)).join(' / ')
}

/** Formats an icon-only button `aria-label` with its single-source shortcut hint (`docs/ui.md` §6, §9). */
export function formatAriaLabelWithShortcut(
  label: string,
  id: ShortcutId,
  platform: KeymapPlatform = detectPlatform(),
): string {
  const hint = formatShortcut(id, platform)
  return hint ? `${label}(${hint})` : label
}

export type ShortcutListItem = {
  readonly id: ShortcutId
  readonly keys: string
  readonly label: string
  readonly where: string
}

export type ShortcutListGroup = {
  readonly category: ShortcutCategory
  readonly title: string
  readonly items: readonly ShortcutListItem[]
}

/** Returns grouped shortcut-list entries derived directly from `SHORTCUTS` (`docs/ui.md` §9). */
export function getShortcutGroups(
  platform: KeymapPlatform = detectPlatform(),
  options: { readonly messageWritesEnabled?: boolean } = {},
): readonly ShortcutListGroup[] {
  const active = getShortcuts(options)
  return CATEGORY_ORDER.map((category) => ({
    category,
    title: CATEGORY_TITLES[category],
    items: active
      .filter((def) => def.category === category)
      .map((def) => ({
        id: def.id,
        keys: formatShortcut(def.id, platform),
        label: def.label,
        where: def.where,
      })),
  }))
}
