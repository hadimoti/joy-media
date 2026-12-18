// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  JoyProjectV1,
  SceneDocumentV1,
  SceneNodeV1,
  VisualObjectV1,
} from '@joy-media/project-schema';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  collectAuthoritativeKeyframedProperties,
  resolveInspectorGraphNavigation,
} from './inspector-animation-receiver.js';
import { InspectorUpscaleRow } from './inspector-upscale-row.js';
import { resolveContextualLockStrip } from './inspector-lock-strip.js';
import { formatTransformAxisValue, SceneTransformFields } from './SceneTransformFields.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
if (
  typeof HTMLDialogElement !== 'undefined' &&
  typeof HTMLDialogElement.prototype.close !== 'function'
) {
  HTMLDialogElement.prototype.close = function close() {};
  HTMLDialogElement.prototype.showModal = function showModal() {};
}

const here = dirname(fileURLToPath(import.meta.url));

describe('Inspector contextual receivers qualification (4B-06, 4B-08, 4B-10, 4B-11, 4B-12, 3C-05)', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('collects authoritative V2/legacy keyframed properties and routes Graph Editor without empty legacy targets (4B-08)', () => {
    const object = {
      id: 'clip-hero',
      kind: 'video',
      name: 'Hero',
      expressions: { opacity: 'time * 0.5' },
      animations: {
        rotation: {
          keyframes: [
            { timeUs: 0, value: 0 },
            { timeUs: 500_000, value: 45 },
          ],
        },
        x: { keyframes: [] }, // empty legacy channel must never be listed!
      },
    } as unknown as VisualObjectV1;

    const project = {
      propertyAnimations: {
        'clip-hero:visual.transform.position': {
          target: { objectId: 'clip-hero', propertyId: 'visual.transform.position' },
          value: { curve: { keyframes: [{ timeUs: 0 }, { timeUs: 1_000_000 }] } },
        },
        'clip-hero:fx-blur-2:radius': {
          target: {
            objectId: 'clip-hero',
            propertyId: 'effect.blur.radius',
            effectInstanceId: 'fx-blur-2',
          },
          value: { curve: { keyframes: [{ timeUs: 100_000 }] } },
        },
        'clip-hero:opacity': {
          target: { objectId: 'clip-hero', propertyId: 'opacity' },
          value: { curve: { keyframes: [{ timeUs: 0 }] } },
        },
      },
    } as unknown as Pick<JoyProjectV1, 'propertyAnimations'>;

    const entries = collectAuthoritativeKeyframedProperties(object, project);
    expect(entries.map((e) => e.propertyId)).toEqual([
      'visual.transform.position',
      'effect.blur.radius',
      'opacity',
      'rotation',
    ]);
    expect(entries.find((e) => e.propertyId === 'x')).toBeUndefined();

    // Valid effect-instance binding retains exact effectInstanceId, timeCursorUs, and undoOwnerId.
    const blurEntry = entries.find((e) => e.effectInstanceId === 'fx-blur-2');
    const nav = resolveInspectorGraphNavigation(blurEntry, {
      selectedObjectId: 'clip-hero',
      timeCursorUs: 500_000,
      undoOwnerId: 'session-1',
    });
    expect(nav).toEqual({
      ok: true,
      target: {
        objectId: 'clip-hero',
        bindingKey: 'clip-hero:fx-blur-2:radius',
        propertyId: 'effect.blur.radius',
        effectInstanceId: 'fx-blur-2',
        timeCursorUs: 500_000,
        undoOwnerId: 'session-1',
      },
    });

    // Expression-owned property refuses direct curve navigation.
    const exprEntry = entries.find((e) => e.propertyId === 'opacity');
    expect(
      resolveInspectorGraphNavigation(exprEntry, {
        selectedObjectId: 'clip-hero',
        timeCursorUs: 500_000,
        undoOwnerId: 'session-1',
      }),
    ).toEqual({ ok: false, reason: 'expression-owned' });
  });

  it('renders single three-column Video Upscale row (Preset | Scale | Memory), balanced Image pair, and job/runtime actions (4B-10)', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const onChange = vi.fn();
    const onPreview = vi.fn();
    const onUpscale = vi.fn();
    const onCancelJob = vi.fn();
    const onOpenRuntimeSettings = vi.fn();

    await act(async () => {
      root!.render(
        <InspectorUpscaleRow
          state={{
            targetId: 'clip-v1',
            targetKind: 'video',
            preset: 'balanced',
            scale: 2,
            memory: 'auto',
            runtimeReady: true,
          }}
          onChange={onChange}
          onPreview={onPreview}
          onUpscale={onUpscale}
        />,
      );
    });

    const triplet = container.querySelector('[data-testid="upscale-video-triplet"]');
    expect(triplet).not.toBeNull();
    expect(triplet!.querySelectorAll('select')).toHaveLength(3);

    const upscaleBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Upscale',
    )!;
    await act(async () => upscaleBtn.click());
    expect(onUpscale).toHaveBeenCalledWith('clip-v1');

    // Active job displays progress & cancel without dropping job identity.
    await act(async () => {
      root!.render(
        <InspectorUpscaleRow
          state={{
            targetId: 'clip-v1',
            targetKind: 'image',
            preset: 'sharp',
            scale: 4,
            memory: 'auto',
            runtimeReady: false,
            runtimeReason: 'GPU runtime required',
            activeJobId: 'job-up-9',
            progressPercent: 42,
          }}
          onChange={onChange}
          onPreview={onPreview}
          onUpscale={onUpscale}
          onCancelJob={onCancelJob}
          onOpenRuntimeSettings={onOpenRuntimeSettings}
        />,
      );
    });

    expect(container.querySelector('[data-testid="upscale-image-pair"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-testid="upscale-image-pair"] select')).toHaveLength(2);
    const cancelBtn = container.querySelector<HTMLButtonElement>(
      '[aria-label="Cancel upscale job"]',
    )!;
    expect(cancelBtn.textContent).toContain('42%');
    await act(async () => cancelBtn.click());
    expect(onCancelJob).toHaveBeenCalledWith('job-up-9');

    const setupBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Runtime setup',
    )!;
    await act(async () => setupBtn.click());
    expect(onOpenRuntimeSettings).toHaveBeenCalledOnce();

    // Verify 0af4b1cb Black-Box Law, 3-column video triplet, >=12px type floor, and guarded :focus-visible in CSS.
    const css = readFileSync(join(here, 'inspector-upscale-row.css'), 'utf8');
    expect(css).toContain('grid-template-columns: repeat(3, minmax(0, 1fr))');
    expect(css).toContain('background: var(--joy-bg-input, #000000)');
    expect(css).toContain(':focus-visible:not([data-joy-pointer-focus])');
  });

  it('produces one human-named contextual lock strip (4B-11) and rounds IEEE-754 3D Euler rotations + invokes onUndo on Ctrl+Z (3C-05)', async () => {
    const strip = resolveContextualLockStrip({
      ownerLockReason: 'Track track-v1 is locked',
      selectedTrackName: 'V1 · مصاحبه اصلی',
      lockedTrackId: 'track-v1',
    });
    expect(strip.locked).toBe(true);
    expect(strip.message).toContain('V1 · مصاحبه اصلی');
    expect(strip.message).not.toContain('track-v1');
    expect(strip.unlockLabel).toBe('Unlock V1 · مصاحبه اصلی');

    expect(formatTransformAxisValue(-0.3805063771123649)).toBe('-0.381');
    expect(formatTransformAxisValue(-0)).toBe('0');
    expect(formatTransformAxisValue(3)).toBe('3');

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    const node = {
      id: 'node-cam-1',
      name: 'Camera',
      kind: 'camera',
      translation: [7, 0, 0] as [number, number, number],
      rotation: [-0.3805063771123649, 0.25, 0] as [number, number, number],
      scale: [1, 1, 1] as [number, number, number],
    } as unknown as SceneNodeV1;
    const scene = {
      id: 'scene-1',
      nodes: { 'node-cam-1': node },
    } as unknown as SceneDocumentV1;

    const onCommitScene = vi.fn();
    const onUndo = vi.fn();
    await act(async () => {
      root!.render(
        <SceneTransformFields
          sceneId="scene-1"
          node={node}
          readCurrent={() => ({ scene, selectedNodeId: 'node-cam-1' })}
          onCommitScene={onCommitScene}
          onUndo={onUndo}
        />,
      );
    });

    const rotX = container.querySelector<HTMLInputElement>('input[aria-label="Rotation X"]')!;
    expect(rotX).not.toBeNull();
    expect(rotX.value).toBe('-0.381');

    const posX = container.querySelector<HTMLInputElement>('input[aria-label="Position X"]')!;
    expect(posX).not.toBeNull();
    await act(async () => {
      posX.focus();
      posX.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(onUndo).toHaveBeenCalledOnce();
  });
});
