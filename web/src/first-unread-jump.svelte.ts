import { createSubscriber } from 'svelte/reactivity'
import {
  createFirstUnreadJumpController,
  type FirstUnreadJumpControllerOptions,
} from './first-unread-jump'

/** Layer-2 thin reactive adapter over `createFirstUnreadJumpController`. */
export function firstUnreadJumpAdapter(options: FirstUnreadJumpControllerOptions) {
  const controller = createFirstUnreadJumpController(options)
  const subscribe = createSubscriber((update) => controller.subscribe(update))
  return {
    controller,
    get state() {
      subscribe()
      return controller.get()
    },
    get direction() {
      subscribe()
      return controller.get().direction
    },
    get targetMessageId() {
      subscribe()
      return controller.get().targetMessageId
    },
    refresh: controller.refresh,
    jump: controller.jump,
    cancel: controller.cancel,
    destroy: controller.destroy,
  }
}
