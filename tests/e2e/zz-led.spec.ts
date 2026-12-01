import { test } from '@playwright/test';
test('led', async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 900 });
  await page.goto('/'); await page.evaluate(() => localStorage.clear()); await page.waitForFunction(() => window.CatSim?.App?.project);
  await page.evaluate(() => { const A = window.CatSim.App; A.project.components = [{ id: 'led1', type: 'led', x: 200, y: 200, props: { color: 'red' } }, { id: 'r1', type: 'resistor', x: 300, y: 300, props: { ohms: 220 } }]; A.project.wires = []; A.canvas.renderAll(); A.canvas.fit(); });
  await page.waitForTimeout(400);
  console.log('LBL', await page.evaluate(() => [...document.querySelectorAll('.cs-comp[data-id="led1"] .cs-pin-lbl')].map((t) => t.textContent + '@' + t.getAttribute('transform')).join(' | ')));
  await page.locator('#canvas').screenshot({ path: '/tmp/claude-1000/-home-maple-Documents-Coding-catsim/7b9b812a-8957-4fa0-815d-6d2a9a8ca5a3/scratchpad/led.png' });
});
