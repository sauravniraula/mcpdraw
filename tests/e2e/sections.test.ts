import { expect, test } from './harness'

const pages = Array.from({ length: 30 }, (_, i) => ({ id: `p${i + 2}`, name: `Page ${i + 2}`, background: '#f6f7f9', elements: [] }))

test('the line between pages and layers is dragged, moved by keys and reset', async ({ app, page }) => {
  await app.openBoard([], [], { version: 2, page: { id: 'p1', name: 'Page 1' }, pages })
  const line = page.getByRole('separator', { name: 'Height of the pages' }), above = page.getByRole('region', { name: 'Pages' }), column = page.locator('.pages')
  const height = async () => Math.round((await above.boundingBox())!.height), whole = async () => Math.round((await column.boundingBox())!.height)
  const usual = await height()
  expect(usual).toBe(Math.round((await whole()) * 0.45))
  await expect(line).toHaveAttribute('aria-valuetext', 'Automatic')
  await expect(line).toHaveCSS('border-bottom-width', '1px')

  const b = (await line.boundingBox())!, x = b.x + 60, y = b.y + 4
  await page.mouse.move(x, y)
  await expect(line).toHaveCSS('border-bottom-width', '2px')
  await page.mouse.down()
  await page.mouse.move(x, y - 100, { steps: 4 })
  expect(await height()).toBe(usual - 100)
  // Never less than the title and one row, and the line stays marked while it is held.
  await page.mouse.move(x, 10, { steps: 4 })
  expect(await height()).toBe(74)
  await expect(line).toHaveCSS('border-bottom-width', '2px')
  await page.mouse.move(x, 2000, { steps: 4 })
  expect(await height()).toBe((await whole()) - 120)
  await page.mouse.up()

  await line.focus()
  await page.keyboard.press('Home')
  expect(await height()).toBe(74)
  await page.keyboard.press('ArrowDown')
  expect(await height()).toBe(102)
  await page.keyboard.press('ArrowUp')
  expect(await height()).toBe(74)
  await page.keyboard.press('End')
  expect(await height()).toBe((await whole()) - 120)
  await page.keyboard.press('Enter')
  expect(await height()).toBe(usual)
  await page.keyboard.press('ArrowDown')
  await page.mouse.move(700, 400)
  await line.dblclick({ position: { x: 60, y: 4 } })
  expect(await height()).toBe(usual)
})

test('a chosen height gives way in a low window and comes back', async ({ app, page }) => {
  await app.openBoard([], [], { version: 2, page: { id: 'p1', name: 'Page 1' }, pages })
  const line = page.getByRole('separator', { name: 'Height of the pages' }), above = page.getByRole('region', { name: 'Pages' }), column = page.locator('.pages')
  const height = async () => Math.round((await above.boundingBox())!.height)
  await line.focus()
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowDown')
  const chosen = await height()
  await page.setViewportSize({ width: 1100, height: 480 })
  await expect.poll(height).toBe(Math.round((await column.boundingBox())!.height) - 120)
  expect(await column.evaluate((e) => e.scrollHeight - e.clientHeight)).toBe(0)
  await page.setViewportSize({ width: 1360, height: 860 })
  await expect.poll(height).toBe(chosen)

  // Folded there is nothing to drag.
  await page.getByRole('button', { name: 'Pages', exact: true }).click()
  expect(await height()).toBe(36)
  await expect(line).toHaveAttribute('tabindex', '-1')
  await expect(line).toHaveCSS('pointer-events', 'none')
})
