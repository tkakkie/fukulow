import { createSubscriber } from 'svelte/reactivity'
import type { SavedMessagesController } from './saved-messages'

export function savedMessagesAdapter(controller: SavedMessagesController) {
  const subscribe = createSubscriber(update => controller.subscribe(update))
  return {
    get state() {
      subscribe()
      return controller.get()
    },
    isSaved: (messageId: string) => {
      subscribe()
      return controller.isSaved(messageId)
    },
    isPending: (messageId: string) => {
      subscribe()
      return controller.isPending(messageId)
    },
    loadAfterFirstPaint: () => controller.loadAfterFirstPaint(),
    openView: () => controller.openView(),
    closeView: () => controller.closeView(),
    retryList: () => controller.retryList(),
    loadMore: () => controller.loadMore(),
    save: (channelId: string, messageId: string) => controller.save(channelId, messageId),
    unsave: (channelId: string, messageId: string) => controller.unsave(channelId, messageId),
    toggleSave: (channelId: string, messageId: string) => controller.toggleSave(channelId, messageId),
    dismissActionError: () => controller.dismissActionError(),
    clearUnavailable: () => controller.clearUnavailable(),
    resolveMissingContext: (
      channelIds: readonly string[],
      topics: readonly { channelId: string; topicId: string }[],
    ) => controller.resolveMissingContext(channelIds, topics),
  }
}

export type SavedMessagesAdapter = ReturnType<typeof savedMessagesAdapter>
