import { expect, test } from '@playwright/test'

test('a Channel press survives row updates before selection', async ({ page }) => {
  await page.goto('/e2e-component/channel-list.html')
  const row = page.locator('[data-channel-id="target"] button')
  await expect(row).toHaveText('# Channel')
  await row.dispatchEvent('pointerdown', { isPrimary: true, button: 0, pointerId: 1 })
  await page.evaluate(() => {
    const harness = globalThis as typeof globalThis & { updateChannelRow(): void }
    harness.updateChannelRow()
  })
  await expect(row).toContainText('Renamed Channel')
  await expect(row.getByLabel('未読 1件')).toBeVisible()
  await row.dispatchEvent('click')
  await expect(page.locator('output')).toHaveText('Prefetch joined')
})
