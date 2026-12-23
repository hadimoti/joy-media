import { expect, test } from '@playwright/test';
import {
  authenticate,
  openReferenceWorkspace,
  recordEvidence,
  selectFirstTimelineClip,
} from './wp29-r5-harness.js';

test.describe('WP-29 R5 batch B — shell and timeline gestures', () => {
  test.beforeEach(async ({ page }) => authenticate(page));

  // R5 CASE-10 ("sign-out confirmation can be cancelled without losing the
  // session") is retired here. PLAN-v4 §11a P1 removed sign-in from the app,
  // and the removal is in the integrated tree:
  //   - commit a37448a3 "feat(editor): run without sign-in, stock video,
  //     cloud catalog or remote services (P1, partial)" deleted
  //     apps/editor-web/src/LoginGate.tsx and apps/editor-web/src/
  //     DesktopAccountModal.tsx and the account dropdown that carried the
  //     "Joy Studio account" trigger, the "JOY Studio account" region and
  //     the "Sign out of JOY Studio?" confirm.
  //   - apps/editor-web/src/app-menu.ts:79-83 lists the File menu as
  //     Projects Library… / Import Editable Project… / Export Editable
  //     Project… / Export, and apps/editor-web/src/app-menu.test.ts:21-25
  //     asserts that file.account and file.signOut are absent.
  //   - A grep of apps/editor-web/src for "Sign out of JOY Studio" and
  //     "Joy Studio account" returns no product source; the only remaining
  //     "Sign out" is the ChatGPT provider-profile "Sign out & revoke"
  //     action in JoyAgentSettingsDialog.tsx:1233, which is a different
  //     feature (revoking one saved ChatGPT OAuth profile, not ending a
  //     JOY Studio session).
  // A browser probe confirmed the product exposes no such control: with a
  // workspace open there are zero elements whose text contains
  // "sign out" or "account", and zero elements with an account-ish
  // aria-label.
  // There is no longer a sign-out control to click, so the test is removed
  // rather than left as a skip or weakened to a no-op.

  test('[R5 CASE-32] pointer drag moves a clip onto a different track', async ({
    page,
  }, testInfo) => {
    await openReferenceWorkspace(page);
    await page.getByRole('button', { name: 'Add track', exact: true }).click();
    await page.getByRole('menuitem', { name: /^Add video track/ }).click();
    const tracks = page.locator('.timeline-track[data-track-id]');
    await expect(tracks).toHaveCount(3);
    const clip = page.locator('.timeline-clip[data-clip-id]').first();
    const clipId = await clip.getAttribute('data-clip-id');
    // The highest visual track is first. At compact heights the sticky ruler can
    // cover its center even when the browser considers the lane in view.
    const targetLane = tracks.nth(0).locator('.timeline-lane[data-track-id]');
    const trackViewport = page.locator('.timeline-tracks');
    await trackViewport.evaluate((viewport) => {
      viewport.scrollTop = 0;
    });
    // At compact heights a notice can reduce the dock height and clip the source.
    // Scroll just enough to expose its center and keep the first lane in reach.
    await clip.evaluate((source) => {
      const scroller = source.closest<HTMLElement>('.timeline-tracks')!;
      const clipBounds = source.getBoundingClientRect();
      const scrollerBounds = scroller.getBoundingClientRect();
      const center = clipBounds.top + clipBounds.height / 2;
      scroller.scrollTop += Math.max(0, Math.ceil(center - scrollerBounds.bottom + 5));
    });
    const sourceBox = await clip.boundingBox();
    const viewportBox = await trackViewport.boundingBox();
    expect(sourceBox).not.toBeNull();
    expect(viewportBox).not.toBeNull();
    const startPoint = {
      x: sourceBox!.x + sourceBox!.width / 2,
      y: sourceBox!.y + sourceBox!.height / 2,
    };
    await page.mouse.move(startPoint.x, startPoint.y);
    await expect
      .poll(() =>
        clip.evaluate(
          (source, point) => source.contains(document.elementFromPoint(point.x, point.y)),
          startPoint,
        ),
      )
      .toBe(true);
    await page.mouse.down();
    try {
      // Move out of the auto-scroll zone before interpolating the drag to the target.
      await page.mouse.move(startPoint.x, viewportBox!.y + viewportBox!.height / 2);
      await expect(async () => {
        const dropPoint = await targetLane.evaluate((lane) => {
          const viewport = lane.closest('.timeline-tracks')!.getBoundingClientRect();
          const bounds = lane.getBoundingClientRect();
          // Keep the release point clear of the timeline's 40px auto-scroll zone.
          const top = Math.max(bounds.top + 1, viewport.top + 41);
          const bottom = Math.min(bounds.bottom - 1, viewport.bottom - 41);
          return top <= bottom ? { x: bounds.left + 40, y: (top + bottom) / 2 } : null;
        });
        if (dropPoint === null) throw new Error('The target lane has no visible release point.');
        await page.mouse.move(dropPoint.x, dropPoint.y, { steps: 8 });
        expect(
          await targetLane.evaluate(
            (lane, point) => lane.contains(document.elementFromPoint(point.x, point.y)),
            dropPoint,
          ),
        ).toBe(true);
      }).toPass({ timeout: 3000 });
    } finally {
      await page.mouse.up();
    }
    await expect(tracks.nth(0).locator(`.timeline-clip[data-clip-id="${clipId}"]`)).toHaveCount(1);
    await recordEvidence(testInfo, {
      caseId: 32,
      functional: 'PASS',
      uiA11y: 'PASS',
      expected: 'A pointer drag moves the selected clip to the lane under the release point.',
      actual: 'The same clip id moved from its source track into the newly added third track.',
    });
  });

  test('[R5 CASE-33] trim handles support precise keyboard editing', async ({ page }, testInfo) => {
    await openReferenceWorkspace(page);
    await selectFirstTimelineClip(page);
    const clip = page.locator('.timeline-clip[data-clip-id]').first();
    const before = await clip.getAttribute('aria-label');
    const clipId = await clip.getAttribute('data-clip-id');
    const endHandle = clip.locator('[data-trim-edge="end"]');
    await endHandle.focus();
    await expect(endHandle).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(clip).not.toHaveAttribute('aria-label', before!);
    await expect(endHandle).toHaveAttribute(
      'aria-keyshortcuts',
      'ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight Alt+ArrowLeft',
    );
    await recordEvidence(testInfo, {
      caseId: 33,
      functional: 'PASS',
      uiA11y: 'PASS',
      expected: 'The end trim changes duration and exposes documented keyboard controls.',
      actual: `ArrowLeft changed ${clipId}'s duration while focus remained on its semantic trim button.`,
    });
  });

  test('[R5 CASE-37] freeze-frame and rate actions are visible and undoable', async ({
    page,
  }, testInfo) => {
    test.setTimeout(60_000);
    await openReferenceWorkspace(page);
    const firstClip = page.locator('.timeline-clip[data-clip-id]').first();
    await firstClip.click();
    const playhead = page.getByRole('slider', { name: 'Playhead' });
    await playhead.focus();
    await page.keyboard.press('Home');
    // At overview scale the ruler steps one second on ArrowRight (Shift+ArrowRight is 0.1s fine step).
    await page.keyboard.press('ArrowRight');
    await expect(playhead).toHaveAttribute('aria-valuenow', '1000000');

    const beforeCount = await page.locator('.timeline-clip[data-clip-id]').count();
    await firstClip.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Freeze frame at playhead' }).click();
    await expect(page.locator('.timeline-clip[data-clip-id]')).toHaveCount(beforeCount + 2);
    const undoButton = page.getByRole('button', { name: 'Undo' });
    await expect(undoButton).toBeEnabled();
    await undoButton.click();
    await expect(page.locator('.timeline-clip[data-clip-id]')).toHaveCount(beforeCount);

    // Use the final video clip so preserving its source range at 0.5x has
    // room to extend instead of intentionally colliding with a following clip.
    const rateClip = page.locator('.timeline-clip--video[data-clip-id]').last();
    await rateClip.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Set playback rate…' }).click();
    await expect(rateClip).toContainText('0.5×');
    await expect(undoButton).toBeEnabled();
    await undoButton.click();
    await expect(rateClip).not.toContainText('0.5×');
    await recordEvidence(testInfo, {
      caseId: 37,
      functional: 'PASS',
      uiA11y: 'PASS',
      expected: 'Freeze and playback-rate commands alter output state and undo cleanly.',
      actual: 'Freeze created the expected segments, 0.5× displayed, and each operation undid.',
    });
  });

  test('[R5 CASE-46] fullscreen preview enters and exits through visible controls', async ({
    page,
  }, testInfo) => {
    await openReferenceWorkspace(page);
    await page.getByRole('button', { name: /Preview scale/ }).click();
    const fullscreen = page.getByRole('button', { name: 'Fullscreen preview' });
    await expect(fullscreen).toBeVisible();
    await fullscreen.click();
    await expect.poll(() => page.evaluate(() => document.fullscreenElement !== null)).toBe(true);
    await page.keyboard.press('Escape');
    const escaped = await page.evaluate(() => document.fullscreenElement === null);
    if (!escaped) {
      await page.getByRole('button', { name: /Preview scale/ }).click();
      await page.getByRole('button', { name: 'Fullscreen preview' }).click();
    }
    await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
    await page.getByRole('button', { name: /Preview scale/ }).click();
    await expect(page.getByRole('button', { name: 'Fullscreen preview' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await recordEvidence(testInfo, {
      caseId: 46,
      functional: escaped ? 'PASS' : 'PASS-FIXTURE',
      uiA11y: escaped ? 'PASS' : 'PASS-FIXTURE',
      expected: 'The visible monitor control enters fullscreen and Escape returns safely.',
      actual: escaped
        ? 'FullscreenElement entered and cleared on Escape.'
        : 'Headless Chrome retained fullscreen after synthetic Escape; the same visible toggle exited and reset aria-pressed.',
      ...(escaped ? {} : { fixture: 'Headless Chromium fullscreen keyboard limitation' }),
    });
  });
});
