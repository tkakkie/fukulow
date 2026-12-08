import { createSubscriber } from 'svelte/reactivity'
import type { Message } from './api'
import type { MessageEditController } from './message-edit'

export function messageEditAdapter(controller: MessageEditController) {
  const subscribe = createSubscriber(update => controller.subscribe(update))
  return {
    writesEnabled: controller.writesEnabled,
    get state() {
      subscribe()
      return controller.get()
    },
    get pendingSwitch() {
      subscribe()
      return controller.getPendingSwitch()
    },
    start: (channelId: string, message: Pick<Message, 'id' | 'version' | 'body' | 'deleted'>) =>
      controller.start(channelId, message),
    confirmSwitch: () => controller.confirmSwitch(),
    cancelSwitch: () => controller.cancelSwitch(),
    setDraft: (text: string) => controller.setDraft(text),
    save: () => controller.save(),
    cancel: () => controller.cancel(),
    observeMessage: (channelId: string, message: Pick<Message, 'id' | 'version' | 'body' | 'deleted'>) =>
      controller.observeMessage(channelId, message),
    onNavigate: (channelId: string | undefined) => controller.onNavigate(channelId),
  }
}

export type MessageEditAdapter = ReturnType<typeof messageEditAdapter>
