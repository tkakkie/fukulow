import { getContext, setContext } from 'svelte'
import type { Action } from 'svelte/action'
import type { IntentTarget, IntentTrigger } from './intent-prefetch'
export type { IntentTarget, ReplyIntentAnchor } from './intent-prefetch'

const key = Symbol('navigation intent')
type Forward = (target: IntentTarget, trigger: IntentTrigger) => (() => void) | undefined

export function provideNavigationIntent(forward: Forward) { setContext(key, forward) }

function sameTarget(left: IntentTarget | undefined, right: IntentTarget | undefined) {
  if (left === right) return true
  if (!left || !right || left.kind !== right.kind) return false
  if (left.kind === 'reply' && right.kind === 'reply') {
    return left.anchor.channel_id === right.anchor.channel_id && left.anchor.id === right.anchor.id &&
      left.anchor.version === right.anchor.version && left.anchor.deleted === right.anchor.deleted
  }
  if (left.kind === 'topic' && right.kind === 'topic') return left.channelId === right.channelId && left.topicId === right.topicId
  return left.kind === 'channel' && right.kind === 'channel' && left.channelId === right.channelId
}

export function navigationIntentAction(focusOnly = false): Action<HTMLElement, IntentTarget | undefined> {
  const forward = getContext<Forward | undefined>(key)
  return (node, target) => {
    if (!forward) return
    let cancel: (() => void) | undefined
    let pointer = false
    const leave = () => { cancel?.(); cancel = undefined; pointer = false }
    const start = (trigger: IntentTrigger) => {
      if (!target) return
      const next = forward(target, trigger)
      if (next) { cancel = next; pointer ||= trigger === 'pointer' }
    }
    const down = (event: PointerEvent) => {
      if (!event.defaultPrevented && event.isPrimary && event.button === 0) start('pointer')
    }
    const focus = (event: FocusEvent) => {
      if (event.target === node && node.matches(':focus-visible')) start('focus')
    }
    const pointerLeave = () => { if (pointer) leave() }
    const listen = () => {
      node.addEventListener('focus', focus)
      node.addEventListener('blur', leave)
      if (!focusOnly) {
        node.addEventListener('pointerdown', down)
        node.addEventListener('pointerleave', pointerLeave)
        node.addEventListener('pointercancel', pointerLeave)
      }
      return () => {
        node.removeEventListener('focus', focus)
        node.removeEventListener('blur', leave)
        if (!focusOnly) {
          node.removeEventListener('pointerdown', down)
          node.removeEventListener('pointerleave', pointerLeave)
          node.removeEventListener('pointercancel', pointerLeave)
        }
      }
    }
    let detach = target && listen()
    return {
      update(next) {
        if (!sameTarget(target, next)) leave()
        if (!target && next) detach = listen()
        if (target && !next) { detach?.(); detach = undefined }
        target = next
      },
      destroy() {
        leave()
        detach?.()
      },
    }
  }
}
