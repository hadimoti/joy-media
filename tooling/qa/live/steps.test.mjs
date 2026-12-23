import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakePage } from './fake-page.mjs';
import { importThroughLeftPanel } from './steps.mjs';

function importPage({ mediaAppearsOnAttempt = 2, directInputCount = 1 } = {}) {
  let mediaWaits = 0;
  const page = createFakePage({
    answers: ({ path, method, fn }) => {
      if (method === 'evaluate' && fn === 'readOpenMenu') {
        return { open: true, group: 'View', items: [{ label: 'Create' }] };
      }
      if (path.includes('data-feature-tool') && path.includes('media') && method === 'isVisible')
        return false;
      if (path.includes('data-feature-tool') && path.includes('media') && method === 'waitFor') {
        mediaWaits += 1;
        if (mediaWaits < mediaAppearsOnAttempt) throw new Error('Media is not visible yet');
      }
      if (path.includes('.panel-tab') && method === 'evaluateAll') return ['Enhance'];
      if (path.includes('Media file') && method === 'count') return directInputCount;
      return undefined;
    },
  });
  return { page, mediaWaits: () => mediaWaits };
}

test('left-panel import repeats View > Create and uploads directly when the Media file input exists', async () => {
  const { page, mediaWaits } = importPage({ mediaAppearsOnAttempt: 2, directInputCount: 1 });

  await importThroughLeftPanel(page, 'fixture.mp4');

  assert.equal(mediaWaits(), 2);
  assert.equal(page.calls.filter((call) => call.includes('Create')).length >= 2, true);
  assert.ok(
    page.calls.some(
      (call) =>
        call.includes('Media file') && !call.includes('dialog') && call.includes('.setInputFiles('),
    ),
  );
  assert.equal(
    page.calls.some((call) => call.includes('Confirm import')),
    false,
  );
  assert.ok(
    page.calls.some(
      (call) =>
        call.includes('.asset-card') && call.includes('fixture.mp4') && call.includes('.waitFor('),
    ),
  );
});

test('left-panel import falls back to the Import media dialog and Confirm import when no direct input exists', async () => {
  const { page, mediaWaits } = importPage({ mediaAppearsOnAttempt: 2, directInputCount: 0 });

  await importThroughLeftPanel(page, 'fixture.mp4');

  assert.equal(mediaWaits(), 2);
  assert.equal(page.calls.filter((call) => call.includes('Create')).length >= 2, true);
  assert.ok(
    page.calls.some(
      (call) =>
        call.includes('getByRole("button"') &&
        call.includes('Import media') &&
        call.includes('.click('),
    ),
  );
  assert.ok(
    page.calls.some(
      (call) =>
        call.includes('getByRole("dialog"') &&
        call.includes('Media file') &&
        call.includes('.setInputFiles('),
    ),
  );
  assert.ok(page.calls.some((call) => call.includes('Confirm import') && call.includes('.click(')));
  assert.ok(
    page.calls.some(
      (call) =>
        call.includes('.asset-card') && call.includes('fixture.mp4') && call.includes('.waitFor('),
    ),
  );
});

test('left-panel import reports visible dock tab names after both Create attempts fail', async () => {
  const { page, mediaWaits } = importPage({ mediaAppearsOnAttempt: 3, directInputCount: 1 });

  await assert.rejects(
    importThroughLeftPanel(page, 'fixture.mp4'),
    /Media tab did not appear after View > Create twice; visible dock tabs: Enhance/u,
  );

  assert.equal(mediaWaits(), 2);
});
