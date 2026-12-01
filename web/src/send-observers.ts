import type { SendTransition } from './protocol-types'

export type SendObserver = (transition: SendTransition) => void
export type SubmitReceipt =
  | { status: 'locally_rejected' }
  | { status: 'queued'; client_message_id: string; dispose: () => void }

export function createSendObservers() {
  const channels = new Map<string, Map<string, { token: symbol; observer: SendObserver }>>()
  return {
    watch(channel: string, id: string, observer: SendObserver) {
      let active = channels.get(channel)
      if (!active) {
        active = new Map()
        channels.set(channel, active)
      }
      const token = Symbol()
      active.set(id, { token, observer })
      return () => {
        const current = channels.get(channel)
        if (current?.get(id)?.token !== token) return
        current.delete(id)
        if (current.size === 0) channels.delete(channel)
      }
    },
    closeChannel(channel: string) {
      channels.delete(channel)
    },
    publish(transitions: readonly SendTransition[], isBlocked: (channel: string) => boolean) {
      for (const delta of transitions) {
        const channel = delta.channel_id
        const active = channels.get(channel)
        const registration = active?.get(delta.client_message_id)
        if (!active || !registration) continue
        if (delta.admission === 'admitted' || delta.admission === 'closed') {
          active.delete(delta.client_message_id)
          if (active.size === 0) channels.delete(channel)
        }
        if (delta.admission === 'closed' || !isBlocked(channel)) registration.observer(delta)
      }
    },
  }
}
