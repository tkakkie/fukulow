/**
 * Single declarative registry of all web keyboard shortcuts and their scopes (`docs/ui.md` §9).
 * Both event matching (`keymap-match.ts`) and UI presentation (`keymap-format.ts`) derive from `SHORTCUTS`.
 */

import { messageWritesEnabled as defaultMessageWritesEnabled } from './message-writes'

export function channelMuteLabel(muted: boolean): string {
  return muted ? 'ミュートを解除' : 'ミュート'
}

export type KeymapPlatform = 'mac' | 'other'

export type PlatformHint = {
  readonly platform?: string
  readonly userAgent?: string
  readonly userAgentData?: { readonly platform?: string }
}

export type ShortcutCategory = 'navigation' | 'messages' | 'composer'

export type ShortcutScope = 'global' | 'message-row' | 'composer'

export type KeyChord = {
  readonly key: string
  readonly mod?: boolean
  readonly alt?: boolean
  readonly shift?: boolean
}

export type ShortcutDefinition<Id extends string = string> = {
  readonly id: Id
  readonly category: ShortcutCategory
  readonly scopes: readonly ShortcutScope[]
  readonly label: string
  readonly where: string
  readonly chords: readonly KeyChord[]
  /** When false, text editing wins while a text field has text. */
  readonly allowInNonEmptyTextField: boolean
  /** When true, the shortcut is active and listed only while message writes are enabled. */
  readonly requiresMessageWrites?: boolean
}

const BASE_SHORTCUTS = [
  {
    id: 'open-palette',
    category: 'navigation',
    scopes: ['global'],
    label: 'コマンドパレットを開く',
    where: 'どこでも（入力欄を含む）',
    chords: [{ key: 'k', mod: true }],
    allowInNonEmptyTextField: true,
  },
  {
    id: 'open-shortcuts',
    category: 'navigation',
    scopes: ['global'],
    label: 'ショートカット一覧を開く',
    where: 'どこでも',
    chords: [{ key: '/', mod: true }],
    allowInNonEmptyTextField: true,
  },
  {
    id: 'toggle-panel',
    category: 'navigation',
    scopes: ['global'],
    label: '右パネルを開閉',
    where: 'どこでも',
    chords: [{ key: '.', mod: true }],
    allowInNonEmptyTextField: true,
  },
  {
    id: 'nav-prev',
    category: 'navigation',
    scopes: ['global'],
    label: '前のチャンネル・トピックへ移動',
    where: '入力中のテキストがないとき',
    chords: [{ key: 'ArrowUp', alt: true }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'nav-next',
    category: 'navigation',
    scopes: ['global'],
    label: '次のチャンネル・トピックへ移動',
    where: '入力中のテキストがないとき',
    chords: [{ key: 'ArrowDown', alt: true }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'nav-prev-unread',
    category: 'navigation',
    scopes: ['global'],
    label: '前の未読へ移動',
    where: '入力中のテキストがないとき',
    chords: [{ key: 'ArrowUp', alt: true, shift: true }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'nav-next-unread',
    category: 'navigation',
    scopes: ['global'],
    label: '次の未読へ移動',
    where: '入力中のテキストがないとき',
    chords: [{ key: 'ArrowDown', alt: true, shift: true }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'jump-first-unread',
    category: 'navigation',
    scopes: [],
    label: '最初の未読へ移動',
    where: '未読マーカーが画面外のとき',
    chords: [],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'close-layer',
    category: 'navigation',
    scopes: ['global', 'message-row'],
    label: '開いている表示を閉じる / 入力欄へ戻る',
    where: '変換中以外',
    chords: [{ key: 'Escape' }],
    allowInNonEmptyTextField: true,
  },
  {
    id: 'message-prev',
    category: 'messages',
    scopes: ['message-row'],
    label: '前のメッセージへ移動',
    where: 'メッセージ行にフォーカス中',
    chords: [{ key: 'ArrowUp' }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'message-next',
    category: 'messages',
    scopes: ['message-row'],
    label: '次のメッセージへ移動',
    where: 'メッセージ行にフォーカス中',
    chords: [{ key: 'ArrowDown' }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'message-first',
    category: 'messages',
    scopes: ['message-row'],
    label: '最初のメッセージへ移動',
    where: 'メッセージ行にフォーカス中',
    chords: [{ key: 'Home' }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'message-last',
    category: 'messages',
    scopes: ['message-row'],
    label: '最後のメッセージへ移動',
    where: 'メッセージ行にフォーカス中',
    chords: [{ key: 'End' }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'message-open-replies',
    category: 'messages',
    scopes: ['message-row'],
    label: '返信のつながりを開く',
    where: 'メッセージ行にフォーカス中',
    chords: [{ key: 'Enter' }, { key: 'r' }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'message-copy-link',
    category: 'messages',
    scopes: ['message-row'],
    label: 'メッセージのリンクをコピー',
    where: 'メッセージ行にフォーカス中',
    chords: [{ key: 'l' }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'message-quote',
    category: 'messages',
    scopes: ['message-row'],
    label: 'メッセージを引用',
    where: 'メッセージ行にフォーカス中',
    chords: [{ key: 'q' }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'message-toggle-save',
    category: 'messages',
    scopes: ['message-row'],
    label: 'メッセージを保存 / 保存を解除',
    where: 'メッセージ行にフォーカス中',
    chords: [{ key: 's' }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'composer-focus-latest',
    category: 'composer',
    scopes: ['composer'],
    label: '最新のメッセージへ移動',
    where: '空の入力欄（変換中以外）',
    chords: [{ key: 'ArrowUp' }],
    allowInNonEmptyTextField: false,
  },
  {
    id: 'composer-send',
    category: 'composer',
    scopes: ['composer'],
    label: 'メッセージを送信',
    where: '入力欄',
    chords: [{ key: 'Enter' }],
    allowInNonEmptyTextField: true,
  },
  {
    id: 'composer-newline',
    category: 'composer',
    scopes: ['composer'],
    label: '改行',
    where: '入力欄',
    chords: [{ key: 'Enter', shift: true }],
    allowInNonEmptyTextField: true,
  },
] as const satisfies readonly ShortcutDefinition[]

const MESSAGE_WRITE_SHORTCUTS = [
  {
    id: 'message-edit',
    category: 'messages',
    scopes: ['message-row'],
    label: 'メッセージを編集',
    where: 'メッセージ行にフォーカス中',
    chords: [{ key: 'e' }],
    allowInNonEmptyTextField: false,
    requiresMessageWrites: true,
  },
  {
    id: 'message-delete',
    category: 'messages',
    scopes: ['message-row'],
    label: 'メッセージを削除',
    where: 'メッセージ行にフォーカス中',
    chords: [{ key: 'Delete' }],
    allowInNonEmptyTextField: false,
    requiresMessageWrites: true,
  },
] as const satisfies readonly ShortcutDefinition[]

const ALL_SHORTCUTS = [...BASE_SHORTCUTS, ...MESSAGE_WRITE_SHORTCUTS] as const

type AnyShortcutEntry = (typeof ALL_SHORTCUTS)[number]

/** Production-active declarative shortcut table (excludes message-write shortcuts while writes are off). */
export const SHORTCUTS: readonly ShortcutDefinition<ShortcutId>[] = defaultMessageWritesEnabled
  ? ALL_SHORTCUTS
  : BASE_SHORTCUTS

type IdForScope<Entry, S extends ShortcutScope> = Entry extends {
  readonly id: infer Id
  readonly scopes: readonly (infer Sc)[]
}
  ? S extends Sc
    ? Id
    : never
  : never

export type ShortcutId = AnyShortcutEntry['id']
export type ShortcutIdForScope<S extends ShortcutScope> = IdForScope<AnyShortcutEntry, S>
export type GlobalShortcutId = ShortcutIdForScope<'global'>
export type MessageRowShortcutId = ShortcutIdForScope<'message-row'>
export type ComposerShortcutId = ShortcutIdForScope<'composer'>

const SHORTCUT_BY_ID: ReadonlyMap<ShortcutId, ShortcutDefinition<ShortcutId>> = new Map(
  ALL_SHORTCUTS.map((def) => [def.id, def]),
)

const ALL_SHORTCUTS_BY_SCOPE: Readonly<Record<ShortcutScope, readonly ShortcutDefinition<ShortcutId>[]>> = {
  global: ALL_SHORTCUTS.filter((def) => (def.scopes as readonly ShortcutScope[]).includes('global')),
  'message-row': ALL_SHORTCUTS.filter((def) => (def.scopes as readonly ShortcutScope[]).includes('message-row')),
  composer: ALL_SHORTCUTS.filter((def) => (def.scopes as readonly ShortcutScope[]).includes('composer')),
}

const BASE_SHORTCUTS_BY_SCOPE: Readonly<Record<ShortcutScope, readonly ShortcutDefinition<ShortcutId>[]>> = {
  global: BASE_SHORTCUTS.filter((def) => (def.scopes as readonly ShortcutScope[]).includes('global')),
  'message-row': BASE_SHORTCUTS.filter((def) => (def.scopes as readonly ShortcutScope[]).includes('message-row')),
  composer: BASE_SHORTCUTS.filter((def) => (def.scopes as readonly ShortcutScope[]).includes('composer')),
}

/** Returns all active shortcuts for the given write-enablement flag, derived from the single registry. */
export function getShortcuts(
  options: { readonly messageWritesEnabled?: boolean } = {},
): readonly ShortcutDefinition<ShortcutId>[] {
  const writes = options.messageWritesEnabled ?? defaultMessageWritesEnabled
  return writes ? ALL_SHORTCUTS : BASE_SHORTCUTS
}

/** Looks up a shortcut definition by ID from the declarative registry. */
export function getShortcutDefinition(id: ShortcutId): ShortcutDefinition<ShortcutId> | undefined {
  return SHORTCUT_BY_ID.get(id)
}

/** Returns all shortcut definitions registered for `scope`, derived directly from the shared registry. */
export function getShortcutsForScope<S extends ShortcutScope>(
  scope: S,
  options: { readonly messageWritesEnabled?: boolean } = {},
): readonly ShortcutDefinition<ShortcutIdForScope<S>>[] {
  const writes = options.messageWritesEnabled ?? defaultMessageWritesEnabled
  const table = writes ? ALL_SHORTCUTS_BY_SCOPE : BASE_SHORTCUTS_BY_SCOPE
  return table[scope] as readonly ShortcutDefinition<ShortcutIdForScope<S>>[]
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
