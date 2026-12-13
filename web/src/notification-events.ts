import type { Message, ServerEvent } from './api'

export type NotificationEvent = { channelId: string; history: string; seq: number; create?: Message }
export const validPosition = (seq: number) => Number.isSafeInteger(seq) && seq >= 0

/** Only the ordered Channel log, including non-Create positions, proves coverage. */
export function notificationEvent(event: ServerEvent): NotificationEvent | undefined {
  if (!('seq' in event) || !validPosition(event.seq) || event.seq === 0) return
  const { seq } = event
  if (event.type === 'message' && 'message' in event) {
    const { message, kind } = event
    if (!message || !validPosition(message.created_seq) || !validPosition(message.version) ||
      (kind === 'create' ? message.created_seq !== seq || message.version < seq
        : message.created_seq >= seq || message.version < seq || (kind === 'delete' && !message.deleted))) return
    return { channelId: message.channel_id, history: message.history_generation, seq,
      create: kind === 'create' ? message : undefined }
  }
  if (event.type === 'message' && ((event.kind === 'move' && event.version === seq) ||
    ('reactions_version' in event && validPosition(event.reactions_version) &&
      event.reactions_version >= seq && event.deleted === (event.reactions === undefined)))) {
    return { channelId: event.channel_id, history: event.history_generation, seq }
  }
}
