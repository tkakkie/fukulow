import { createSubscriber } from 'svelte/reactivity'
import {
  createChannelListSections,
  type ChannelListSections,
  type ChannelListSectionsHost,
  type ChannelListSectionsState,
} from './channel-list-sections'

export { findAuthorizedChannel } from './channel-list-sections'
export type {
  ChannelListSections,
  ChannelListSectionsHost,
  ChannelListSectionsMutations,
  ChannelListSectionsState,
  DialogIntent,
  PendingFocusSyncSnapshot,
} from './channel-list-sections'

/**
 * Thin reactive adapter over the personal-section editing controller for `ChannelList`.
 * `createSubscriber` notifies Svelte when to re-read and releases its listener with the last observer.
 */
export function channelListSectionsAdapter(host: ChannelListSectionsHost) {
  const controller = createChannelListSections(host)
  const subscribe = createSubscriber((update) => controller.subscribe(update))
  return {
    get state(): ChannelListSectionsState {
      subscribe()
      return controller.get()
    },
    openDialog: controller.openDialog,
    closeDialog: controller.closeDialog,
    clearDialog: controller.clearDialog,
    clearDialogError: controller.clearDialogError,
    clearInlineError: controller.clearInlineError,
    createSection: controller.createSection,
    renameSection: controller.renameSection,
    deleteSection: controller.deleteSection,
    moveChannel: controller.moveChannel,
    reorderSection: controller.reorderSection,
    reorderChannel: controller.reorderChannel,
    syncPendingFocus: controller.syncPendingFocus,
    destroy: controller.destroy,
  }
}

export type ChannelListSectionsAdapter = ReturnType<typeof channelListSectionsAdapter>
