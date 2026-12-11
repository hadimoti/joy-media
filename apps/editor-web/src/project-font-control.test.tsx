import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { DEFAULT_TEXT_STYLE_V1 } from '@joy-media/project-schema';
import { createProjectFontSelectionGuard, TextEditor } from './TextPanel.js';

it('offers declared project fonts and a named project-font import control', () => {
  const family = `joy-project-${'a'.repeat(64)}`;
  const transform = {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
  };
  const markup = renderToStaticMarkup(
    <TextEditor
      object={{
        id: 'title',
        kind: 'text',
        text: 'Synthetic',
        transform,
        textStyle: DEFAULT_TEXT_STYLE_V1,
      }}
      onChange={() => undefined}
      projectFonts={[{ family, label: 'Synthetic font' }]}
      onImportProjectFont={async () => undefined}
    />,
  );
  expect(markup).toContain('Synthetic font');
  expect(markup).toContain('aria-label="Import project font"');
});

it('keeps the captured title valid while its selection remains unchanged', () => {
  const selection = createProjectFontSelectionGuard();
  selection.update('title-a');
  const stillSelected = selection.capture('title-a');
  expect(stillSelected()).toBe(true);
  selection.update('title-a');
  expect(stillSelected()).toBe(true);
});

it('invalidates a pending font selection when the active title changes from A to B', () => {
  const selection = createProjectFontSelectionGuard();
  selection.update('title-a');
  const stillSelected = selection.capture('title-a');
  selection.update('title-b');
  expect(stillSelected()).toBe(false);
});

it('invalidates A after A to B to A and permits a new import for the current A', () => {
  const selection = createProjectFontSelectionGuard();
  selection.update('title-a');
  const pendingA = selection.capture('title-a');
  selection.update('title-b');
  selection.update('title-a');
  expect(pendingA()).toBe(false);
  expect(selection.capture('title-a')()).toBe(true);
});

it('invalidates a pending font selection when the Text panel unmounts', () => {
  const selection = createProjectFontSelectionGuard();
  selection.update('title-a');
  const stillSelected = selection.capture('title-a');
  selection.invalidate();
  expect(stillSelected()).toBe(false);
});
