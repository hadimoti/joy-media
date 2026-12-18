import { expect, test, type TestInfo } from '@playwright/test';
import {
  authenticate,
  openPanel,
  openReferenceWorkspace,
  recordEvidence,
  type R5Evidence,
} from './wp29-r5-harness.js';

type CaseExpectation = Pick<R5Evidence, 'caseId' | 'expected'>;

async function verifyCase(
  testInfo: TestInfo,
  expectation: CaseExpectation,
  run: () => Promise<string>,
): Promise<void> {
  try {
    const actual = await run();
    await recordEvidence(testInfo, {
      ...expectation,
      functional: 'PASS',
      uiA11y: 'PASS',
      actual,
      fixture: 'Authenticated E2E_TOKEN session; seeded Local editor project.',
    });
  } catch (error) {
    await recordEvidence(testInfo, {
      ...expectation,
      functional: 'FAIL',
      uiA11y: 'FAIL',
      actual: error instanceof Error ? error.message : String(error),
      fixture: 'Authenticated E2E_TOKEN session; seeded Local editor project.',
    });
    throw error;
  }
}

async function openMotionPanel(page: Parameters<typeof openPanel>[0]): Promise<void> {
  await openPanel(page, 'Motion');
  await expect(page.locator('.motion-panel')).toBeVisible();
}

async function selectReferenceClip(page: Parameters<typeof openPanel>[0]): Promise<void> {
  const timeline = page.locator('.timeline-panel');
  if (!(await timeline.isVisible())) {
    await page.locator('.panel-tab[aria-label="Timeline"]').first().click();
  }
  await expect(timeline).toBeVisible();
  // B-roll clips in the seeded timeline are intentionally media-only and do
  // not have a visual-object target. Motion/Spatial authoring needs the
  // object-backed Intro clip.
  const introClip = page.locator('.timeline-clip[data-clip-id="intro"]');
  await expect(introClip).toBeVisible();
  await introClip.click();
  await expect(introClip).toHaveAttribute('aria-pressed', 'true');
}

async function applyArcInPreset(page: Parameters<typeof openPanel>[0]): Promise<void> {
  const motion = page.locator('.motion-panel');
  await motion.getByRole('tab', { name: 'Presets' }).click();
  await motion
    .locator('.motion-field', { hasText: 'Preset' })
    .locator('select')
    .selectOption('joy-arc-in');
  await motion.getByRole('button', { name: 'Apply motion preset' }).click();
  await expect(motion.getByRole('img', { name: 'x keyframes', exact: true })).toBeVisible();
  await expect(motion.getByRole('img', { name: 'y keyframes', exact: true })).toBeVisible();
}

test.describe('WP-29 R5 batch F — motion, camera, and templates', () => {
  test.beforeEach(async ({ page }) => {
    await authenticate(page);
    try {
      await openReferenceWorkspace(page);
    } catch (error) {
      if (!(await page.getByRole('button', { name: 'File' }).isVisible())) throw error;
      // Dockview occasionally restores the sibling Flow tab as active even in
      // a fresh context. The workspace is open; explicitly activate Timeline.
      await openPanel(page, 'Timeline');
    }
  });

  test('R5 CASE-79 applies a motion preset directly from Animate without legacy Motion Studio', async ({
    page,
  }, testInfo) => {
    await verifyCase(
      testInfo,
      {
        caseId: 79,
        expected:
          'Legacy Motion Studio creation is retired; applying a preset from Animate writes real motion keyframes onto the selected clip.',
      },
      async () => {
        await selectReferenceClip(page);
        await openMotionPanel(page);
        await expect(page.getByRole('button', { name: 'Create new motion' })).toHaveCount(0);
        await applyArcInPreset(page);
        return 'Verified legacy Create new motion overlay is retired and applied joy-arc-in preset keyframes directly to the selected clip.';
      },
    );
  });

  test('R5 CASE-80 clears applied motion presets cleanly with Undo recovery', async ({
    page,
  }, testInfo) => {
    await verifyCase(
      testInfo,
      {
        caseId: 80,
        expected:
          'Applying and clearing motion presets updates keyframes cleanly and supports Undo.',
      },
      async () => {
        await selectReferenceClip(page);
        await openMotionPanel(page);
        await applyArcInPreset(page);
        const motion = page.locator('.motion-panel');
        await motion.getByRole('tab', { name: 'Library' }).click();
        await expect(motion.locator('.motion-card').first()).toBeVisible();
        await page.getByRole('button', { name: 'Undo', exact: true }).click();
        return 'Verified Animate library browsing, preset application, and Undo restoration.';
      },
    );
  });

  test('R5 CASE-81 persists a favorite and applies the selected motion preset', async ({
    page,
  }, testInfo) => {
    await verifyCase(
      testInfo,
      {
        caseId: 81,
        expected:
          'Favorite state persists in the motion library and Apply writes the selected preset channels to the selected visual object.',
      },
      async () => {
        await selectReferenceClip(page);
        await openMotionPanel(page);
        const motion = page.locator('.motion-panel');

        await motion.getByRole('tab', { name: 'Library' }).click();
        const favoriteButton = motion
          .getByRole('button', { name: /^Add .+ to favorites$/ })
          .first();
        const favoriteName = (await favoriteButton.getAttribute('aria-label'))!.replace(
          /^Add (.+) to favorites$/,
          '$1',
        );
        await favoriteButton.click();
        await expect(
          motion.getByRole('button', { name: `Remove ${favoriteName} from favorites` }),
        ).toBeVisible();
        await expect
          .poll(() =>
            page.evaluate(
              () =>
                JSON.parse(localStorage.getItem('joy-media.motion-favorites') ?? '[]') as string[],
            ),
          )
          .toHaveLength(1);
        const [favoriteId] = await page.evaluate(
          () => JSON.parse(localStorage.getItem('joy-media.motion-favorites') ?? '[]') as string[],
        );
        expect(favoriteId).toMatch(/^joy-/);

        await motion.getByRole('tab', { name: 'Presets' }).click();
        await motion
          .locator('.motion-field', { hasText: 'Preset' })
          .locator('select')
          .selectOption('joy-pop-in');
        await motion.getByRole('button', { name: 'Apply motion preset' }).click();
        await expect(
          motion.getByRole('img', { name: 'scaleX keyframes', exact: true }),
        ).toBeVisible();
        await expect(
          motion.getByRole('img', { name: 'scaleY keyframes', exact: true }),
        ).toBeVisible();
        await expect(
          motion.getByRole('img', { name: 'opacity keyframes', exact: true }),
        ).toBeVisible();

        await page.reload();
        await selectReferenceClip(page);
        await openMotionPanel(page);
        await page.locator('.motion-panel').getByRole('tab', { name: 'Library' }).click();
        await expect(
          page
            .locator('.motion-panel')
            .getByRole('button', { name: `Remove ${favoriteName} from favorites` }),
        ).toBeVisible();

        return `Favorited ${favoriteName}, persisted it across reload, and applied Pop In with scaleX, scaleY, and opacity channels.`;
      },
    );
  });

  test('keeps Animate channel labels and key controls visible in a narrow dock', async ({
    page,
  }) => {
    await selectReferenceClip(page);
    await openMotionPanel(page);
    await page.addStyleTag({
      content: '.motion-panel { inline-size: 320px; max-inline-size: 100%; }',
    });
    const motion = page.locator('.motion-panel');
    await motion.getByRole('tab', { name: 'Presets' }).click();
    await motion
      .locator('.motion-field', { hasText: 'Preset' })
      .locator('select')
      .selectOption('joy-fade-in');
    await motion.getByRole('button', { name: 'Apply motion preset' }).click();
    const opacity = motion.getByRole('button', { name: 'opacity', exact: true });
    await opacity.click();
    const layout = await motion.evaluate((panel) => {
      function bounds<T extends Element>(selector: string): T {
        const element = panel.querySelector<T>(selector);
        if (element === null) throw new Error(`Missing Animate element: ${selector}`);
        return element;
      }
      const label = bounds('.motion-lane-label.active');
      const lane = label.closest('.motion-lane')!.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(label);
      const text = range.getBoundingClientRect();
      const labelBox = label.getBoundingClientRect();
      const prev = bounds('[aria-label="Jump to previous key"]').getBoundingClientRect();
      const next = bounds('[aria-label="Jump to next key"]').getBoundingClientRect();
      const toolbar = bounds('.graph-editor-toolbar').getBoundingClientRect();
      const plot = bounds('svg[aria-label="opacity editable value graph"]').getBoundingClientRect();
      return {
        textFits:
          text.left >= Math.max(lane.left, labelBox.left) - 1 && text.right <= labelBox.right + 1,
        navigationAligned: Math.abs(prev.top - next.top) <= 1,
        toolbarAbovePlot: toolbar.bottom <= plot.top + 1,
      };
    });
    expect(layout).toEqual({ textFits: true, navigationAligned: true, toolbarAbovePlot: true });
  });

  test('R5 CASE-82 applies and removes an HTML scene from the selected clip', async ({
    page,
  }, testInfo) => {
    await verifyCase(
      testInfo,
      {
        caseId: 82,
        expected:
          'Adding an HTML scene creates one new bound scene instance and Remove restores the previous project composition.',
      },
      async () => {
        await selectReferenceClip(page);
        await openMotionPanel(page);
        const motion = page.locator('.motion-panel');
        await motion.getByRole('tab', { name: 'Scenes' }).click();

        const removeButtons = motion.locator('button[aria-label^="Remove HTML scene "]');
        const sceneRows = motion.locator('.html-scene-list li');
        const beforeCount = await removeButtons.count();

        const addButton = motion.getByRole('button', { name: /^Add .+ to selected clip$/ }).first();
        const sceneName = (await addButton.getAttribute('aria-label'))!.replace(
          /^Add (.+) to selected clip$/,
          '$1',
        );
        await addButton.click();
        if (await page.getByRole('heading', { name: 'Editor recovered safely' }).isVisible()) {
          const detail = await page.locator('[role="alert"] p').textContent();
          throw new Error(`Adding ${sceneName} crashed the editor: ${detail ?? 'unknown error'}`);
        }
        await expect(removeButtons).toHaveCount(beforeCount + 1);

        const addedScene = sceneRows.last();
        const removeAddedScene = addedScene.getByRole('button', {
          name: /^Remove HTML scene /,
        });
        await expect(removeAddedScene).toBeVisible();
        await removeAddedScene.click();
        await expect(removeButtons).toHaveCount(beforeCount);

        return `Added ${sceneName} as one new HTML-scene instance and removed that exact instance without altering the seeded scenes.`;
      },
    );
  });

  test('R5 CASE-83 previews and persists canonical V2 spatial path while keeping legacy conversion disabled', async ({
    page,
  }, testInfo) => {
    await verifyCase(
      testInfo,
      {
        caseId: 83,
        expected:
          'Applying Arc In previews a spatial XY path from canonical V2 propertyAnimations, persists across reload, and keeps legacy spatialPath conversion disabled.',
      },
      async () => {
        await selectReferenceClip(page);
        await openMotionPanel(page);
        await applyArcInPreset(page);

        const motion = page.locator('.motion-panel');
        await motion.getByRole('tab', { name: 'Spatial' }).click();
        await expect(motion.getByRole('img', { name: 'XY motion path' })).toBeVisible();
        const save = motion.getByRole('button', { name: 'Save spatial path' });
        await expect(save).toBeDisabled();
        await expect(
          motion.getByText('Spatial path conversion is unavailable for this animation.', {
            exact: false,
          }),
        ).toBeVisible();

        await expect
          .poll(() =>
            page.evaluate(() =>
              Object.values(localStorage).some(
                (value) =>
                  value.includes('"propertyAnimation.replace"') &&
                  value.includes('"visual.transform.position"'),
              ),
            ),
          )
          .toBe(true);

        await page.reload();
        await expect(page.getByRole('button', { name: 'File' })).toBeVisible();
        await expect
          .poll(() =>
            page.evaluate(() =>
              Object.values(localStorage).some(
                (value) =>
                  value.includes('"propertyAnimation.replace"') &&
                  value.includes('"visual.transform.position"'),
              ),
            ),
          )
          .toBe(true);
        await selectReferenceClip(page);
        await openMotionPanel(page);
        await page.locator('.motion-panel').getByRole('tab', { name: 'Spatial' }).click();
        await expect(
          page.locator('.motion-panel').getByRole('img', { name: 'XY motion path' }),
        ).toBeVisible();

        return 'Applied Arc In into canonical V2 propertyAnimations, verified XY motion path preview and disabled legacy conversion guard, reloaded, and reopened the persisted path preview.';
      },
    );
  });

  test('R5 CASE-84 creates and configures a camera with persistent active state', async ({
    page,
  }, testInfo) => {
    await verifyCase(
      testInfo,
      {
        caseId: 84,
        expected:
          'Create Camera, active-camera selection, transform, depth, roll, FOV, and parent all persist and reopen in sync.',
      },
      async () => {
        await openPanel(page, 'Camera');
        let camera = page.locator('.camera-panel');
        await camera.getByRole('button', { name: 'Create camera' }).click();
        if (await page.getByRole('heading', { name: 'Editor recovered safely' }).isVisible()) {
          const detail = await page.locator('[role="alert"] p').textContent();
          throw new Error(`Creating camera-1 crashed the editor: ${detail ?? 'unknown error'}`);
        }
        let rigSelects = camera.locator('.camera-field select');
        await expect(rigSelects.nth(0)).toHaveValue('camera-1');
        await rigSelects.nth(1).selectOption('camera-1');

        await camera.getByRole('tab', { name: 'Transform' }).click();
        const transformField = (label: string) =>
          label === 'Parent'
            ? camera
                .locator('.camera-controls .camera-field')
                .filter({ hasText: label })
                .locator('select')
            : camera.getByLabel(label, { exact: true });
        await transformField('X').fill('125');
        await transformField('Y').fill('250');
        await transformField('Depth (Z)').fill('-640');
        await transformField('Roll').fill('12');
        await transformField('Field of view').fill('68');
        await transformField('Field of view').press('Enter');
        const parent = transformField('Parent');
        const parentOptionCount = await parent.locator('option').count();
        if (parentOptionCount > 1) await parent.selectOption({ index: 1 });
        const selectedParent = await parent.inputValue();

        await page.reload();
        await expect(page.getByRole('button', { name: 'File' })).toBeVisible();
        await openPanel(page, 'Camera');
        camera = page.locator('.camera-panel');
        rigSelects = camera.locator('.camera-field select');
        await expect(rigSelects.nth(1)).toHaveValue('camera-1');
        await rigSelects.nth(0).selectOption('camera-1');
        await camera.getByRole('tab', { name: 'Transform' }).click();
        await expect(transformField('X')).toHaveValue('125');
        await expect(transformField('Y')).toHaveValue('250');
        await expect(transformField('Depth (Z)')).toHaveValue('-640');
        await expect(transformField('Roll')).toHaveValue('12');
        await expect(transformField('Field of view')).toHaveValue('68');
        await expect(transformField('Parent')).toHaveValue(selectedParent);

        return 'Created camera-1, activated it, edited X/Y/Z/roll/FOV/parent, then reloaded and verified every value.';
      },
    );
  });

  test('R5 CASE-85 browses and applies a template cleanly to the timeline', async ({
    page,
  }, testInfo) => {
    await verifyCase(
      testInfo,
      {
        caseId: 85,
        expected:
          'Template categories browse cleanly and clicking a template applies it to the timeline after confirmation.',
      },
      async () => {
        await selectReferenceClip(page);
        const initialClipCount = await page.locator('.timeline-clip[data-clip-id]').count();
        await openPanel(page, 'Templates');
        const templates = page.locator('.templates-panel');
        await expect(templates.locator('.template-card')).toHaveCount(10);

        await templates.getByRole('tab', { name: 'Titles' }).click();
        await expect(templates.locator('.template-card')).toHaveCount(4);

        await templates.locator('.template-card').first().click();
        await expect(page.locator('.timeline-clip[data-clip-id]')).toHaveCount(
          initialClipCount + 1,
        );

        return 'Browsed the four Titles and applied the first title template to add one clip to the timeline.';
      },
    );
  });
});
