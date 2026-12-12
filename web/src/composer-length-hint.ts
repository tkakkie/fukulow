import { MESSAGE_BODY_MAX, messageBodyLength } from './message-rules'

/** Scalars from which the Composer shows how many remain (#1631). */
export const LENGTH_HINT_FROM = MESSAGE_BODY_MAX - 400

export type LengthHint = { readonly over: boolean; readonly text: string }

/** The Composer's length hint near the Message body limit, or null below `LENGTH_HINT_FROM`. */
export function composerLengthHint(body: string): LengthHint | null {
  const length = messageBodyLength(body)
  if (length < LENGTH_HINT_FROM) return null
  if (length <= MESSAGE_BODY_MAX) return { over: false, text: `残り${MESSAGE_BODY_MAX - length}文字` }
  return {
    over: true,
    text: `上限を${length - MESSAGE_BODY_MAX}文字超えています。${MESSAGE_BODY_MAX}文字以内にしてください。`,
  }
}
