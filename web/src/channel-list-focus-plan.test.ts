import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildPendingFocusPlan, resolvePendingFocusTargets } from './channel-list-focus-plan'
import { sectionGroupKey } from './column-navigation'

describe('buildPendingFocusPlan', () => {
  beforeEach(() => {
    vi.stubGlobal('CSS', {
      escape: (value: string) => value.replace(/["\\]/g, '\\$&'),
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('targets move button then section heading with escaped IDs for section-move', () => {
    expect(
      buildPendingFocusPlan(
        { kind: 'section-move', sectionId: 'sec"1', direction: 'up' },
        { customGroupIds: ['sec"1'], otherIsVisible: false },
      ),
    ).toEqual({
      selectors: [
        '[data-testid="section-move-up-sec\\"1"]',
        '[data-section-heading="sec\\"1"]',
      ],
    })
  })

  it('targets move button then channel row for channel-move-order', () => {
    expect(
      buildPendingFocusPlan(
        { kind: 'channel-move-order', channelId: 'ch\\2', direction: 'down' },
        { customGroupIds: [], otherIsVisible: true },
      ),
    ).toEqual({
      selectors: [
        '[data-testid="channel-move-down-ch\\\\2"]',
        '[data-channel-id="ch\\\\2"] .ui-list-row',
      ],
    })
  })

  it('targets moved channel row then destination heading for channel-move-group', () => {
    expect(
      buildPendingFocusPlan(
        { kind: 'channel-move-group', channelId: 'ch1', destinationKey: sectionGroupKey(null) },
        { customGroupIds: ['s1'], otherIsVisible: true },
      ),
    ).toEqual({
      selectors: [
        '[data-channel-id="ch1"] .ui-list-row',
        `[data-section-heading="${sectionGroupKey(null)}"]`,
      ],
    })
  })

  it('maps surviving neighbors and Other Channels to heading selectors for section-delete', () => {
    expect(
      buildPendingFocusPlan(
        { kind: 'section-delete', deletedId: 's2', nextSectionIds: ['s3', 's4'], prevSectionIds: ['s1'] },
        { customGroupIds: ['s1', 's4'], otherIsVisible: true },
      ),
    ).toEqual({
      selectors: [
        '[data-section-heading="s4"]',
        `[data-section-heading="${sectionGroupKey(null)}"]`,
        '[data-section-heading="s1"]',
      ],
    })

    expect(
      buildPendingFocusPlan(
        { kind: 'section-delete', deletedId: 's1', nextSectionIds: [], prevSectionIds: [] },
        { customGroupIds: [], otherIsVisible: false },
      ),
    ).toEqual({
      selectors: [],
    })
  })

  it('resolves candidates and fallbacks lazily in selector and fallback order', () => {
    const queried: string[] = []
    const targetsBySelector = new Map<string, HTMLElement>([
      ['[data-testid="section-move-up-s1"]', { id: 'btn' } as HTMLElement],
      ['[data-section-heading="s1"]', { id: 'heading-s1' } as HTMLElement],
      ['[data-section-heading]', { id: 'first-heading' } as HTMLElement],
      ['.section-channel-list__toolbar button', { id: 'toolbar-btn' } as HTMLElement],
    ])
    const container = {
      querySelector: <E extends Element = Element>(sel: string) => {
        queried.push(sel)
        return (targetsBySelector.get(sel) ?? null) as E | null
      },
    }
    const heading = { focus: vi.fn() }
    const getHeading = vi.fn(() => heading)

    const resolved = resolvePendingFocusTargets(
      { kind: 'section-move', sectionId: 's1', direction: 'up' },
      { customGroupIds: ['s1'], otherIsVisible: false },
      () => container,
      getHeading,
    )

    // No DOM queries happen until individual thunks are evaluated.
    expect(queried).toEqual([])
    expect(getHeading).not.toHaveBeenCalled()

    const evalCandidate = (c: (typeof resolved.candidates)[number]) => (typeof c === 'function' ? c() : c)
    expect(resolved.candidates).toHaveLength(2)
    expect(evalCandidate(resolved.candidates[0]!)).toBe(targetsBySelector.get('[data-testid="section-move-up-s1"]'))
    expect(queried).toEqual(['[data-testid="section-move-up-s1"]'])

    expect(evalCandidate(resolved.candidates[1]!)).toBe(targetsBySelector.get('[data-section-heading="s1"]'))
    expect(queried).toEqual([
      '[data-testid="section-move-up-s1"]',
      '[data-section-heading="s1"]',
    ])

    expect(resolved.fallback).toHaveLength(3)
    expect(evalCandidate(resolved.fallback[0]!)).toBe(heading)
    expect(getHeading).toHaveBeenCalledTimes(1)
    expect(evalCandidate(resolved.fallback[1]!)).toBe(targetsBySelector.get('[data-section-heading]'))
    expect(evalCandidate(resolved.fallback[2]!)).toBe(targetsBySelector.get('.section-channel-list__toolbar button'))
    expect(queried).toEqual([
      '[data-testid="section-move-up-s1"]',
      '[data-section-heading="s1"]',
      '[data-section-heading]',
      '.section-channel-list__toolbar button',
    ])
  })
})
