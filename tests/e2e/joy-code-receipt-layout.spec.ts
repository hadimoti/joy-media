import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

test('applied receipts fill the conversation below their message at wide and narrow widths', async ({
  page,
}) => {
  const css = await readFile('apps/editor-web/src/app.css', 'utf8');
  await page.setContent(`
    <div class="joy-code-messages" style="width:400px;height:500px">
      <article class="joy-code-message is-assistant" id="current">
        <div><strong>Joy Code</strong><p>Approved and applied.</p></div>
        <section class="joy-code-run-card is-success joy-code-committed-card">Edit applied</section>
      </article>
      <article class="joy-code-message is-assistant" id="prior">
        <div><strong>Joy Code</strong><p>Earlier message.</p></div>
        <section class="joy-code-run-card is-success joy-code-committed-card">Previously applied edit</section>
      </article>
      <article class="joy-code-message is-assistant" id="ordinary"><div>Ordinary message</div></article>
      <article class="joy-code-message is-user" id="user"><div>User message</div></article>
    </div>
  `);
  await page.addStyleTag({ content: css });
  for (const width of [400, 260]) {
    await page.locator('.joy-code-messages').evaluate((element, value) => {
      (element as HTMLElement).style.width = `${value}px`;
    }, width);
    for (const id of ['current', 'prior']) {
      const bounds = await page.locator(`#${id}`).evaluate((article) => {
        const outer = article.getBoundingClientRect();
        const message = article.querySelector(':scope > div')!.getBoundingClientRect();
        const card = article.querySelector('section')!.getBoundingClientRect();
        return {
          outerWidth: outer.width,
          cardWidth: card.width,
          outerLeft: outer.left,
          cardLeft: card.left,
          messageBottom: message.bottom,
          cardTop: card.top,
        };
      });
      expect(bounds.cardWidth).toBeCloseTo(bounds.outerWidth, 0);
      expect(bounds.cardLeft).toBeCloseTo(bounds.outerLeft, 0);
      expect(bounds.cardTop).toBeGreaterThanOrEqual(bounds.messageBottom);
    }
    await expect(page.locator('#ordinary')).toHaveCSS('flex-direction', 'row');
    await expect(page.locator('#user')).toHaveCSS('flex-direction', 'row');
  }
});
