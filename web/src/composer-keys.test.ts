import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse, type AST } from 'svelte/compiler'
import { describe, expect, it } from 'vitest'
import {
  IME_COMPOSING_KEY_CODE,
  emojiKey,
  isImeComposing,
  isRepeatedSubmitEnter,
  mentionKey,
  resolveRovingMessageId,
  shouldCloseOnEscape,
  shouldFocusLatestMessageOnArrowUp,
  shouldOpenRepliesFromRowKey,
  shouldSubmitOnEnter,
  shouldTogglePanelShortcut,
  stepMessageRowIndex,
  stepTabListKey,
} from './composer-keys'

const webDir = resolve(import.meta.dirname, '..')

describe('composer-keys: IME-safe Enter, Escape, shortcuts and ARIA tabs (docs/ui.md §6, §9)', () => {
  it('submits on plain Enter when not composing', () => {
    expect(shouldSubmitOnEnter({ key: 'Enter' })).toBe(true)
    expect(
      shouldSubmitOnEnter({
        key: 'Enter',
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        isComposing: false,
        keyCode: 13,
      }),
    ).toBe(true)
  })

  it('never submits while IME is composing via isComposing or keyCode/which 229', () => {
    expect(isImeComposing({ isComposing: true })).toBe(true)
    expect(isImeComposing({ isComposing: false, keyCode: IME_COMPOSING_KEY_CODE })).toBe(true)
    expect(isImeComposing({ isComposing: false, which: IME_COMPOSING_KEY_CODE })).toBe(true)
    expect(isImeComposing({ isComposing: false, keyCode: 13 })).toBe(false)

    expect(shouldSubmitOnEnter({ key: 'Enter', isComposing: true })).toBe(false)
    expect(shouldSubmitOnEnter({ key: 'Enter', isComposing: false, keyCode: 229 })).toBe(false)
    expect(shouldSubmitOnEnter({ key: 'Enter', isComposing: false, which: 229 })).toBe(false)
    expect(shouldSubmitOnEnter({ key: 'Process', keyCode: 229 })).toBe(false)
  })

  it('requires exact modifiers and ignores Shift+Enter (newline) and defaultPrevented', () => {
    expect(shouldSubmitOnEnter({ key: 'Enter', shiftKey: true })).toBe(false)
    expect(shouldSubmitOnEnter({ key: 'Enter', altKey: true })).toBe(false)
    expect(shouldSubmitOnEnter({ key: 'Enter', ctrlKey: true })).toBe(false)
    expect(shouldSubmitOnEnter({ key: 'Enter', metaKey: true })).toBe(false)
    expect(shouldSubmitOnEnter({ key: 'Enter', defaultPrevented: true })).toBe(false)
    expect(shouldSubmitOnEnter({ key: 'Enter', repeat: true })).toBe(false)
    expect(shouldSubmitOnEnter({ key: 'Enter', repeat: false })).toBe(true)
    expect(shouldSubmitOnEnter({ key: 'a' })).toBe(false)

    expect(isRepeatedSubmitEnter({ key: 'Enter', repeat: true })).toBe(true)
    expect(isRepeatedSubmitEnter({ key: 'Enter', repeat: false })).toBe(false)
    expect(isRepeatedSubmitEnter({ key: 'Enter' })).toBe(false)
    expect(isRepeatedSubmitEnter({ key: 'Enter', repeat: true, shiftKey: true })).toBe(false)
    expect(isRepeatedSubmitEnter({ key: 'Enter', repeat: true, isComposing: true })).toBe(false)
    expect(isRepeatedSubmitEnter({ key: 'Enter', repeat: true, defaultPrevented: true })).toBe(false)
  })

  it('handles Escape only when not composing and without modifiers or defaultPrevented', () => {
    expect(shouldCloseOnEscape({ key: 'Escape' })).toBe(true)
    expect(shouldCloseOnEscape({ key: 'Escape', isComposing: true })).toBe(false)
    expect(shouldCloseOnEscape({ key: 'Escape', keyCode: 229 })).toBe(false)
    expect(shouldCloseOnEscape({ key: 'Escape', shiftKey: true })).toBe(false)
    expect(shouldCloseOnEscape({ key: 'Escape', defaultPrevented: true })).toBe(false)
  })

  it('matches ⌘. / Ctrl+. panel shortcut only with exact modifier and not during IME composition', () => {
    expect(shouldTogglePanelShortcut({ key: '.', metaKey: true })).toBe(true)
    expect(shouldTogglePanelShortcut({ key: '.', ctrlKey: true })).toBe(true)
    expect(shouldTogglePanelShortcut({ key: '.', metaKey: true, ctrlKey: true })).toBe(false)
    expect(shouldTogglePanelShortcut({ key: '.', metaKey: true, shiftKey: true })).toBe(false)
    expect(shouldTogglePanelShortcut({ key: '.', metaKey: true, altKey: true })).toBe(false)
    expect(shouldTogglePanelShortcut({ key: '.', metaKey: true, isComposing: true })).toBe(false)
    expect(shouldTogglePanelShortcut({ key: '.', metaKey: true, keyCode: 229 })).toBe(false)
    expect(shouldTogglePanelShortcut({ key: '.', metaKey: true, defaultPrevented: true })).toBe(false)
    expect(shouldTogglePanelShortcut({ key: '.' })).toBe(false)
  })

  it('navigates ARIA tablist tabs with ArrowRight, ArrowLeft, Home and End', () => {
    const tabs = ['topics', 'overview', 'members'] as const
    expect(stepTabListKey(tabs, 'topics', { key: 'ArrowRight' })).toBe('overview')
    expect(stepTabListKey(tabs, 'members', { key: 'ArrowRight' })).toBe('topics')
    expect(stepTabListKey(tabs, 'topics', { key: 'ArrowLeft' })).toBe('members')
    expect(stepTabListKey(tabs, 'overview', { key: 'Home' })).toBe('topics')
    expect(stepTabListKey(tabs, 'topics', { key: 'End' })).toBe('members')
    expect(stepTabListKey(tabs, 'topics', { key: 'ArrowRight', isComposing: true })).toBeNull()
    expect(stepTabListKey(tabs, 'topics', { key: 'ArrowRight', shiftKey: true })).toBeNull()
    expect(stepTabListKey(tabs, 'topics', { key: 'Tab' })).toBeNull()
  })

  it('handles message list keyboard navigation: ArrowUp from empty Composer, row ArrowUp/ArrowDown, and Enter/R to open Replies', () => {
    expect(shouldFocusLatestMessageOnArrowUp({ key: 'ArrowUp' }, '')).toBe(true)
    expect(shouldFocusLatestMessageOnArrowUp({ key: 'ArrowUp' }, 'draft')).toBe(false)
    expect(shouldFocusLatestMessageOnArrowUp({ key: 'ArrowUp', isComposing: true }, '')).toBe(false)
    expect(shouldFocusLatestMessageOnArrowUp({ key: 'ArrowUp', shiftKey: true }, '')).toBe(false)
    expect(shouldFocusLatestMessageOnArrowUp({ key: 'ArrowDown' }, '')).toBe(false)

    expect(shouldOpenRepliesFromRowKey({ key: 'Enter' })).toBe(true)
    expect(shouldOpenRepliesFromRowKey({ key: 'r' })).toBe(true)
    expect(shouldOpenRepliesFromRowKey({ key: 'R' })).toBe(true)
    expect(shouldOpenRepliesFromRowKey({ key: 'r', metaKey: true })).toBe(false)
    expect(shouldOpenRepliesFromRowKey({ key: 'Enter', isComposing: true })).toBe(false)
    expect(shouldOpenRepliesFromRowKey({ key: 'Enter', keyCode: 229 })).toBe(false)
    expect(shouldOpenRepliesFromRowKey({ key: 'r', isComposing: true })).toBe(false)
    expect(shouldOpenRepliesFromRowKey({ key: 'r', keyCode: 229 })).toBe(false)
    expect(shouldOpenRepliesFromRowKey({ key: 'a' })).toBe(false)

    expect(stepMessageRowIndex(1, 3, { key: 'ArrowUp' })).toBe(0)
    expect(stepMessageRowIndex(0, 3, { key: 'ArrowUp' })).toBe(0)
    expect(stepMessageRowIndex(1, 3, { key: 'ArrowDown' })).toBe(2)
    expect(stepMessageRowIndex(2, 3, { key: 'ArrowDown' })).toBe(2)
    expect(stepMessageRowIndex(1, 3, { key: 'Home' })).toBe(0)
    expect(stepMessageRowIndex(1, 3, { key: 'End' })).toBe(2)
    expect(stepMessageRowIndex(0, 0, { key: 'ArrowUp' })).toBeNull()
    expect(stepMessageRowIndex(1, 3, { key: 'ArrowUp', isComposing: true })).toBeNull()
    expect(stepMessageRowIndex(1, 3, { key: 'ArrowUp', keyCode: 229 })).toBeNull()

    expect(resolveRovingMessageId([], null)).toBeNull()
    expect(resolveRovingMessageId(['m1', 'm2', 'm3'], null)).toBe('m3')
    expect(resolveRovingMessageId(['m1', 'm2', 'm3'], 'm1')).toBe('m1')
    expect(resolveRovingMessageId(['m1', 'm2', 'm3'], 'missing')).toBe('m3')
  })

  it('maps autocomplete keys for Mention (Enter) and Emoji (Enter/Tab) while respecting IME and modifiers', () => {
    expect(mentionKey({ key: 'Enter' })).toBe('accept')
    expect(mentionKey({ key: 'Tab' })).toBeNull()
    expect(mentionKey({ key: 'ArrowDown' })).toBe('next')
    expect(mentionKey({ key: 'ArrowUp' })).toBe('previous')
    expect(mentionKey({ key: 'Escape' })).toBe('dismiss')

    expect(emojiKey({ key: 'Enter' })).toBe('accept')
    expect(emojiKey({ key: 'Tab' })).toBe('accept')
    expect(emojiKey({ key: 'ArrowDown' })).toBe('next')
    expect(emojiKey({ key: 'ArrowUp' })).toBe('previous')
    expect(emojiKey({ key: 'Escape' })).toBe('dismiss')
    expect(emojiKey({ key: 'Tab', shiftKey: true })).toBeNull()
    expect(emojiKey({ key: 'Enter', isComposing: true })).toBeNull()
    expect(emojiKey({ key: 'Tab', keyCode: 229 })).toBeNull()
    expect(emojiKey({ key: 'Enter', defaultPrevented: true })).toBeNull()
  })

  it('wires IME-safe key handlers, Dialog focus trap and ARIA tabs in Svelte components', () => {
    const composerSrc = readFileSync(join(webDir, 'src/Composer.svelte'), 'utf8')
    expect(composerSrc).toMatch(/if\s*\(\s*shouldSubmitOnEnter\s*\(\s*e\s*\)\s*\)/)
    expect(composerSrc).not.toMatch(/e\.key\s*===\s*['"]Enter['"]/)

    const dialogSrc = readFileSync(join(webDir, 'src/ui/Dialog.svelte'), 'utf8')
    expect(dialogSrc).toContain('focusDialogOnOpen')
    expect(dialogSrc).toContain('stepDialogTab')
    expect(dialogSrc).toContain('restoreFocusAfterDialogClose')
    expect(dialogSrc).toContain('e.stopPropagation()')
    expect(dialogSrc).not.toContain('<svelte:window')

    const panelSrc = readFileSync(join(webDir, 'src/ui/Panel.svelte'), 'utf8')
    expect(panelSrc).toContain('role="tablist"')
    expect(panelSrc).toContain('role="tab"')
    expect(panelSrc).toContain('aria-controls={activeTab === tab.id ? `panel-tabpanel-${tab.id}` : undefined}')
    expect(panelSrc).not.toContain('aria-controls={`panel-tabpanel-${tab.id}`}')
    expect(panelSrc).toContain('role="tabpanel"')
    expect(panelSrc).toContain('tabindex={activeTab === tab.id ? 0 : -1}')
    expect(panelSrc).toContain('stepTabListKey')

    const workspaceSrc = readFileSync(join(webDir, 'src/Workspace.svelte'), 'utf8')
    const workspaceCommandsSrc = readFileSync(join(webDir, 'src/workspace-commands.ts'), 'utf8')
    expect(workspaceSrc).toContain('dispatchWorkspaceShortcut')
    expect(workspaceCommandsSrc).toContain('matchGlobalShortcut')
    expect(workspaceSrc).toContain('resolveSenderName: resolveSender')
    expect(workspaceSrc).toContain('resolveSkipLinkTargetId')
    expect(workspaceSrc).toContain('id="channel-content"')
    expect(workspaceSrc).toContain('id="main-content"')
    expect(workspaceSrc).toContain('id="panel-content"')
    expect(workspaceSrc).toContain('resolveMobileLevel(route, () => searchOpen)')
    const routingSrc = readFileSync(join(webDir, 'src/workspace-routing.ts'), 'utf8')
    expect(routingSrc).toContain(
      "const level: MobileLevel = !route?.channelId ? 'channels' : route.panel ? 'panel' : 'view'",
    )
    expect(workspaceSrc).not.toContain('左のフォーム')
    expect(workspaceSrc).not.toContain('トピックはまだありません。')

    const appSrc = readFileSync(join(webDir, 'src/App.svelte'), 'utf8')
    expect(appSrc).toContain('href={`#${skipTargetId}`}')
    expect(appSrc).toContain('bind:skipTargetId={workspaceSkipTargetId}')

    const messageRowSrc = readFileSync(join(webDir, 'src/ui/MessageRow.svelte'), 'utf8')
    expect(messageRowSrc).toContain('shouldOpenRepliesFromRowKey')
    const ast = parse(messageRowSrc, { modern: true })
    const article = ast.fragment.nodes.find(
      (node): node is AST.RegularElement => node.type === 'RegularElement' && node.name === 'article',
    )
    expect(article).toBeDefined()
    for (const attrName of ['tabindex', 'onfocus', 'onkeydown']) {
      const attr = article?.attributes.find(
        (a): a is AST.Attribute => a.type === 'Attribute' && a.name === attrName,
      )
      expect(attr, `<article> should have ${attrName}`).toBeDefined()
      const val = attr?.value
      const isExpression =
        (val !== undefined && typeof val === 'object' && !Array.isArray(val) && val.type === 'ExpressionTag') ||
        (Array.isArray(val) && val.length === 1 && val[0]?.type === 'ExpressionTag')
      expect(isExpression, `<article> ${attrName} should have an expression value`).toBe(true)
    }
    expect(messageRowSrc).not.toContain('addEventListener')
    expect(messageRowSrc).toContain('tabindex={-1}')
  })
})
