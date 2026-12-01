import { isImeComposing } from './composer-keys'

const scrollingKeys: Readonly<Record<string, number>> = {
  ArrowUp: -1, PageUp: -1, Home: -1,
  ArrowDown: 1, PageDown: 1, End: 1, ' ': 1,
}

function scrollsVertically(element: HTMLElement): boolean {
  return element.scrollHeight > element.clientHeight
}

function canScroll(element: HTMLElement, direction: number): boolean {
  return scrollsVertically(element) && (direction < 0 ? element.scrollTop > 0
    : direction > 0 && element.scrollTop < element.scrollHeight - element.clientHeight)
}

function ownsInput(root: HTMLElement, event: Event, direction: number): boolean {
  if (event.defaultPrevented || !canScroll(root, direction)) return false
  for (const target of event.composedPath()) {
    if (target === root) return true
    if (target instanceof HTMLElement && scrollsVertically(target) &&
      /^(auto|scroll|overlay)$/.test(getComputedStyle(target).overflowY)) return false
  }
  return false
}

function isScrollbarPointer(root: HTMLElement, event: PointerEvent): boolean {
  if (event.target !== root || !event.isPrimary || event.button !== 0 || !scrollsVertically(root)) return false
  const style = getComputedStyle(root)
  const leftBorder = parseFloat(style.borderLeftWidth) || 0
  const rightBorder = parseFloat(style.borderRightWidth) || 0
  const topBorder = parseFloat(style.borderTopWidth) || 0
  const gutter = root.offsetWidth - root.clientWidth - leftBorder - rightBorder
  if (gutter < 1) return false
  const rect = root.getBoundingClientRect()
  const x = event.clientX - rect.left
  const y = event.clientY - rect.top
  if (y < topBorder || y >= root.clientTop + root.clientHeight) return false
  return (x >= leftBorder && x < root.clientLeft) ||
    (x >= root.clientLeft + root.clientWidth && x < root.offsetWidth - rightBorder)
}

export type ViewportInputSource = 'wheel' | 'keyboard' | 'touch' | 'scrollbar'
export type ScrollObservation = 'geometry' | 'scrollbar'

/** Input is classified before the browser changes scrollTop. Scroll events only sample geometry. */
export function bindViewportInput(
  root: HTMLElement,
  input: (source: ViewportInputSource) => void,
  observe: (source: ScrollObservation) => void,
): () => void {
  const browser = root.ownerDocument.defaultView
  const listeners = new AbortController()
  const { signal } = listeners
  let scrollbar = false
  let touch: { id: number; x: number; y: number } | undefined

  const endScrollbar = () => { scrollbar = false }
  const endTouch = () => { touch = undefined }
  browser?.addEventListener('pointerdown', endScrollbar, { capture: true, signal })
  browser?.addEventListener('blur', () => { endScrollbar(); endTouch() }, { signal })
  root.addEventListener('scrollend', endScrollbar, { signal })
  root.addEventListener('scroll', () => observe(scrollbar ? 'scrollbar' : 'geometry'), { passive: true, signal })
  root.addEventListener('pointerdown', event => {
    if (!event.defaultPrevented && isScrollbarPointer(root, event)) {
      scrollbar = true
      input('scrollbar')
    }
  }, { signal })
  root.addEventListener('wheel', event => {
    if (!event.ctrlKey && Math.abs(event.deltaY) > Math.abs(event.deltaX) && ownsInput(root, event, event.deltaY)) {
      endScrollbar()
      input('wheel')
    }
  }, { passive: true, signal })
  root.addEventListener('keydown', event => {
    const direction = Object.hasOwn(scrollingKeys, event.key) ? scrollingKeys[event.key] : 0
    if (!direction || event.altKey || event.ctrlKey || event.metaKey ||
      (event.shiftKey && event.key !== ' ') || isImeComposing(event)) return
    const target = event.target
    if (target instanceof HTMLElement && (
      target.isContentEditable || target.closest('input, textarea, select, [role="textbox"]') ||
      (event.key === ' ' && target.closest('button, [role="button"], a[href], summary'))
    )) return
    if (ownsInput(root, event, event.shiftKey && event.key === ' ' ? -direction : direction)) {
      endScrollbar()
      input('keyboard')
    }
  }, { signal })
  root.addEventListener('touchstart', event => {
    const point = event.touches[0]
    touch = event.touches.length === 1 ? { id: point.identifier, x: point.clientX, y: point.clientY } : undefined
  }, { passive: true, signal })
  root.addEventListener('touchmove', event => {
    if (!touch || event.touches.length !== 1) return
    const point = event.touches[0]
    if (touch.id !== point.identifier) return
    const dy = touch.y - point.clientY
    const dx = touch.x - point.clientX
    touch = { id: point.identifier, x: point.clientX, y: point.clientY }
    if (Math.abs(dy) > Math.abs(dx) && ownsInput(root, event, dy)) {
      endScrollbar()
      input('touch')
    }
  }, { passive: true, signal })
  root.addEventListener('touchend', endTouch, { passive: true, signal })
  root.addEventListener('touchcancel', endTouch, { passive: true, signal })
  return () => listeners.abort()
}
