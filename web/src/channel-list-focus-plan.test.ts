import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildPendingFocusPlan } from './channel-list-focus-plan'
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

  it('waits 1 tick for section-move and targets move button then section heading with escaped IDs', () => {
    expect(
      buildPendingFocusPlan(
        { kind: 'section-move', sectionId: 'sec"1', direction: 'up' },
        { customGroupIds: ['sec"1'], otherIsVisible: false },
      ),
    ).toEqual({
      ticks: 1,
      selectors: [
        '[data-testid="section-move-up-sec\\"1"]',
        '[data-section-heading="sec\\"1"]',
      ],
    })
  })

  it('waits 1 tick for channel-move-order and targets move button then channel row', () => {
    expect(
      buildPendingFocusPlan(
        { kind: 'channel-move-order', channelId: 'ch\\2', direction: 'down' },
        { customGroupIds: [], otherIsVisible: true },
      ),
    ).toEqual({
      ticks: 1,
      selectors: [
        '[data-testid="channel-move-down-ch\\\\2"]',
        '[data-channel-id="ch\\\\2"] .ui-list-row',
      ],
    })
  })

  it('waits 2 ticks for channel-move-group and targets moved channel row then destination heading', () => {
    expect(
      buildPendingFocusPlan(
        { kind: 'channel-move-group', channelId: 'ch1', destinationKey: sectionGroupKey(null) },
        { customGroupIds: ['s1'], otherIsVisible: true },
      ),
    ).toEqual({
      ticks: 2,
      selectors: [
        '[data-channel-id="ch1"] .ui-list-row',
        `[data-section-heading="${sectionGroupKey(null)}"]`,
      ],
    })
  })

  it('waits 2 ticks for section-delete and maps surviving neighbors and Other Channels to heading selectors', () => {
    expect(
      buildPendingFocusPlan(
        { kind: 'section-delete', deletedId: 's2', nextSectionIds: ['s3', 's4'], prevSectionIds: ['s1'] },
        { customGroupIds: ['s1', 's4'], otherIsVisible: true },
      ),
    ).toEqual({
      ticks: 2,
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
      ticks: 2,
      selectors: [],
    })
  })
})
