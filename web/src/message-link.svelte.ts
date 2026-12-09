import { createSubscriber } from 'svelte/reactivity'
import type { MessageLinkController } from './message-link'

export function messageLinkAdapter(controller: MessageLinkController) {
  const subscribe = createSubscriber(update => controller.subscribe(update))
  return {
    get state() { subscribe(); return controller.get() },
    sync: controller.sync,
    retry: controller.retry,
  }
}

export type MessageLinkAdapter = ReturnType<typeof messageLinkAdapter>
