import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { VisualObjectV1 } from '@joy-media/project-schema';
import { EffectsSection } from './InspectorPanel.js';
import { effectRegistry, registerBuiltins } from '@joy-media/visual-effects';

if (!effectRegistry.hasEffect('brightness-contrast')) registerBuiltins();

const OBJECT: VisualObjectV1 = {
  id: 'title-1',
  kind: 'text',
  text: 'Title',
  transform: {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
  },
  effects: [
    { id: 'effect-1', effectId: 'unknown-one', enabled: true, params: {} },
    { id: 'effect-2', effectId: 'unknown-two', enabled: true, params: {} },
  ],
};

describe('Inspector effects ordering controls', () => {
  it('keeps an actionable Effects section visible when the stack is empty', () => {
    const markup = renderToStaticMarkup(
      <EffectsSection
        object={{ ...OBJECT, effects: [] }}
        open={true}
        onToggle={() => undefined}
        playheadUs={0}
        onDispatch={() => undefined}
      />,
    );

    expect(markup).toContain('aria-label="Effects"');
    expect(markup).toContain('No effects applied');
    // Names only: the old instruction sentence under it is gone on purpose (T-D10).
    expect(markup).not.toContain('Effects tab');
  });

  it('renders drag hooks and keyboard-accessible move actions', () => {
    const markup = renderToStaticMarkup(
      <EffectsSection
        object={OBJECT}
        open={true}
        onToggle={() => undefined}
        playheadUs={0}
        onDispatch={() => undefined}
      />,
    );

    expect(markup).toContain('data-effect-instance-id="effect-1"');
    expect(markup).toContain('data-drag-handle="true"');
    expect(markup).toMatch(
      /aria-label="Reorder unknown-one"[^>]*data-drag-handle="true"[^>]*draggable="true"[^>]*><svg[^>]*aria-hidden="true"[^>]*focusable="false"/,
    );
    expect(markup).not.toContain('⠿');
    expect(markup).toContain('aria-label="Move unknown-one up"');
    expect(markup).toContain('aria-label="Move unknown-one down"');
    expect(markup).toContain('aria-label="Move unknown-two up"');
    expect(markup).toContain('aria-label="Move unknown-two down"');
  });

  it('uses the shared property row for a renderer-backed animatable parameter', () => {
    const markup = renderToStaticMarkup(
      <EffectsSection
        object={{
          ...OBJECT,
          effects: [
            {
              id: 'brightness',
              effectId: 'brightness-contrast',
              enabled: true,
              params: { brightness: 0, contrast: 0 },
            },
          ],
        }}
        open={true}
        onToggle={() => undefined}
        playheadUs={0}
        onDispatch={() => undefined}
      />,
    );
    expect(markup).toContain('data-property-row="Brightness"');
    expect(markup).toContain('Add Brightness keyframe at playhead');
    expect(markup).toContain('type="range"');
  });
});

it('uses the shared accordion while keeping closed effect controls unmounted', () => {
  const closed = renderToStaticMarkup(
    <EffectsSection
      object={OBJECT}
      open={false}
      onToggle={() => undefined}
      playheadUs={0}
      onDispatch={() => undefined}
    />,
  );
  expect(closed).toContain('class="section-accordion-trigger"');
  expect(closed).toContain('aria-expanded="false"');
  expect(closed).toContain('hidden=""');
  expect(closed).not.toContain('data-effect-instance-id=');
  const open = renderToStaticMarkup(
    <EffectsSection
      object={OBJECT}
      open={true}
      onToggle={() => undefined}
      playheadUs={0}
      onDispatch={() => undefined}
    />,
  );
  expect(open).toContain('aria-expanded="true"');
  expect(open).toContain('data-effect-instance-id="effect-1"');
});
