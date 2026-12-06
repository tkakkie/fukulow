import { sectionGroupKey } from './column-navigation'
import { resolveDeleteFocusTargets } from './section-ui'

export type PendingFocusIntent =
  | { kind: 'section-move'; sectionId: string; direction: 'up' | 'down' }
  | { kind: 'channel-move-order'; channelId: string; direction: 'up' | 'down' }
  | { kind: 'channel-move-group'; channelId: string; destinationKey: string }
  | {
      kind: 'section-delete'
      deletedId: string
      nextSectionIds: readonly string[]
      prevSectionIds: readonly string[]
    }

export type PendingFocusPlan = {
  ticks: 1 | 2
  selectors: readonly string[]
}

export type PendingFocusLayout = {
  readonly customGroupIds: readonly string[]
  readonly otherIsVisible: boolean
}

// Wait two ticks for dialog-driven mutations so restoration runs after Dialog's close focus restoration.
const PENDING_FOCUS_PLANS: {
  [K in PendingFocusIntent['kind']]: (
    intent: Extract<PendingFocusIntent, { kind: K }>,
    layout: PendingFocusLayout,
  ) => PendingFocusPlan
} = {
  'section-move': (p) => ({
    ticks: 1,
    selectors: [
      `[data-testid="section-move-${p.direction}-${CSS.escape(p.sectionId)}"]`,
      `[data-section-heading="${CSS.escape(p.sectionId)}"]`,
    ],
  }),
  'channel-move-order': (p) => ({
    ticks: 1,
    selectors: [
      `[data-testid="channel-move-${p.direction}-${CSS.escape(p.channelId)}"]`,
      `[data-channel-id="${CSS.escape(p.channelId)}"] .ui-list-row`,
    ],
  }),
  'channel-move-group': (p) => ({
    ticks: 2,
    selectors: [
      `[data-channel-id="${CSS.escape(p.channelId)}"] .ui-list-row`,
      `[data-section-heading="${CSS.escape(p.destinationKey)}"]`,
    ],
  }),
  'section-delete': (p, layout) => ({
    ticks: 2,
    selectors: resolveDeleteFocusTargets(
      layout.customGroupIds,
      p.nextSectionIds,
      p.prevSectionIds,
      layout.otherIsVisible,
    ).flatMap((target) => {
      if (target.kind === 'section') return [`[data-section-heading="${CSS.escape(target.id)}"]`]
      if (target.kind === 'other') return [`[data-section-heading="${sectionGroupKey(null)}"]`]
      return []
    }),
  }),
}

/** Maps a personal-section edit focus intent to its post-layout DOM focus restoration plan. */
export function buildPendingFocusPlan(
  intent: PendingFocusIntent,
  layout: PendingFocusLayout,
): PendingFocusPlan {
  switch (intent.kind) {
    case 'section-move':
      return PENDING_FOCUS_PLANS['section-move'](intent, layout)
    case 'channel-move-order':
      return PENDING_FOCUS_PLANS['channel-move-order'](intent, layout)
    case 'channel-move-group':
      return PENDING_FOCUS_PLANS['channel-move-group'](intent, layout)
    case 'section-delete':
      return PENDING_FOCUS_PLANS['section-delete'](intent, layout)
  }
}
