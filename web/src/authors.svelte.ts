import { createSubscriber } from 'svelte/reactivity'
import type { createAuthors } from './authors'

export function authorsAdapter(controller: ReturnType<typeof createAuthors>) {
  const subscribe = createSubscriber(update => controller.subscribe(update))
  return {
    get identities() { subscribe(); return controller.get() },
    isPending(id: string) { subscribe(); return controller.isPending(id) },
    isInitialDisplayTimedOut(key: string) { subscribe(); return controller.isInitialDisplayTimedOut(key) },
    isInitialDisplayReady(key: string, senderIds: readonly string[]) { subscribe(); return controller.isInitialDisplayReady(key, senderIds) },
    syncInitialDisplay: controller.syncInitialDisplay,
    mentionName: (...args: Parameters<typeof controller.mentionName>) => { subscribe(); return controller.mentionName(...args) },
    seed: controller.seed,
    watch: controller.watch,
    selectChannel: controller.selectChannel,
    confirmInitialSubscription: controller.confirmInitialSubscription,
    invalidate: controller.invalidate,
    retry: controller.retry,
  }
}
