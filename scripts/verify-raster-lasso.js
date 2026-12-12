// Open the standalone Vite editor in a fresh Playwright session, then run
// playwright-cli run-code --filename=./scripts/verify-raster-lasso.js
async function verifyRasterLasso(page) {
  await page.setViewportSize({ width: 1400, height: 900 });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const apply = button('Применить (Enter)');
  const selection = button('Выделение');
  const stage = page.locator('[data-drawing-surface]');
  const draw = async (points) => {
    const { x, y, width, height } = await stage.boundingBox();
    const [[startX, startY], ...rest] = points;
    await page.mouse.move(x + width * startX, y + height * startY);
    await page.mouse.down();
    for (const [px, py] of rest) {
      await page.mouse.move(x + width * px, y + height * py, { steps: 6 });
    }
    await page.mouse.up();
  };

  await button('Пропустить').click();
  await button('Понятно').click({ timeout: 2000 }).catch((error) => {
    if (error.name !== 'TimeoutError') throw error;
  }); // Only software rendering opens the GPU warning.
  await button('Выбрать тип слоя').click();
  await page.getByRole('menuitem', { name: 'Растровый слой' }).click();

  // An uncaptured release on the canvas must leave another gesture's shortcuts blocked.
  await page.getByTitle('Перетащить слой (Alt+↑ / Alt+↓)').first().hover();
  await page.mouse.down();
  try {
    await stage.dispatchEvent('pointerup', { pointerId: 2, pointerType: 'touch' });
    await page.keyboard.press('r');
    if (await selection.getAttribute('aria-pressed') === 'true') {
      throw new Error('The selection shortcut ran while a layer drag was still held');
    }
  } finally {
    await page.mouse.up();
  }

  await page.keyboard.press('F6');
  await button('Мел').click();
  await page.keyboard.press('Escape');
  await draw([[0.44, 0.45], [0.53, 0.47]]);
  await button('Кадр 1, Слой 2').waitFor();

  await selection.click();
  const loop = [[0.4, 0.4], [0.58, 0.4], [0.58, 0.52], [0.4, 0.52], [0.4, 0.4]];
  await draw(loop);
  await apply.waitFor({ timeout: 2000 });
  await page.keyboard.press('Control+c');
  await page.getByRole('button', { name: /^Вставить/, disabled: false }).waitFor();
}
