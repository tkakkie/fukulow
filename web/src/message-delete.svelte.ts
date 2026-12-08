import { createSubscriber } from 'svelte/reactivity'
import type { Message } from './api'
import type { MessageDeleteController } from './message-delete'

export function messageDeleteAdapter(controller: MessageDeleteController) {
  const subscribe = createSubscriber(update => controller.subscribe(update))
  return {
    writesEnabled: controller.writesEnabled,
    get state() {
      subscribe()
      return controller.get()
    },
    open: (channelId: string, message: Pick<Message, 'id' | 'version' | 'body' | 'deleted'>, senderName: string) =>
      controller.open(channelId, message, senderName),
    confirm: () => controller.confirm(),
    cancel: () => controller.cancel(),
    observeMessage: (channelId: string, message: Pick<Message, 'id' | 'version' | 'body' | 'deleted'>) =>
      controller.observeMessage(channelId, message),
    onNavigate: (channelId: string | undefined) => controller.onNavigate(channelId),
  }
}

export type MessageDeleteAdapter = ReturnType<typeof messageDeleteAdapter>
