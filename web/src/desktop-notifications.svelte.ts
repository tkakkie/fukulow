import { createSubscriber } from 'svelte/reactivity'
import type { DesktopNotifications } from './desktop-notifications'

export function desktopNotificationsAdapter(controller: DesktopNotifications) {
  const subscribe = createSubscriber(controller.subscribe)
  return {
    get state() { subscribe(); return controller.get() },
    setEnabled: controller.setEnabled,
  }
}
