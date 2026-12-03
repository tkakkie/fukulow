import type { Attachment } from 'svelte/attachments'

const MOVE_TOLERANCE_PX = 8

/** A Channel button can offer its primary press until the pointer leaves or drags. */
export function channelRowPointer(start: () => (() => void) | undefined): Attachment<HTMLButtonElement> {
  return node => {
    let cancel: (() => void) | undefined
    let pointerId: number
    let x: number
    let y: number

    function stop() {
      cancel?.()
      cancel = undefined
      node.removeEventListener('pointermove', move)
      node.removeEventListener('pointerleave', leave)
      node.removeEventListener('pointercancel', leave)
    }
    function leave(event: PointerEvent) { if (event.pointerId === pointerId) stop() }
    function move(event: PointerEvent) {
      if (event.pointerId === pointerId && Math.hypot(event.clientX - x, event.clientY - y) > MOVE_TOLERANCE_PX) stop()
    }
    function down(event: PointerEvent) {
      if (event.defaultPrevented || !event.isPrimary || event.button !== 0) return
      stop()
      cancel = start()
      if (!cancel) return
      pointerId = event.pointerId
      x = event.clientX
      y = event.clientY
      node.addEventListener('pointermove', move)
      node.addEventListener('pointerleave', leave)
      node.addEventListener('pointercancel', leave)
    }

    node.addEventListener('pointerdown', down)
    return () => { stop(); node.removeEventListener('pointerdown', down) }
  }
}
