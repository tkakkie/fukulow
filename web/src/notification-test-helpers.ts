import { vi } from 'vitest'
import { channel } from './adapter-test-helpers.svelte'
import type { ChannelEventPage, Message, ServerEvent, UnreadChannel } from './api'
import { record } from './protocol-test-helpers'

export const history = record(1).history_generation
export const listRow = (id: string, w: number, patch: Partial<UnreadChannel> = {}): UnreadChannel => ({
  ...channel(id), as_of_seq: w, history_generation: history, read_seq: 0,
  unread_count: 0, main_unread_count: 0, mention_unread_count: 0, main_mention_unread_count: 0, ...patch,
})
export const mentioned = (seq: number, channelId = 'A', patch: Partial<Message> = {}): Message => ({
  ...record(seq, channelId), mentions: [{ member_id: 'me', name: 'Never display this name' }], ...patch,
})
export const create = (message: Message): ServerEvent => ({ type: 'message', kind: 'create', seq: message.created_seq, message })
export const eventPage = (events: ServerEvent[], has_more = false): ChannelEventPage => ({ history_generation: history, events, has_more })

export function browserNotifications(permission: NotificationPermission = 'granted') {
  const shown: FakeNotification[] = []
  const document = { visibilityState: 'hidden' as DocumentVisibilityState }
  const focus = vi.fn()
  class FakeNotification {
    static permission = permission
    static requestPermission = vi.fn(async () => FakeNotification.permission)
    readonly data: NotificationOptions['data']
    onclick?: () => void
    onclose?: () => void
    onerror?: () => void
    constructor(readonly title: string, readonly options: NotificationOptions) {
      this.data = options.data
      shown.push(this)
    }
    close = vi.fn(() => this.onclose?.())
  }
  vi.stubGlobal('Notification', FakeNotification)
  vi.stubGlobal('document', document)
  vi.stubGlobal('window', { focus, location: { href: 'http://localhost/' } })
  return { shown, document, focus, api: FakeNotification }
}
