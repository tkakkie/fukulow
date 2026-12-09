import type { Message } from './api'
import type { Navigation } from './navigation'
import type { createNavigationTargets } from './navigation-targets'
import type { Replies } from './replies'
import type { SearchAnchorView } from './search-anchor-view'
import type { TimelineState } from './sync'
import { resolveReplyAnchor } from './workspace-routing'
import { mergeMessageState } from './identity-order'

type ReplyState = Pick<ReturnType<Replies['get']>, 'anchor' | 'rootId' | 'unavailable'>
type NavigationTargets = ReturnType<ReturnType<typeof createNavigationTargets>['get']>
type RouteReply = Pick<NavigationTargets['reply'], 'status' | 'anchor' | 'targetId'>

export function resolveWorkspaceReplyAnchor(
  searchReply: boolean,
  searchAnchor: () => Message | undefined,
  inMemoryAnchor: () => Message | null,
  routeAnchor: () => Message | undefined,
): Message | null {
  return (searchReply ? searchAnchor() : inMemoryAnchor() ?? routeAnchor()) ?? null
}

export function resolveReplyTarget(
  searchReply: boolean,
  searchView: () => SearchAnchorView | undefined,
  routeReply: () => RouteReply | undefined,
  activeReplyMessageId: () => string | null,
): Pick<RouteReply, 'status' | 'anchor'> {
  if (searchReply) {
    const view = searchView()
    return { status: view?.status === 'missing' ? 'unavailable' : view?.status ?? 'loading', anchor: view?.reply }
  }
  const reply = routeReply()
  return reply && (!reply.targetId || reply.targetId === activeReplyMessageId()) ? reply : { status: 'idle' }
}

export function createWorkspaceReplies(anchor: { get(): Message | null; set(message: Message | null): void }) {
  // A cold descendant URL can resolve to its root before its own body is paged in.
  let openedReplyTarget = ''
  return {
    resolveInMemory(input: Omit<Parameters<typeof resolveReplyAnchor>[0], 'lastOpenedAnchor'>) {
      return resolveReplyAnchor({ ...input, lastOpenedAnchor: anchor.get })
    },
    sync(input: {
      replies: { open(message: Message): unknown; dismiss(): unknown } | null
      selected: () => { id: string } | undefined
      activeReplyMessageId: () => string | null
      state: () => ReplyState | null
      organizationUnavailable: () => boolean
      timelineStatus: () => TimelineState['status'] | undefined
      resolvedAnchor: () => Message | null
    }) {
      const { replies } = input
      if (!replies) return
      const selected = input.selected()
      const messageId = input.activeReplyMessageId()
      const state = input.state()
      const remembered = anchor.get()
      if (remembered) {
        const current = state?.anchor
        if (!messageId || remembered.channel_id !== selected?.id || input.organizationUnavailable() || state?.unavailable) anchor.set(null)
        else if (current?.id === remembered.id) {
          const updated = mergeMessageState(remembered, current)
          if (updated !== remembered) anchor.set(updated)
        }
      }
      if (!selected) return
      if (!messageId) {
        openedReplyTarget = ''
        if (input.state()?.anchor) replies.dismiss()
        return
      }
      // Track timeline status so a Reply can open once its Channel is watched.
      if (input.organizationUnavailable() || input.timelineStatus() === 'unavailable' || input.state()?.unavailable) return

      const message = input.resolvedAnchor()
      if (!message || message.channel_id !== selected.id) return
      const targetRootId = message.reply_root_id ?? message.id
      const targetKey = `${selected.id}:${messageId}`
      if (state?.anchor && state.rootId === targetRootId && openedReplyTarget === targetKey) return
      openedReplyTarget = targetKey
      void replies.open(message)
    },
    open(message: Message, openChain: (message: Message) => unknown, navigate: Navigation['navigate'], opener?: HTMLElement | null) {
      anchor.set(message)
      openedReplyTarget = `${message.channel_id}:${message.id}`
      void openChain(message)
      navigate({ type: 'reply', messageId: message.id }, opener)
    },
  }
}
