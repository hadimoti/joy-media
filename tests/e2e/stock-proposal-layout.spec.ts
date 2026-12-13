import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

test('stock proposal previews stay compact and wrap in source order', async ({
  page,
}, testInfo) => {
  const [theme, styles] = await Promise.all(
    ['app', 'StockProposalFrames'].map((name) =>
      readFile(`apps/editor-web/src/${name}.css`, 'utf8'),
    ),
  );
  await page.setContent(`<!doctype html><html lang="en"><body>
    <section id="proposal" class="joy-code-plan-card joy-code-model-plan" style="margin:24px;padding:12px">
      <section class="stock-proposal-sources" aria-label="Proposed stock media">
        <p>Source thumbnails · first frames</p>
        <p>Review the proposed timing below. Program does not show how these clips will look together.
          Source trims, fit and layer order may change what you see after applying.</p>
        <ul class="stock-proposal-source-grid" role="list">
          ${Array.from(
            { length: 5 },
            (_, index) =>
              `<li class="stock-proposal-source"><canvas width="96" height="54" role="img"
                 aria-label="Stock source ${index + 1}, first frame"></canvas></li>`,
          ).join('')}
        </ul>
      </section>
      <p>Proposed placement</p>
      <div class="joy-code-plan-actions"><button type="button" class="is-primary">Apply approved edit</button></div>
    </section>
  </body></html>`);
  await page.addStyleTag({ content: theme });
  await page.addStyleTag({ content: styles });
  await page.setViewportSize({ width: 800, height: 640 });
  const sources = page.getByRole('region', { name: 'Proposed stock media' });
  const previews = sources.getByRole('img');
  await previews.evaluateAll((items) => {
    const colors = ['#6366b2', '#428e83', '#aa6d52', '#7b6681', '#39718c'];
    items.forEach((item, index) => {
      if (!(item instanceof HTMLCanvasElement)) return;
      const ctx = item.getContext('2d');
      if (!ctx) return;
      ctx.fillStyle = colors[index]!;
      ctx.fillRect(0, 0, 96, 54);
      ctx.fillStyle = 'rgba(24, 28, 38, .45)';
      ctx.beginPath();
      ctx.moveTo(0, 54);
      ctx.lineTo(30, 20 + index * 3);
      ctx.lineTo(63, 54);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(43, 54);
      ctx.lineTo(73, 16 + index * 2);
      ctx.lineTo(96, 54);
      ctx.fill();
    });
  });
  for (const [width, columns] of [
    [455, 3],
    [300, 2],
    [155, 1],
  ] as const) {
    await page.locator('#proposal').evaluate((proposal, size) => {
      proposal.style.width = `${size}px`;
    }, width);
    const layout = await previews.evaluateAll((elements) =>
      elements.map((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return { label: element.getAttribute('aria-label'), x, y, width, height };
      }),
    );
    expect(layout.map(({ label }) => label)).toEqual(
      [1, 2, 3, 4, 5].map((n) => `Stock source ${n}, first frame`),
    );
    expect(layout.filter(({ y }) => y === layout[0]!.y)).toHaveLength(columns);
    expect(layout[columns]!.y).toBeGreaterThan(layout[0]!.y);
    expect(layout.every(({ width, height }) => width <= 140 && height <= 79)).toBe(true);
    for (let index = 1; index < layout.length; index += 1) {
      const current = layout[index]!;
      const previous = layout[index - 1]!;
      expect(index % columns === 0 ? current.y > previous.y : current.x > previous.x).toBe(true);
    }
    await expect(page.getByRole('button', { name: 'Apply approved edit' })).toBeVisible();
    if (columns > 1)
      await page
        .locator('#proposal')
        .screenshot({ path: testInfo.outputPath(`stock-${columns}-columns.png`) });
  }
});
