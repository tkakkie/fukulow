import { createSubscriber } from 'svelte/reactivity'
import type { MessageDeleteController, MessageDeleteTarget } from './message-delete'

export function messageDeleteAdapter(controller: MessageDeleteController) {
  const subscribe = createSubscriber(update => controller.subscribe(update))
  return {
    writesEnabled: controller.writesEnabled,
    get state() {
      subscribe()
      return controller.get()
    },
    open: (channelId: string, message: MessageDeleteTarget, senderName: string) =>
      controller.open(channelId, message, senderName),
    confirm: () => controller.confirm(),
    cancel: () => controller.cancel(),
    observeMessage: (channelId: string, message: MessageDeleteTarget) =>
      controller.observeMessage(channelId, message),
    onNavigate: (channelId: string | undefined) => controller.onNavigate(channelId),
  }
}

export type MessageDeleteAdapter = ReturnType<typeof messageDeleteAdapter>
