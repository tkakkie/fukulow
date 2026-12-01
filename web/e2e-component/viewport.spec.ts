import { expect, test } from '@playwright/test'

test.use({
  launchOptions: {
    // Playwright hides scrollbars by default in headless Chromium.
    ignoreDefaultArgs: ['--hide-scrollbars'],
    args: ['--disable-features=OverlayScrollbar'],
  },
})
test.skip(process.platform !== 'linux', 'The classic scrollbar check uses Linux Chromium.')

for (const direction of ['ltr', 'rtl']) {
  test(`a native classic scrollbar drag owns the ${direction} viewport before it moves`, async ({ page }) => {
    await page.goto(`/e2e-component/viewport.html?direction=${direction}`)
    const scroll = page.locator('.timeline-scroll')
    const top = () => scroll.evaluate(el => el.scrollTop)
    const waitForFrames = () => page.evaluate(() =>
      new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))

    await expect(scroll.locator('.row').first()).toBeVisible()
    await waitForFrames()
    const gutter = await scroll.evaluate(node => {
      const el = node as HTMLElement
      const styles = getComputedStyle(el)
      const leftBorder = parseFloat(styles.borderLeftWidth)
      const rightBorder = parseFloat(styles.borderRightWidth)
      const width = el.offsetWidth - el.clientWidth - leftBorder - rightBorder
      const left = el.clientLeft - leftBorder > 0
      const rect = el.getBoundingClientRect()
      return {
        width,
        side: left ? 'left' : 'right',
        x: rect.left + (left ? leftBorder : el.clientLeft + el.clientWidth) + width / 2,
        y: rect.top + el.clientTop + 25,
        max: el.scrollHeight - el.clientHeight,
      }
    })
    expect(gutter.width).toBeGreaterThan(0)
    expect(gutter.side).toBe(direction === 'rtl' ? 'left' : 'right')
    expect(gutter.max).toBeGreaterThan(400)
    test.info().annotations.push({ type: 'classic gutter', description: `${gutter.width} CSS px on the ${gutter.side}` })

    await page.getByRole('button', { name: 'Submit', exact: true }).click()
    await page.mouse.move(gutter.x, gutter.y)
    await page.mouse.down()
    expect(await top()).toBe(0)
    // Confirm while the thumb is held and before the first scroll observation.
    await page.getByRole('button', { name: 'Confirm', exact: true }).evaluate(button => (button as HTMLButtonElement).click())
    await expect(page.locator('output')).toHaveText('User position')
    await page.mouse.move(gutter.x, gutter.y + 55, { steps: 6 })
    await page.mouse.up()
    await expect.poll(top).toBeGreaterThan(80)
    await waitForFrames()
    const dragged = await top()
    expect(dragged).toBeLessThan(gutter.max)
    await waitForFrames()
    expect(await top()).toBe(dragged)
  })
}
