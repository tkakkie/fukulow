import type { FocusableTarget } from './focus-management'
import { createPendingFocus, defaultFocusDocument, type FocusDocument } from './pending-focus'

export type MainTimelineFocusStatus = 'loading' | 'ready' | 'error' | 'unavailable'

/**
 * Classifies whether the returning Channel's main timeline is still loading Topic lines,
 * definitively ready, errored, or unavailable (`docs/ui.md` §2, §5).
 */
export function resolveMainTimelineFocusStatus(options: {
  channelListStatus: 'loading' | 'ready' | 'error'
  hasSelectedTimeline: boolean
  organizationUnavailable: boolean
  timelineStatus: 'loading' | 'ready' | 'unavailable' | 'error' | null
  hasTopics: boolean
  topicsMain: { readonly asOfSeq?: number; readonly loading: boolean; readonly error: boolean } | null
  topicsUnavailable: boolean
  topicPendingSend: boolean
  awaitingInitialSenders?: boolean
  positioning?: boolean
}): MainTimelineFocusStatus {
  if (options.organizationUnavailable || options.timelineStatus === 'unavailable' || options.topicsUnavailable) {
    return 'unavailable'
  }
  if (!options.hasSelectedTimeline) {
    return options.channelListStatus === 'error' ? 'error' : 'loading'
  }
  if (options.timelineStatus === 'error') {
    return 'error'
  }
  if (options.timelineStatus === null || options.timelineStatus === 'loading') {
    return 'loading'
  }
  if (options.hasTopics) {
    if (!options.topicsMain) return 'loading'
    if (options.topicsMain.asOfSeq === undefined) {
      return options.topicsMain.error ? 'error' : 'loading'
    }
  }
  if (options.topicPendingSend || options.awaitingInitialSenders || options.positioning) {
    return 'loading'
  }
  return 'ready'
}

export type TopicSummaryFocusStepResult = 'focused_summary' | 'focused_composer' | 'waiting' | 'cancelled'

/**
 * Coordinates `topic-summary` return focus across remounted Channel timelines (`docs/ui.md` §2):
 * focuses the returning Topic's summary line as soon as it renders for the active navigation revision,
 * falls back to the Composer only once the main timeline is ready (with the Topic line absent) or errored/unavailable,
 * and cancels immediately if navigation advances or the user moves focus elsewhere.
 */
export function createTopicSummaryFocusController(
  getDoc: () => FocusDocument | null = defaultFocusDocument,
) {
  type Pending = {
    revision: number
    topicId: string | null
    token: number
  }

  let pending: Pending | null = null
  let lastHandledRevision = -1

  const pendingFocus = createPendingFocus({
    getDoc,
    onUserCancel: () => {
      if (pending) {
        lastHandledRevision = pending.revision
        pending = null
      }
    },
  })

  const clearPending = () => {
    pendingFocus.cancel()
    pending = null
  }

  return {
    syncNavigation(snapshot: { revision: number; focus: string }, returningTopicId: string | null): void {
      if (snapshot.focus !== 'topic-summary') {
        clearPending()
        return
      }
      if (pending?.revision === snapshot.revision || lastHandledRevision === snapshot.revision) {
        return
      }
      const token = pendingFocus.begin()
      if (token === 0) {
        pending = null
        return
      }
      pending = {
        revision: snapshot.revision,
        topicId: returningTopicId,
        token,
      }
    },

    isPending(revision: number): boolean {
      return pending !== null && pending.revision === revision && pendingFocus.isActive(pending.token)
    },

    step(options: {
      revision: number
      status: MainTimelineFocusStatus
      findSummary: (topicId: string) => FocusableTarget | null | undefined
      composer: FocusableTarget | null | undefined
    }): TopicSummaryFocusStepResult {
      if (!pending || pending.revision !== options.revision || !pendingFocus.isActive(pending.token)) {
        return 'cancelled'
      }
      if (pendingFocus.hasUserMovedFocus(pending.token)) {
        lastHandledRevision = options.revision
        clearPending()
        return 'cancelled'
      }
      if (pending.topicId) {
        const topicId = pending.topicId
        if (
          pendingFocus.apply([() => options.findSummary(topicId)], {
            token: pending.token,
            keepPendingOnMiss: true,
          })
        ) {
          lastHandledRevision = options.revision
          pending = null
          return 'focused_summary'
        }
      }
      if (options.status === 'loading') {
        return 'waiting'
      }
      const token = pending.token
      lastHandledRevision = options.revision
      pending = null
      pendingFocus.apply([options.composer], { token })
      return 'focused_composer'
    },

    destroy(): void {
      pending = null
      pendingFocus.cancel()
    },
  }
}
