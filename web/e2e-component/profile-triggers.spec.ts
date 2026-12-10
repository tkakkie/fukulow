import { expect, test } from '@playwright/test'

for (const surface of [
  { name: 'desktop', width: 1280, height: 900, expectedTarget: 32 },
  { name: 'phone', width: 320, height: 800, expectedTarget: 44 },
]) {
  test(`sender and Mention profile triggers meet --touch-target (${surface.expectedTarget}px) on ${surface.name} without breaking inline layout or truncation (#1554)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: surface.width, height: surface.height })
    await page.goto('/e2e-component/profile-triggers.html')

    const shortSender = page.locator('#short-row button.ui-message-row__sender--interactive')
    const shortMention = page.locator('#short-row button.ui-message-body__mention--interactive')
    const longSender = page.locator('#long-row button.ui-message-row__sender--interactive')

    await expect(shortSender).toBeVisible()
    await expect(shortMention).toBeVisible()
    await expect(longSender).toBeVisible()

    const geometry = await page.evaluate(() => {
      const rootTouchTarget = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--touch-target'))
      const senderBtn = document.querySelector<HTMLElement>('#short-row button.ui-message-row__sender--interactive')!
      const metaEl = document.querySelector<HTMLElement>('#short-row .ui-message-row__meta')!
      const mentionBtn = document.querySelector<HTMLElement>('#short-row button.ui-message-body__mention--interactive')!
      const bodyEl = document.querySelector<HTMLElement>('#short-row .ui-message-body')!
      const senderRect = senderBtn.getBoundingClientRect()
      const metaRect = metaEl.getBoundingClientRect()
      const mentionRect = mentionBtn.getBoundingClientRect()
      const bodyRect = bodyEl.getBoundingClientRect()
      const senderLineHeight = parseFloat(getComputedStyle(senderBtn).lineHeight)
      const bodyLineHeight = parseFloat(getComputedStyle(bodyEl).lineHeight)

      const textNodes = Array.from(bodyEl.childNodes).filter(
        (node): node is Text => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim().length > 0,
      )
      const rangeRect = (node: Text) => {
        const range = document.createRange()
        range.selectNodeContents(node)
        return range.getBoundingClientRect()
      }
      const beforeRect = rangeRect(textNodes[0]!)
      const afterRect = rangeRect(textNodes[textNodes.length - 1]!)

      const longRow = document.querySelector<HTMLElement>('#long-row article.ui-message-row')!
      const longSenderBtn = document.querySelector<HTMLElement>('#long-row button.ui-message-row__sender--interactive')!
      const longNameEl = document.querySelector<HTMLElement>('#long-row .ui-message-row__sender-name')!
      const longStatusEl = document.querySelector<HTMLElement>('#long-row .ui-message-row__sender-status')!

      return {
        rootTouchTarget,
        senderWidth: senderRect.width,
        senderHeight: senderRect.height,
        metaHeight: metaRect.height,
        senderLineHeight,
        mentionWidth: mentionRect.width,
        mentionHeight: mentionRect.height,
        bodyHeight: bodyRect.height,
        bodyLineHeight,
        beforeRect: { left: beforeRect.left, right: beforeRect.right, top: beforeRect.top, bottom: beforeRect.bottom },
        mentionRect: { left: mentionRect.left, right: mentionRect.right, top: mentionRect.top, bottom: mentionRect.bottom },
        afterRect: { left: afterRect.left, right: afterRect.right, top: afterRect.top, bottom: afterRect.bottom },
        longSenderWidth: longSenderBtn.getBoundingClientRect().width,
        longSenderHeight: longSenderBtn.getBoundingClientRect().height,
        longRowRight: longRow.getBoundingClientRect().right,
        longStatusRight: longStatusEl.getBoundingClientRect().right,
        longNameTextOverflow: getComputedStyle(longNameEl).textOverflow,
        longNameScrollWidth: longNameEl.scrollWidth,
        longNameClientWidth: longNameEl.clientWidth,
        docScrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }
    })

    expect(geometry.rootTouchTarget).toBe(surface.expectedTarget)
    expect(geometry.senderWidth).toBeGreaterThanOrEqual(surface.expectedTarget - 0.5)
    expect(geometry.senderHeight).toBeGreaterThanOrEqual(surface.expectedTarget - 0.5)
    expect(geometry.mentionWidth).toBeGreaterThanOrEqual(surface.expectedTarget - 0.5)
    expect(geometry.mentionHeight).toBeGreaterThanOrEqual(surface.expectedTarget - 0.5)
    expect(geometry.longSenderWidth).toBeGreaterThanOrEqual(surface.expectedTarget - 0.5)
    expect(geometry.longSenderHeight).toBeGreaterThanOrEqual(surface.expectedTarget - 0.5)

    // Extended touch targets must not inflate the meta row or single-line body layout box.
    expect(geometry.metaHeight).toBeLessThanOrEqual(geometry.senderLineHeight + 1)
    expect(geometry.bodyHeight).toBeLessThanOrEqual(geometry.bodyLineHeight + 1)

    // Inline text layout: surrounding text stays on the same line to the left and right of the Mention trigger.
    expect(geometry.beforeRect.right).toBeLessThanOrEqual(geometry.mentionRect.left + 1)
    expect(geometry.mentionRect.right).toBeLessThanOrEqual(geometry.afterRect.left + 1)
    expect(geometry.beforeRect.top).toBeGreaterThanOrEqual(geometry.mentionRect.top - 1)
    expect(geometry.beforeRect.bottom).toBeLessThanOrEqual(geometry.mentionRect.bottom + 1)
    expect(geometry.afterRect.top).toBeGreaterThanOrEqual(geometry.mentionRect.top - 1)
    expect(geometry.afterRect.bottom).toBeLessThanOrEqual(geometry.mentionRect.bottom + 1)

    // Row truncation and no horizontal overflow at phone width.
    expect(geometry.longNameTextOverflow).toBe('ellipsis')
    expect(geometry.longStatusRight).toBeLessThanOrEqual(geometry.longRowRight + 0.5)
    expect(geometry.docScrollWidth).toBeLessThanOrEqual(geometry.innerWidth)
    if (surface.name === 'phone') {
      expect(geometry.longNameScrollWidth).toBeGreaterThan(geometry.longNameClientWidth)
    }
  })
}
