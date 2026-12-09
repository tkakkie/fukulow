import { createSubscriber } from 'svelte/reactivity'
import type { EditOrigin, MessageEditController, MessageEditTarget } from './message-edit'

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
    start: (channelId: string, message: MessageEditTarget, origin: EditOrigin = 'timeline', originScopeId?: string | null) =>
      controller.start(channelId, message, origin, originScopeId),
    confirmSwitch: () => controller.confirmSwitch(),
    cancelSwitch: () => controller.cancelSwitch(),
    setDraft: (text: string) => controller.setDraft(text),
    save: () => controller.save(),
    cancel: () => controller.cancel(),
    observeMessage: (channelId: string, message: MessageEditTarget) =>
      controller.observeMessage(channelId, message),
    onNavigate: (channelId: string | undefined) => controller.onNavigate(channelId),
  }
}

export type MessageEditAdapter = ReturnType<typeof messageEditAdapter>
