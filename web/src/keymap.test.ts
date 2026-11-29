import { describe, expect, it } from 'vitest'
import {
  SHORTCUTS,
  detectPlatform,
  getShortcutsForScope,
  type ShortcutDefinition,
} from './keymap'
import {
  formatAriaLabelWithShortcut,
  formatShortcut,
  getShortcutGroups,
} from './keymap-format'
import {
  IME_COMPOSING_KEY_CODE,
  hasTextInField,
  isImeComposing,
  isTextField,
  matchComposerShortcut,
  matchGlobalShortcut,
  matchMessageRowShortcut,
  matchShortcutDefinitions,
  matchesShortcut,
  type KeyEventTargetLike,
} from './keymap-match'

function makeTarget(opts: {
  tagName: string
  type?: string
  value?: string
  isContentEditable?: boolean
  contenteditable?: string | null
  textContent?: string
}): KeyEventTargetLike {
  return {
    tagName: opts.tagName,
    value: opts.value,
    isContentEditable: opts.isContentEditable,
    textContent: opts.textContent,
    getAttribute: (name: string) => {
      if (name === 'type') return opts.type ?? null
      if (name === 'contenteditable') return opts.contenteditable ?? null
      return null
    },
  }
}

describe('keymap: single-source definitions, formatting and matching (docs/ui.md §9)', () => {
  it('detects mac vs other platforms and formats ⌘ on macOS and Ctrl elsewhere', () => {
    expect(detectPlatform({ platform: 'MacIntel' })).toBe('mac')
    expect(detectPlatform({ userAgentData: { platform: 'macOS' } })).toBe('mac')
    expect(detectPlatform({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' })).toBe('mac')
    expect(detectPlatform({ platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })).toBe('other')
    expect(detectPlatform({ platform: 'Win32' })).toBe('other')

    expect(formatShortcut('open-palette', 'mac')).toBe('⌘K')
    expect(formatShortcut('open-palette', 'other')).toBe('Ctrl+K')
    expect(formatShortcut('open-shortcuts', 'mac')).toBe('⌘/')
    expect(formatShortcut('open-shortcuts', 'other')).toBe('Ctrl+/')
    expect(formatShortcut('toggle-panel', 'mac')).toBe('⌘.')
    expect(formatShortcut('toggle-panel', 'other')).toBe('Ctrl+.')
    expect(formatShortcut('nav-prev', 'mac')).toBe('Alt+↑')
    expect(formatShortcut('nav-next', 'other')).toBe('Alt+↓')
    expect(formatShortcut('nav-prev-unread', 'mac')).toBe('Alt+Shift+↑')
    expect(formatShortcut('nav-next-unread', 'other')).toBe('Alt+Shift+↓')
    expect(formatShortcut('close-layer', 'mac')).toBe('Esc')
    expect(formatShortcut('message-open-replies', 'mac')).toBe('Enter / R')

    expect(formatAriaLabelWithShortcut('パネルを開く', 'toggle-panel', 'mac')).toBe('パネルを開く(⌘.)')
    expect(formatAriaLabelWithShortcut('パネルを開く', 'toggle-panel', 'other')).toBe('パネルを開く(Ctrl+.)')
    expect(formatAriaLabelWithShortcut('パネルを閉じる', 'close-layer', 'other')).toBe('パネルを閉じる(Esc)')
    expect(formatAriaLabelWithShortcut('コマンドパレットを開く', 'open-palette', 'mac')).toBe(
      'コマンドパレットを開く(⌘K)',
    )
    expect(formatAriaLabelWithShortcut('コマンドパレットを開く', 'open-palette', 'other')).toBe(
      'コマンドパレットを開く(Ctrl+K)',
    )
  })

  it('derives shortcut-list groups and scope lists from the same SHORTCUTS table without drift', () => {
    const macGroups = getShortcutGroups('mac')
    const otherGroups = getShortcutGroups('other')
    const macIds = macGroups.flatMap((g) => g.items.map((item) => item.id))
    expect(macIds).toEqual(SHORTCUTS.map((s) => s.id))
    expect(macGroups[0].items.find((i) => i.id === 'open-palette')?.keys).toBe('⌘K')
    expect(otherGroups[0].items.find((i) => i.id === 'open-palette')?.keys).toBe('Ctrl+K')

    // Every scope list is derived directly from SHORTCUTS.scopes
    expect(getShortcutsForScope('global').map((s) => s.id)).toEqual(
      SHORTCUTS.filter((s) => (s.scopes as readonly string[]).includes('global')).map((s) => s.id),
    )
    expect(getShortcutsForScope('message-row').map((s) => s.id)).toEqual(
      SHORTCUTS.filter((s) => (s.scopes as readonly string[]).includes('message-row')).map((s) => s.id),
    )
    expect(getShortcutsForScope('composer').map((s) => s.id)).toEqual(
      SHORTCUTS.filter((s) => (s.scopes as readonly string[]).includes('composer')).map((s) => s.id),
    )

    // Matching a custom registry entry requires no separate ID list
    const customRegistry: readonly ShortcutDefinition<'custom-global'>[] = [
      {
        id: 'custom-global',
        category: 'navigation',
        scopes: ['global'],
        label: 'カスタム操作',
        where: 'どこでも',
        chords: [{ key: 'j', mod: true }],
        allowInNonEmptyTextField: true,
      },
    ]
    expect(matchShortcutDefinitions(customRegistry, { key: 'j', metaKey: true }, { platform: 'mac' })).toBe(
      'custom-global',
    )

    // Panel open button label matches both macOS (⌘.) and non-macOS (Ctrl+.)
    const panelOpenRe = /^パネルを開く\((?:⌘\.|Ctrl\+\.)\)$/
    expect(panelOpenRe.test(formatAriaLabelWithShortcut('パネルを開く', 'toggle-panel', 'mac'))).toBe(true)
    expect(panelOpenRe.test(formatAriaLabelWithShortcut('パネルを開く', 'toggle-panel', 'other'))).toBe(true)
  })

  it('requires exact modifiers on each platform for global shortcuts', () => {
    // ⌘K on macOS, Ctrl+K elsewhere
    expect(matchGlobalShortcut({ key: 'k', metaKey: true }, 'mac')).toBe('open-palette')
    expect(matchGlobalShortcut({ key: 'K', metaKey: true }, 'mac')).toBe('open-palette')
    expect(matchGlobalShortcut({ key: 'k', ctrlKey: true }, 'mac')).toBeNull()
    expect(matchGlobalShortcut({ key: 'k', ctrlKey: true }, 'other')).toBe('open-palette')
    expect(matchGlobalShortcut({ key: 'k', metaKey: true }, 'other')).toBeNull()
    expect(matchGlobalShortcut({ key: 'k', metaKey: true, ctrlKey: true }, 'mac')).toBeNull()
    expect(matchGlobalShortcut({ key: 'k', metaKey: true, shiftKey: true }, 'mac')).toBeNull()
    expect(matchGlobalShortcut({ key: 'k', metaKey: true, altKey: true }, 'mac')).toBeNull()
    expect(matchGlobalShortcut({ key: 'k' }, 'mac')).toBeNull()

    // ⌘/ and ⌘.
    expect(matchGlobalShortcut({ key: '/', metaKey: true }, 'mac')).toBe('open-shortcuts')
    expect(matchGlobalShortcut({ key: '/', ctrlKey: true }, 'other')).toBe('open-shortcuts')
    expect(matchGlobalShortcut({ key: '/', metaKey: true, shiftKey: true }, 'mac')).toBeNull()
    expect(matchGlobalShortcut({ key: '.', metaKey: true }, 'mac')).toBe('toggle-panel')
    expect(matchGlobalShortcut({ key: '.', ctrlKey: true }, 'other')).toBe('toggle-panel')
    expect(matchGlobalShortcut({ key: '.', ctrlKey: true, altKey: true }, 'other')).toBeNull()

    // Alt+↑/↓ and Alt+Shift+↑/↓
    expect(matchGlobalShortcut({ key: 'ArrowUp', altKey: true }, 'mac')).toBe('nav-prev')
    expect(matchGlobalShortcut({ key: 'ArrowDown', altKey: true }, 'other')).toBe('nav-next')
    expect(matchGlobalShortcut({ key: 'ArrowUp', altKey: true, shiftKey: true }, 'mac')).toBe('nav-prev-unread')
    expect(matchGlobalShortcut({ key: 'ArrowDown', altKey: true, shiftKey: true }, 'other')).toBe('nav-next-unread')
    expect(matchGlobalShortcut({ key: 'ArrowDown', altKey: true, metaKey: true }, 'mac')).toBeNull()
    expect(matchGlobalShortcut({ key: 'ArrowDown', altKey: true, ctrlKey: true }, 'other')).toBeNull()

    // Esc
    expect(matchGlobalShortcut({ key: 'Escape' }, 'mac')).toBe('close-layer')
    expect(matchGlobalShortcut({ key: 'Escape', shiftKey: true }, 'mac')).toBeNull()
    expect(matchGlobalShortcut({ key: 'Escape', altKey: true }, 'mac')).toBeNull()
    expect(matchGlobalShortcut({ key: 'Escape', ctrlKey: true }, 'other')).toBeNull()
    expect(matchGlobalShortcut({ key: 'Escape', metaKey: true }, 'mac')).toBeNull()
  })

  it('ignores events with defaultPrevented across all matchers', () => {
    expect(matchGlobalShortcut({ key: 'k', metaKey: true, defaultPrevented: true }, 'mac')).toBeNull()
    expect(matchGlobalShortcut({ key: '/', ctrlKey: true, defaultPrevented: true }, 'other')).toBeNull()
    expect(matchGlobalShortcut({ key: '.', metaKey: true, defaultPrevented: true }, 'mac')).toBeNull()
    expect(matchGlobalShortcut({ key: 'ArrowDown', altKey: true, defaultPrevented: true }, 'mac')).toBeNull()
    expect(matchGlobalShortcut({ key: 'Escape', defaultPrevented: true }, 'mac')).toBeNull()
    expect(matchMessageRowShortcut({ key: 'Enter', defaultPrevented: true })).toBeNull()
    expect(matchComposerShortcut({ key: 'Enter', defaultPrevented: true }, true)).toBeNull()
    expect(matchesShortcut('open-palette', { key: 'k', metaKey: true, defaultPrevented: true }, 'mac')).toBe(false)
  })

  it('lets the IME win while composing (isComposing, keyCode 229, which 229)', () => {
    expect(isImeComposing({ isComposing: true })).toBe(true)
    expect(isImeComposing({ keyCode: IME_COMPOSING_KEY_CODE })).toBe(true)
    expect(isImeComposing({ which: IME_COMPOSING_KEY_CODE })).toBe(true)
    expect(isImeComposing({ isComposing: false, keyCode: 13 })).toBe(false)

    const imeVariants = [
      { isComposing: true },
      { isComposing: false, keyCode: 229 },
      { isComposing: false, which: 229 },
    ]
    for (const ime of imeVariants) {
      expect(matchGlobalShortcut({ key: 'k', metaKey: true, ...ime }, 'mac')).toBeNull()
      expect(matchGlobalShortcut({ key: '/', ctrlKey: true, ...ime }, 'other')).toBeNull()
      expect(matchGlobalShortcut({ key: '.', metaKey: true, ...ime }, 'mac')).toBeNull()
      expect(matchGlobalShortcut({ key: 'ArrowDown', altKey: true, ...ime }, 'mac')).toBeNull()
      expect(matchGlobalShortcut({ key: 'Escape', ...ime }, 'mac')).toBeNull()
      expect(matchMessageRowShortcut({ key: 'Enter', ...ime })).toBeNull()
      expect(matchMessageRowShortcut({ key: 'r', ...ime })).toBeNull()
      expect(matchComposerShortcut({ key: 'Enter', ...ime }, true)).toBeNull()
      expect(matchComposerShortcut({ key: 'ArrowUp', ...ime }, true)).toBeNull()
    }
  })

  it('applies text-field rules: ⌘ shortcuts always work, Alt+↑/↓ blocked only when text field has text', () => {
    const emptyInput = makeTarget({ tagName: 'INPUT', type: 'text', value: '' })
    const nonEmptyInput = makeTarget({ tagName: 'INPUT', type: 'search', value: 'hello' })
    const emptyTextarea = makeTarget({ tagName: 'TEXTAREA', value: '' })
    const nonEmptyTextarea = makeTarget({ tagName: 'TEXTAREA', value: 'draft' })
    const nonEmptyEditable = makeTarget({ tagName: 'DIV', isContentEditable: true, textContent: 'abc' })
    const emptyEditable = makeTarget({ tagName: 'DIV', contenteditable: 'true', textContent: '' })
    const checkbox = makeTarget({ tagName: 'INPUT', type: 'checkbox', value: 'on' })
    const button = makeTarget({ tagName: 'BUTTON', textContent: '送信' })

    expect(isTextField(emptyInput)).toBe(true)
    expect(isTextField(nonEmptyTextarea)).toBe(true)
    expect(isTextField(nonEmptyEditable)).toBe(true)
    expect(isTextField(emptyEditable)).toBe(true)
    expect(isTextField(checkbox)).toBe(false)
    expect(isTextField(button)).toBe(false)

    expect(hasTextInField(emptyInput)).toBe(false)
    expect(hasTextInField(nonEmptyInput)).toBe(true)
    expect(hasTextInField(emptyTextarea)).toBe(false)
    expect(hasTextInField(nonEmptyTextarea)).toBe(true)
    expect(hasTextInField(nonEmptyEditable)).toBe(true)
    expect(hasTextInField(emptyEditable)).toBe(false)
    expect(hasTextInField(checkbox)).toBe(false)

    // ⌘K, ⌘/, ⌘. still work inside non-empty text fields
    expect(matchGlobalShortcut({ key: 'k', metaKey: true, target: nonEmptyTextarea }, 'mac')).toBe('open-palette')
    expect(matchGlobalShortcut({ key: 'k', ctrlKey: true, target: nonEmptyInput }, 'other')).toBe('open-palette')
    expect(matchGlobalShortcut({ key: '/', metaKey: true, target: nonEmptyTextarea }, 'mac')).toBe('open-shortcuts')
    expect(matchGlobalShortcut({ key: '.', ctrlKey: true, target: nonEmptyInput }, 'other')).toBe('toggle-panel')

    // Alt+↑/↓ and Alt+Shift+↑/↓ blocked in non-empty text fields, allowed in empty text fields & non-text controls
    expect(matchGlobalShortcut({ key: 'ArrowDown', altKey: true, target: nonEmptyTextarea }, 'mac')).toBeNull()
    expect(matchGlobalShortcut({ key: 'ArrowUp', altKey: true, target: nonEmptyInput }, 'other')).toBeNull()
    expect(
      matchGlobalShortcut({ key: 'ArrowDown', altKey: true, shiftKey: true, target: nonEmptyEditable }, 'mac'),
    ).toBeNull()
    expect(matchGlobalShortcut({ key: 'ArrowDown', altKey: true, target: emptyTextarea }, 'mac')).toBe('nav-next')
    expect(matchGlobalShortcut({ key: 'ArrowUp', altKey: true, target: emptyInput }, 'other')).toBe('nav-prev')
    expect(
      matchGlobalShortcut({ key: 'ArrowDown', altKey: true, shiftKey: true, target: checkbox }, 'other'),
    ).toBe('nav-next-unread')

    // Composer ↑ only when empty
    expect(matchComposerShortcut({ key: 'ArrowUp' }, true)).toBe('composer-focus-latest')
    expect(matchComposerShortcut({ key: 'ArrowUp' }, false)).toBeNull()
    expect(matchComposerShortcut({ key: 'Enter' }, false)).toBe('composer-send')
    expect(matchComposerShortcut({ key: 'Enter', shiftKey: true }, false)).toBe('composer-newline')
  })

  it('enforces row-target rule: row keys act only when the row itself is the event target', () => {
    const row = makeTarget({ tagName: 'ARTICLE' })
    const innerButton = makeTarget({ tagName: 'BUTTON' })

    expect(matchMessageRowShortcut({ key: 'ArrowUp', target: row, currentTarget: row })).toBe('message-prev')
    expect(matchMessageRowShortcut({ key: 'ArrowDown', target: row, currentTarget: row })).toBe('message-next')
    expect(matchMessageRowShortcut({ key: 'Home', target: row, currentTarget: row })).toBe('message-first')
    expect(matchMessageRowShortcut({ key: 'End', target: row, currentTarget: row })).toBe('message-last')
    expect(matchMessageRowShortcut({ key: 'Enter', target: row, currentTarget: row })).toBe('message-open-replies')
    expect(matchMessageRowShortcut({ key: 'r', target: row, currentTarget: row })).toBe('message-open-replies')
    expect(matchMessageRowShortcut({ key: 'R', target: row, currentTarget: row })).toBe('message-open-replies')
    expect(matchMessageRowShortcut({ key: 'Escape', target: row, currentTarget: row })).toBe('close-layer')

    // Child control inside the row must never trigger row keys
    for (const key of ['ArrowUp', 'ArrowDown', 'Home', 'End', 'Enter', 'r', 'R', 'Escape']) {
      expect(matchMessageRowShortcut({ key, target: innerButton, currentTarget: row })).toBeNull()
    }
  })

  it('never overrides browser, OS or screen-reader shortcuts listed in docs/ui.md §9', () => {
    const reserved = [
      { key: 'w', metaKey: true },
      { key: 't', metaKey: true },
      { key: 'n', metaKey: true },
      { key: 'l', metaKey: true },
      { key: 'r', metaKey: true },
      { key: 'f', metaKey: true },
      { key: '[', metaKey: true },
      { key: ']', metaKey: true },
      { key: 'w', ctrlKey: true },
      { key: 't', ctrlKey: true },
      { key: 'n', ctrlKey: true },
      { key: 'l', ctrlKey: true },
      { key: 'r', ctrlKey: true },
      { key: 'f', ctrlKey: true },
      { key: '[', ctrlKey: true },
      { key: ']', ctrlKey: true },
      { key: 'ArrowLeft', altKey: true },
      { key: 'ArrowRight', altKey: true },
      { key: 'Tab' },
      { key: 'Tab', shiftKey: true },
      { key: 'F6' },
      { key: 'F6', shiftKey: true },
    ]
    for (const event of reserved) {
      expect(matchGlobalShortcut(event, 'mac')).toBeNull()
      expect(matchGlobalShortcut(event, 'other')).toBeNull()
    }
  })
})
