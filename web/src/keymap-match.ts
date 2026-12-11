/**
 * Pure keyboard event matching against the declarative shortcut registry (`keymap.ts`).
 * Enforces exact modifiers, IME composition guards, `defaultPrevented`, text-field rules,
 * and Message-row target rules (`docs/ui.md` §9).
 */
import {
  detectPlatform,
  getShortcutDefinition,
  getShortcutsForScope,
  type ComposerShortcutId,
  type GlobalShortcutId,
  type KeyChord,
  type KeymapPlatform,
  type MessageRowShortcutId,
  type ShortcutDefinition,
  type ShortcutId,
  type ShortcutIdForScope,
  type ShortcutScope,
} from './keymap'
import { messageWritesEnabled as defaultMessageWritesEnabled } from './message-writes'

/** IME composition keyCode used by browsers when an IME processes the key event (`docs/ui.md` §6, §9). */
export const IME_COMPOSING_KEY_CODE = 229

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
  readonly repeat?: boolean
  readonly isComposing?: boolean
  readonly keyCode?: number
  readonly which?: number
  readonly defaultPrevented?: boolean
  readonly target?: EventTarget | KeyEventTargetLike | null
  readonly currentTarget?: EventTarget | KeyEventTargetLike | null
}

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
 * Matches `event` against an explicit list of shortcut definitions (used by scope matchers
 * and tests verifying registry-driven dispatch).
 */
export function matchShortcutDefinitions<Id extends string>(
  definitions: readonly ShortcutDefinition<Id>[],
  event: KeyEventLike,
  options: {
    readonly platform?: KeymapPlatform | 'any'
    readonly inNonEmptyText?: boolean
    readonly messageWritesEnabled?: boolean
  } = {},
): Id | null {
  if (event.defaultPrevented || isImeComposing(event)) return null
  const platform = options.platform ?? detectPlatform()
  const inNonEmptyText = options.inNonEmptyText ?? false
  const messageWritesEnabled = options.messageWritesEnabled ?? defaultMessageWritesEnabled
  for (const def of definitions) {
    if (def.requiresMessageWrites && !messageWritesEnabled) continue
    if (inNonEmptyText && !def.allowInNonEmptyTextField) continue
    if (def.chords.some((chord) => chordMatches(chord, event, platform))) {
      return def.id
    }
  }
  return null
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
  const def = getShortcutDefinition(id)
  if (!def) return false
  return def.chords.some((chord) => chordMatches(chord, event, platform))
}

/** Matches a shortcut within `scope`, reading entries directly from `SHORTCUTS`. */
export function matchShortcutInScope<S extends ShortcutScope>(
  scope: S,
  event: KeyEventLike,
  options: {
    readonly platform?: KeymapPlatform | 'any'
    readonly inNonEmptyText?: boolean
    readonly messageWritesEnabled?: boolean
  } = {},
): ShortcutIdForScope<S> | null {
  return matchShortcutDefinitions(
    getShortcutsForScope(scope, { messageWritesEnabled: options.messageWritesEnabled }),
    event,
    options,
  )
}

/**
 * Matches a global window shortcut (`⌘K`, `⌘/`, `⌘.`, `Alt+↑/↓`, `Alt+Shift+↑/↓`, `Esc`),
 * enforcing exact modifiers, IME guards, `defaultPrevented`, and text-field rules.
 */
export function matchGlobalShortcut(
  event: KeyEventLike,
  platform: KeymapPlatform = detectPlatform(),
): GlobalShortcutId | null {
  return matchShortcutInScope('global', event, {
    platform,
    inNonEmptyText: hasTextInField(event.target),
  })
}

/**
 * Matches a Message-row shortcut (`↑`, `↓`, `Home`, `End`, `Enter`/`R`, `Esc`).
 * Enforces the row-target rule: acts only when the row itself is the event target,
 * never a control inside it (`docs/ui.md` §9).
 */
export function matchMessageRowShortcut(
  event: KeyEventLike,
  options: { readonly messageWritesEnabled?: boolean } = {},
): MessageRowShortcutId | null {
  if (event.target !== undefined && event.currentTarget !== undefined && event.target !== event.currentTarget) {
    return null
  }
  if (isTextField(event.target)) {
    return null
  }
  return matchShortcutInScope('message-row', event, {
    platform: 'other',
    messageWritesEnabled: options.messageWritesEnabled,
  })
}

/** Matches Composer shortcuts (`Enter`, `Shift+Enter`, and `↑` when the Composer is empty). */
export function matchComposerShortcut(event: KeyEventLike, isEmpty: boolean): ComposerShortcutId | null {
  return matchShortcutInScope('composer', event, {
    platform: 'other',
    inNonEmptyText: !isEmpty,
  })
}
