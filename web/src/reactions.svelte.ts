import { createSubscriber } from 'svelte/reactivity'
import type { Message, ReactionEmoji } from './api'
import type { ReactionsController } from './reactions'
import type { ReactorListController } from './reactor-list'

export function reactionsAdapter(controller: ReactionsController) {
  const subscribe = createSubscriber(update => controller.subscribe(update))
  return {
    writesEnabled: controller.writesEnabled,
    displayReactions(channelId: string, message: Pick<Message, 'id' | 'deleted' | 'reactions' | 'my_reactions'>) {
      subscribe()
      return controller.displayReactions(channelId, message)
    },
    errorFor(channelId: string, messageId: string) {
      subscribe()
      return controller.errorFor(channelId, messageId)
    },
    toggle: (channelId: string, message: Pick<Message, 'id' | 'deleted' | 'reactions' | 'my_reactions'>, emoji: ReactionEmoji) =>
      controller.toggle(channelId, message, emoji),
    clearError: controller.clearError,
  }
}

export type ReactionsAdapter = ReturnType<typeof reactionsAdapter>

export function reactorListAdapter(controller: ReactorListController) {
  const subscribe = createSubscriber(update => controller.subscribe(update))
  return {
    get state() {
      subscribe()
      return controller.get()
    },
    open: controller.open,
    loadMore: controller.loadMore,
    retry: controller.retry,
    close: controller.close,
  }
}

export type ReactorListAdapter = ReturnType<typeof reactorListAdapter>
