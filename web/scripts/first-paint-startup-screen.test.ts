import { describe, expect, it } from 'vitest'
import { classifyStartupScreen, screenSequence } from './first-paint-startup-screen.ts'

const selectors = {
  loading: '.app-fallback, .auth-shell .ui-skeleton',
  list: '.section-channel-list, .channel-list',
  error: '[role="alert"], .ui-status-banner--danger .ui-status-banner__message',
  signin: '.auth-shell form.auth-form input[autocomplete="current-password"]',
}

function node(textContent = '', visible = true, top = 10) {
  return {
    textContent,
    checkVisibility: () => visible,
    getBoundingClientRect: () => ({ top, bottom: top + 15, left: 0, right: 20, width: 20, height: 15 }),
  }
}

function dom(items: Record<string, Array<ReturnType<typeof node>>> = {}) {
  return {
    defaultView: { innerWidth: 100, innerHeight: 100 },
    querySelectorAll: (selector: string) => items[selector] ?? [],
  } as unknown as Document
}

describe('first-paint startup screen', () => {
  it('classifies blank, loading, Channel list, Timeline, error, and signed-out', () => {
    expect(classifyStartupScreen(dom(), false)).toBe('blank')
    expect(classifyStartupScreen(dom({ [selectors.loading]: [node()] }), false)).toBe('loading')
    const list = { [selectors.list]: [node()], [selectors.loading]: [node()] }
    expect(classifyStartupScreen(dom(list), false)).toBe('channel-list')
    expect(classifyStartupScreen(dom(list), true)).toBe('timeline')
    expect(classifyStartupScreen(dom({ ...list, [selectors.error]: [node('Server error')] }), true)).toBe('error')
    expect(classifyStartupScreen(dom({ [selectors.signin]: [node()] }), false)).toBe('signed-out')
  })

  it('ignores hidden, off-screen, and empty alert elements', () => {
    const doc = dom({
      [selectors.error]: [node('hidden', false), node('out of view', true, 300), node(' ')],
      [selectors.signin]: [node('', false)],
      [selectors.list]: [node()],
    })
    expect(classifyStartupScreen(doc, false)).toBe('channel-list')
  })

  it('coalesces repeated samples, preserves re-entry, and computes durations through the cap', () => {
    const states = screenSequence([
      { atMs: 50, state: 'loading' },
      { atMs: 100, state: 'error' },
      { atMs: 150, state: 'error' },
      { atMs: 200, state: 'channel-list' },
      { atMs: 250, state: 'error' },
      { atMs: 20_050, state: 'timeline' },
    ], 20_000)
    expect(states).toEqual([
      { state: 'blank', startMs: 0, durationMs: 50 },
      { state: 'loading', startMs: 50, durationMs: 50 },
      { state: 'error', startMs: 100, durationMs: 100 },
      { state: 'channel-list', startMs: 200, durationMs: 50 },
      { state: 'error', startMs: 250, durationMs: 19_750 },
    ])
  })
})
