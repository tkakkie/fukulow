/**
 * Single source of truth for all web keyboard shortcuts (`docs/ui.md` §9):
 * definitions, platform formatting (`⌘` on macOS, `Ctrl` elsewhere), `aria-label` hints,
 * shortcut-list data, and strict event matching (exact modifiers, IME, `defaultPrevented`,
 * text-field rules and Message-row target rules).
 */

/** IME composition keyCode used by browsers when an IME processes the key event (`docs/ui.md` §6, §9). */
export const IME_COMPOSING_KEY_CODE = 229

export type KeymapPlatform = 'mac' | 'other'

export type KeyEventTargetLike = {
  readonly tagName?: string
  readonly isContentEditable?: boolean
  readonly value?: string
  readonly textContent?: string | null
  readonly getAttribute?: (name: string) => string | null
}

export type KeyEventLike = {
  readonly key: string
  readonly shiftKey?: boolean
  readonly altKey?: boolean
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly isComposing?: boolean
  readonly keyCode?: number
  readonly which?: number
  readonly defaultPrevented?: boolean
  readonly target?: EventTarget | KeyEventTargetLike | null
  readonly currentTarget?: EventTarget | KeyEventTargetLike | null
}

export type ShortcutId =
  | 'open-palette'
  | 'open-shortcuts'
  | 'toggle-panel'
  | 'nav-prev'
  | 'nav-next'
  | 'nav-prev-unread'
  | 'nav-next-unread'
  | 'close-layer'
  | 'message-prev'
  | 'message-next'
  | 'message-first'
  | 'message-last'
  | 'message-open-replies'
  | 'composer-focus-latest'
  | 'composer-send'
  | 'composer-newline'

export type GlobalShortcutId =
  | 'open-palette'
  | 'open-shortcuts'
  | 'toggle-panel'
  | 'nav-prev'
  | 'nav-next'
  | 'nav-prev-unread'
  | 'nav-next-unread'
  | 'close-layer'

export type MessageRowShortcutId =
  | 'message-prev'
  | 'message-next'
  | 'message-first'
  | 'message-last'
  | 'message-open-replies'
  | 'close-layer'

export type ComposerShortcutId =
  | 'composer-send'
  | 'composer-newline'
  | 'composer-focus-latest'

export type ShortcutCategory = 'navigation' | 'messages' | 'composer'

export type KeyChord = {
  readonly key: string
  readonly mod?: boolean
  readonly alt?: boolean
  readonly shift?: boolean
}

export type ShortcutDefinition = {
  readonly id: ShortcutId
  readonly category: ShortcutCategory
  readonly label: string
  readonly where: string
  readonly chords: readonly KeyChord[]
  /** When false, text editing wins while a text field has text. */
  readonly allowInNonEmptyTextField: boolean
  /** When true, applies only in the global window handler. */
  readonly global?: boolean
}

export const SHORTCUTS: readonly ShortcutDefinition[] = [
  {
    id: 'open-palette',
    category: 'navigation',
    label: 'コマンドパレットを開く',
    where: 'どこでも（入力欄を含む）',
    chords: [{ key: 'k', mod: true }],
    allowInNonEmptyTextField: true,
    global: true,
  },
  {
    id: 'open-shortcuts',
    category: 'navigation',
    label: 'ショートカット一覧を開く',
    where: 'どこでも',
    chords: [{ key: '/', mod: true }],
    allowInNonEmptyTextField: true,
    global: true,
  },
  {
    id: 'toggle-panel',
    category: 'navigation',
    label: '右パネルを開閉',
    where: 'どこでも',
    chords: [{ key: '.', mod: true }],
    allowInNonEmptyTextField: true,
    global: true,
  },
  {
    id: 'nav-prev',
    category: 'navigation',
    label: '前のチャンネル・トピックへ移動',
    where: '入力中のテキストがないとき',
    chords: [{ key: 'ArrowUp', alt: true }],
    allowInNonEmptyTextField: false,
    global: true,
  },
  {
    id: 'nav-next',
    category: 'navigation',
    label: '次のチャンネル・トピックへ移動',
    where: '入力中のテキストがないとき',
    chords: [{ key: 'ArrowDown', alt: true }],
    allowInNonEmptyTextField: false,
    global: true,
  },
  {
    id: 'nav-prev-unread',
    category: 'navigation',
    label: '前の未読へ移動',
    where: '入力中のテキストがないとき',
    chords: [{ key: 'ArrowUp', alt: true, shift: true }],
    allowInNonEmptyTextField: false,
    global: true,
  },
  {
    id: 'nav-next-unread',
    category: 'navigation',
    label: '次の未読へ移動',
    where: '入力中のテキストがないとき',
    chords: [{ key: 'ArrowDown', alt: true, shift: true }],
    allowInNonEmptyTextField: false,
    global: true,
  },
  {
    id: 'close-layer',
    category: 'navigation',
    label: '開いている表示を閉じる / 入力欄へ戻る',
    where: '変換中以外',
    chords: [{ key: 'Escape' }],
    allowInNonEmptyTextField: true,
    global: true,
  },
  {
    id: 'message-prev',
    category: 'messages',
    label: '前のメッセージへ移動',
    where: 'メッセージ行にフォーカス中',
    chords: [{ key: 'ArrowUp' }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'message-next',
    category: 'messages',
    label: '次のメッセージへ移動',
    where: 'メッセージ行にフォーカス中',
    chords: [{ key: 'ArrowDown' }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'message-first',
    category: 'messages',
    label: '最初のメッセージへ移動',
    where: 'メッセージ行にフォーカス中',
    chords: [{ key: 'Home' }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'message-last',
    category: 'messages',
    label: '最後のメッセージへ移動',
    where: 'メッセージ行にフォーカス中',
    chords: [{ key: 'End' }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'message-open-replies',
    category: 'messages',
    label: '返信のつながりを開く',
    where: 'メッセージ行にフォーカス中',
    chords: [{ key: 'Enter' }, { key: 'r' }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'composer-focus-latest',
    category: 'composer',
    label: '最新のメッセージへ移動',
    where: '空の入力欄（変換中以外）',
    chords: [{ key: 'ArrowUp' }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'composer-send',
    category: 'composer',
    label: 'メッセージを送信',
    where: '入力欄',
    chords: [{ key: 'Enter' }],
    allowInNonEmptyTextField: true,
  },
  {
    id: 'composer-newline',
    category: 'composer',
    label: '改行',
    where: '入力欄',
    chords: [{ key: 'Enter', shift: true }],
    allowInNonEmptyTextField: true,
  },
]

const SHORTCUT_BY_ID: ReadonlyMap<ShortcutId, ShortcutDefinition> = new Map(
  SHORTCUTS.map((def) => [def.id, def]),
)

const GLOBAL_SHORTCUT_IDS: readonly GlobalShortcutId[] = [
  'open-palette',
  'open-shortcuts',
  'toggle-panel',
  'nav-prev',
  'nav-next',
  'nav-prev-unread',
  'nav-next-unread',
  'close-layer',
]

const MESSAGE_ROW_SHORTCUT_IDS: readonly MessageRowShortcutId[] = [
  'message-prev',
  'message-next',
  'message-first',
  'message-last',
  'message-open-replies',
  'close-layer',
]

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
])

const CATEGORY_TITLES: Readonly<Record<ShortcutCategory, string>> = {
  navigation: '移動と画面',
  messages: 'メッセージ一覧',
  composer: 'メッセージ入力',
}

const CATEGORY_ORDER: readonly ShortcutCategory[] = ['navigation', 'messages', 'composer']

export type PlatformHint = {
  readonly platform?: string
  readonly userAgent?: string
  readonly userAgentData?: { readonly platform?: string }
}

/** Detects `'mac'` on Apple platforms and `'other'` elsewhere (`docs/ui.md` §9). */
export function detectPlatform(hint?: PlatformHint): KeymapPlatform {
  const source: PlatformHint | undefined =
    hint ?? (typeof navigator !== 'undefined' ? (navigator as unknown as PlatformHint) : undefined)
  if (!source) return 'other'
  const platformStr = source.userAgentData?.platform || source.platform || ''
  if (/(mac|iphone|ipad|ipod)/i.test(platformStr)) return 'mac'
  if (/mac os x|macintosh/i.test(source.userAgent || '')) return 'mac'
  return 'other'
}

/** True when an IME composition is active (`isComposing` or `keyCode === 229`). */
export function isImeComposing(event: Pick<KeyEventLike, 'isComposing' | 'keyCode' | 'which'>): boolean {
  return Boolean(event.isComposing) || event.keyCode === IME_COMPOSING_KEY_CODE || event.which === IME_COMPOSING_KEY_CODE
}

function asTargetLike(target: EventTarget | KeyEventTargetLike | null | undefined): KeyEventTargetLike | null {
  if (!target || typeof target !== 'object') return null
  return target as KeyEventTargetLike
}

/** True when `target` is an editable text field (`textarea`, text-like `input`, or `contenteditable`). */
export function isTextField(target: EventTarget | KeyEventTargetLike | null | undefined): boolean {
  const el = asTargetLike(target)
  if (!el) return false
  const tag = el.tagName?.toUpperCase()
  if (tag === 'TEXTAREA') return true
  if (tag === 'INPUT') {
    const rawType = typeof el.getAttribute === 'function' ? el.getAttribute('type') : undefined
    const type = (rawType ?? 'text').toLowerCase()
    return !NON_TEXT_INPUT_TYPES.has(type)
  }
  if (el.isContentEditable === true) return true
  if (typeof el.getAttribute === 'function') {
    const editable = el.getAttribute('contenteditable')
    if (editable !== null && editable.toLowerCase() !== 'false') return true
  }
  return false
}

/** True when `target` is a text field that currently contains non-empty text. */
export function hasTextInField(target: EventTarget | KeyEventTargetLike | null | undefined): boolean {
  if (!isTextField(target)) return false
  const el = asTargetLike(target)
  if (!el) return false
  const tag = el.tagName?.toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA') {
    return typeof el.value === 'string' && el.value.length > 0
  }
  return typeof el.textContent === 'string' && el.textContent.length > 0
}

function keyMatches(chordKey: string, eventKey: string): boolean {
  if (chordKey.length === 1 && /^[a-z]$/i.test(chordKey)) {
    return eventKey.toLowerCase() === chordKey.toLowerCase()
  }
  return eventKey === chordKey
}

function chordMatches(chord: KeyChord, event: KeyEventLike, platform: KeymapPlatform | 'any'): boolean {
  if (!keyMatches(chord.key, event.key)) return false
  if (Boolean(event.altKey) !== Boolean(chord.alt)) return false
  if (Boolean(event.shiftKey) !== Boolean(chord.shift)) return false

  if (chord.mod) {
    if (platform === 'mac') {
      return Boolean(event.metaKey) && !event.ctrlKey
    }
    if (platform === 'other') {
      return Boolean(event.ctrlKey) && !event.metaKey
    }
    return Boolean(event.metaKey) !== Boolean(event.ctrlKey)
  }

  return !event.metaKey && !event.ctrlKey
}

/**
 * Checks whether `event` matches `id` with exact modifiers, ignoring `defaultPrevented`
 * and IME composition (`isComposing`, `keyCode 229`).
 */
export function matchesShortcut(
  id: ShortcutId,
  event: KeyEventLike,
  platform: KeymapPlatform | 'any' = detectPlatform(),
): boolean {
  if (event.defaultPrevented || isImeComposing(event)) return false
  const def = SHORTCUT_BY_ID.get(id)
  if (!def) return false
  return def.chords.some((chord) => chordMatches(chord, event, platform))
}

/**
 * Matches a global window shortcut (`⌘K`, `⌘/`, `⌘.`, `Alt+↑/↓`, `Alt+Shift+↑/↓`, `Esc`),
 * enforcing exact modifiers, IME guards, `defaultPrevented`, and text-field rules.
 */
export function matchGlobalShortcut(
  event: KeyEventLike,
  platform: KeymapPlatform = detectPlatform(),
): GlobalShortcutId | null {
  if (event.defaultPrevented || isImeComposing(event)) return null
  const inNonEmptyText = hasTextInField(event.target)
  for (const id of GLOBAL_SHORTCUT_IDS) {
    const def = SHORTCUT_BY_ID.get(id)
    if (!def) continue
    if (inNonEmptyText && !def.allowInNonEmptyTextField) continue
    if (def.chords.some((chord) => chordMatches(chord, event, platform))) {
      return id
    }
  }
  return null
}

/**
 * Matches a Message-row shortcut (`↑`, `↓`, `Home`, `End`, `Enter`/`R`, `Esc`).
 * Enforces the row-target rule: acts only when the row itself is the event target,
 * never a control inside it (`docs/ui.md` §9).
 */
export function matchMessageRowShortcut(event: KeyEventLike): MessageRowShortcutId | null {
  if (event.defaultPrevented || isImeComposing(event)) return null
  if (event.target !== undefined && event.currentTarget !== undefined && event.target !== event.currentTarget) {
    return null
  }
  for (const id of MESSAGE_ROW_SHORTCUT_IDS) {
    const def = SHORTCUT_BY_ID.get(id)
    if (!def) continue
    if (def.chords.some((chord) => chordMatches(chord, event, 'other'))) {
      return id
    }
  }
  return null
}

/** Matches Composer shortcuts (`Enter`, `Shift+Enter`, and `↑` when the Composer is empty). */
export function matchComposerShortcut(event: KeyEventLike, isEmpty: boolean): ComposerShortcutId | null {
  if (event.defaultPrevented || isImeComposing(event)) return null
  if (matchesShortcut('composer-send', event, 'other')) return 'composer-send'
  if (matchesShortcut('composer-newline', event, 'other')) return 'composer-newline'
  if (isEmpty && matchesShortcut('composer-focus-latest', event, 'other')) return 'composer-focus-latest'
  return null
}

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
  const def = SHORTCUT_BY_ID.get(id)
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
export function getShortcutGroups(platform: KeymapPlatform = detectPlatform()): readonly ShortcutListGroup[] {
  return CATEGORY_ORDER.map((category) => ({
    category,
    title: CATEGORY_TITLES[category],
    items: SHORTCUTS.filter((def) => def.category === category).map((def) => ({
      id: def.id,
      keys: formatShortcut(def.id, platform),
      label: def.label,
      where: def.where,
    })),
  }))
}
