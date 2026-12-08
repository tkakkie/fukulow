export type PositionFixture = { expectedMessage: string; latestMessage: string }
export type Position = {
  firstRowMs: number | null
  opening: 'correct' | 'bottom' | 'other' | null
  correctPositionMs: number | null
}

export function positionScript(fixture: PositionFixture, capMs: number) {
  return `(${install.toString()})(${JSON.stringify(fixture)}, ${capMs})`
}

function install({ expectedMessage, latestMessage }: PositionFixture, capMs: number) {
  if (window !== window.top) return
  const report = (window as unknown as { __fp1487Position: (sample: Position) => Promise<void> }).__fp1487Position
  const result: Position = { firstRowMs: null, opening: null, correctPositionMs: null }
  requestAnimationFrame(sample)

  function sample() {
    if (performance.now() > capMs) return
    const scroll = document.querySelector<HTMLElement>('#main-content .timeline-scroll')
    if (scroll) {
      const bounds = scroll.getBoundingClientRect()
      const left = bounds.left + scroll.clientLeft
      const top = bounds.top + scroll.clientTop
      const visible = (el: Element | null) => {
        if (!el || el.closest('[inert], [aria-busy="true"], [hidden], [aria-hidden="true"], .timeline-scroll--positioning') ||
            !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false
        const rect = el.getBoundingClientRect()
        return Math.min(innerWidth, left + scroll.clientWidth, rect.right) > Math.max(0, left, rect.left) &&
          Math.min(innerHeight, top + scroll.clientHeight, rect.bottom) > Math.max(0, top, rect.top)
      }
      const rows = Array.from(scroll.querySelectorAll('.timeline-list [data-message-id]')).filter(visible)
      const marker = rows.find(row => row.getAttribute('data-message-id') === expectedMessage)?.querySelector('[data-read-marker="true"]')
      const correct = visible(marker ?? null)
      const bottom = rows.some(row => row.getAttribute('data-message-id') === latestMessage) &&
        scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 2
      const at = performance.now()
      if (at > capMs) return
      if (rows.length && result.firstRowMs === null) {
        result.firstRowMs = at
        result.opening = correct ? 'correct' : bottom ? 'bottom' : 'other'
        if (correct) result.correctPositionMs = at
        void report(result).catch(() => {})
      } else if (correct) {
        result.correctPositionMs = at
        void report(result).catch(() => {})
      }
    }
    if (result.correctPositionMs === null) requestAnimationFrame(sample)
  }
}
