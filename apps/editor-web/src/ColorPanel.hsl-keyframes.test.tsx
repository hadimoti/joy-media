// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HSL_BAND_IDS,
  canonicalBindingKey,
  colorPropertyBinding,
  createEmptyEditorProject,
  createIdentityColorGrade,
  type AnimationValueV2,
  type ColorPropertyScopeV2,
  type JoyProjectV1,
  type KeyframeV1,
} from '@joy-media/project-schema';
import {
  VisualObjectProjectHistory,
  type VisualObjectTransaction,
} from '@joy-media/property-system';
import { ColorPanel } from './ColorPanel.js';
import { colorGradePreview } from './color-grade-preview.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LOCAL_TIME_US = 500_000;
const CLIP_START_US = 2_000_000;
const CLIP_ID = 'clip-hsl-toggle';
const AUTHORED_SHIFT = 23;
const endpoints: readonly KeyframeV1[] = [
  { timeUs: 0, value: -170, interpolation: 'hold' },
  { timeUs: 1_000_000, value: 170, interpolation: 'linear' },
];
let root: Root | undefined;
let container: HTMLDivElement | undefined;
let history: VisualObjectProjectHistory;
let dispatched: VisualObjectTransaction[];
let activeScope: ColorPropertyScopeV2;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  colorGradePreview.set(undefined);
});

function binding(scope: ColorPropertyScopeV2, propertyId: string) {
  return colorPropertyBinding(scope, propertyId, scope === 'clip' ? CLIP_ID : undefined);
}

function fixture(
  scope: ColorPropertyScopeV2,
  propertyId: string,
  kind: 'hue' | 'scalar' | 'angle',
  keyframes: readonly KeyframeV1[],
): JoyProjectV1 {
  const base = createEmptyEditorProject({
    projectId: 'hsl-desktop-toggle',
    title: 'HSL Desktop toggle',
    now: '2026-11-28T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
    durationUs: 4_000_000,
  }).visual;
  const identity = createIdentityColorGrade();
  const grade = {
    ...identity,
    hsl: identity.hsl!.map((band) => ({ ...band, hueShift: AUTHORED_SHIFT })),
  };
  const target = binding(scope, propertyId);
  const unrelated = binding(scope === 'clip' ? 'output' : 'clip', 'adjust.exposure');
  return {
    ...base,
    colorGrade: grade,
    clipColorGrades: { [CLIP_ID]: grade },
    propertyAnimations: {
      [canonicalBindingKey(target)]: { binding: target, value: { kind, curve: { keyframes } } },
      [canonicalBindingKey(unrelated)]: {
        binding: unrelated,
        value: {
          kind: 'scalar',
          curve: { keyframes: [{ timeUs: 123_456, value: 0.75, interpolation: 'linear' }] },
        },
      },
    },
  };
}

function render(): void {
  act(() => {
    root!.render(
      <ColorPanel
        project={history.present}
        onChange={vi.fn()}
        {...(activeScope === 'clip'
          ? {
              selectedClipId: CLIP_ID,
              selectedClipStartUs: CLIP_START_US,
              selectedClipDurationUs: 1_000_000,
            }
          : {})}
        playheadUs={LOCAL_TIME_US + (activeScope === 'clip' ? CLIP_START_US : 0)}
        onDispatch={(transaction) => {
          dispatched.push(transaction);
          history.apply(transaction);
        }}
      />,
    );
  });
}

function mount(project: JoyProjectV1, scope: ColorPropertyScopeV2): void {
  history = new VisualObjectProjectHistory(project);
  dispatched = [];
  activeScope = scope;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  render();
}

function element(selector: string): HTMLElement {
  const result = container!.querySelector<HTMLElement>(selector);
  if (result === null) throw new Error('Missing ColorPanel control: ' + selector);
  return result;
}

function click(selector: string): void {
  act(() => element(selector).click());
  render();
}

function readValue(scope: ColorPropertyScopeV2, propertyId: string): AnimationValueV2 | undefined {
  return history.present.propertyAnimations?.[canonicalBindingKey(binding(scope, propertyId))]
    ?.value;
}

function unchangedExceptChannel(
  before: JoyProjectV1,
  scope: ColorPropertyScopeV2,
  propertyId: string,
) {
  const id = canonicalBindingKey(binding(scope, propertyId));
  expect(history.present).toEqual({
    ...before,
    propertyAnimations: {
      ...before.propertyAnimations,
      [id]: history.present.propertyAnimations![id],
    },
  });
}

// JSON object member order is not document content. Check the complete document,
// including every channel, key, interpolation and non-animation field.
function exactUndoAndRedo(beforeJson: string): void {
  const afterJson = JSON.stringify(history.present);
  expect(history.undoRecords).toHaveLength(1);
  history.undo();
  render();
  expect(history.present).toStrictEqual(JSON.parse(beforeJson));
  expect(history.canUndo).toBe(false);
  history.redo();
  render();
  expect(history.present).toStrictEqual(JSON.parse(afterJson));
  history.undo();
  render();
  expect(history.present).toStrictEqual(JSON.parse(beforeJson));
}

describe('ColorPanel preserves saved HSL hue-shift keys through the real toggle handler', () => {
  for (const scope of ['clip', 'output'] as const)
    for (const band of HSL_BAND_IDS) {
      const propertyId = 'hsl.' + band + '.hueShift';
      const label = band[0]!.toUpperCase() + band.slice(1) + ' Hue shift';

      it(
        scope + ' ' + band + ': adds between saved hue-kind keys and exactly undoes migration',
        () => {
          const before = fixture(scope, propertyId, 'hue', endpoints);
          const beforeJson = JSON.stringify(before);
          mount(before, scope);
          click('[data-panel-tab-id="hsl"]');
          expect(dispatched).toHaveLength(0);
          expect(history.present).toStrictEqual(JSON.parse(beforeJson));
          click('button[aria-label="Add ' + label + ' keyframe at playhead"]');

          expect(readValue(scope, propertyId)).toEqual({
            kind: 'scalar',
            curve: {
              keyframes: [
                endpoints[0],
                { timeUs: LOCAL_TIME_US, value: AUTHORED_SHIFT, interpolation: 'linear' },
                endpoints[1],
              ],
            },
          });
          expect(dispatched).toHaveLength(1);
          expect(dispatched[0]!.commands[0]).toMatchObject({
            type: 'propertyAnimation.setKey',
            payload: {
              binding: binding(scope, propertyId),
              key: { kind: 'scalar', keyframe: { timeUs: LOCAL_TIME_US } },
            },
          });
          unchangedExceptChannel(before, scope, propertyId);
          exactUndoAndRedo(beforeJson);
        },
      );

      it(
        scope + ' ' + band + ': removes only the saved key at the playhead and exactly undoes',
        () => {
          const before = fixture(scope, propertyId, 'hue', [
            endpoints[0]!,
            { timeUs: LOCAL_TIME_US, value: -12, interpolation: 'hold' },
            endpoints[1]!,
          ]);
          const beforeJson = JSON.stringify(before);
          mount(before, scope);
          click('[data-panel-tab-id="hsl"]');
          click('button[aria-label="Remove ' + label + ' keyframe at playhead"]');

          expect(readValue(scope, propertyId)).toEqual({
            kind: 'hue',
            curve: { keyframes: endpoints },
          });
          expect(dispatched).toHaveLength(1);
          expect(dispatched[0]!.commands[0]).toEqual({
            type: 'propertyAnimation.removeKey',
            payload: { binding: binding(scope, propertyId), timeUs: LOCAL_TIME_US },
          });
          unchangedExceptChannel(before, scope, propertyId);
          exactUndoAndRedo(beforeJson);
        },
      );
    }

  it.each([
    ['hsl', 'hsl.red.hueShift', 'Red Hue shift', 'angle', 'scalar'],
    ['hsl', 'hsl.red.saturation', 'Red Saturation', 'hue', 'scalar'],
    ['hsl', 'hsl.red.hue', 'Red Hue', 'scalar', 'hue'],
    ['hsl', 'hsl.red.hueWidth', 'Red Width', 'scalar', 'hue'],
    ['adjust', 'adjust.hue', 'Hue', 'scalar', 'hue'],
    ['adjust', 'adjust.exposure', 'Exposure', 'hue', 'scalar'],
  ] as const)(
    'retains replacement for unrelated %s %s kind mismatches',
    (tab, propertyId, label, previousKind, requestedKind) => {
      const before = fixture('output', propertyId, previousKind, [
        endpoints[0]!,
        { timeUs: LOCAL_TIME_US, value: 0, interpolation: 'linear' },
        endpoints[1]!,
      ]);
      const beforeJson = JSON.stringify(before);
      mount(before, 'output');
      click('[data-panel-tab-id="' + tab + '"]');
      click('button[aria-label="Remove ' + label + ' keyframe at playhead"]');

      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]!.commands[0]).toMatchObject({
        type: 'propertyAnimation.replace',
        payload: {
          binding: binding('output', propertyId),
          value: {
            kind: requestedKind,
            curve: { keyframes: [{ timeUs: LOCAL_TIME_US }] },
          },
        },
      });
      unchangedExceptChannel(before, 'output', propertyId);
      exactUndoAndRedo(beforeJson);
    },
  );
});
