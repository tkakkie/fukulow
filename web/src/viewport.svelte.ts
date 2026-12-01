import { createSubscriber } from 'svelte/reactivity'
import { createViewportController } from './viewport-controller'

export function viewportAdapter(options?: Parameters<typeof createViewportController>[0]) {
  const controller = createViewportController(options)
  const subscribe = createSubscriber(controller.subscribe)
  return {
    controller,
    get pinned() {
      subscribe()
      return controller.pinned
    },
  }
}
