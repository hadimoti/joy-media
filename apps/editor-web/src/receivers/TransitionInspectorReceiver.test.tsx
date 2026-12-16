// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptySpikeProject, makeVideoClip } from '@joy-media/test-fixtures';
import {
  TransitionInspectorReceiver,
  validateTransitionDurationChange,
  type TransitionReceiverTarget,
} from './TransitionInspectorReceiver.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(() => {
  if (root !== undefined) {
    act(() => root?.unmount());
    root = undefined;
  }
  host?.remove();
  host = undefined;
});

function makeTimelineFixture() {
  const base = emptySpikeProject({ trackCount: 1, durationUs: 20_000_000 });
  const comp = base.compositions.root!;
  // Left clip uses [0..3s] of a 4s media -> 1s outgoing handle available.
  // Right clip uses [1s..4s] of a 5s media -> 1s incoming handle available.
  const leftClip = {
    ...makeVideoClip('clip-left', 0, 3_000_000),
    assetId: 'asset-left',
    sourceInUs: 0,
  };
  const rightClip = {
    ...makeVideoClip('clip-right', 3_000_000, 3_000_000),
    assetId: 'asset-right',
    sourceInUs: 1_000_000,
  };
  const timeline = {
    ...base,
    compositions: {
      root: {
        ...comp,
        tracks: [{ ...comp.tracks[0]!, id: 'track-v1', clips: [leftClip, rightClip] }],
      },
    },
  };
  const assets = {
    'asset-left': {
      id: 'asset-left',
      displayName: 'Left Clip.mp4',
      kind: 'video' as const,
      descriptor: { mimeType: 'video/mp4', durationUs: 4_000_000 },
    },
    'asset-right': {
      id: 'asset-right',
      displayName: 'Right Clip.mp4',
      kind: 'video' as const,
      descriptor: { mimeType: 'video/mp4', durationUs: 5_000_000 },
    },
  };
  const target: TransitionReceiverTarget = {
    transitionId: 'tr-1',
    shaderId: 'gl:directionalwarp',
    label: 'Directional Warp',
    compositionId: 'root',
    trackId: 'track-v1',
    leftClipId: 'clip-left',
    rightClipId: 'clip-right',
    durationUs: 500_000,
    alignment: 'centered',
    swapped: false,
    uniforms: { smoothness: 0.4 },
    uniformDescriptors: [
      {
        name: 'smoothness',
        label: 'Smoothness',
        min: 0,
        max: 1,
        step: 0.05,
        defaultValue: 0.5,
      },
    ],
  };
  return { timeline, assets, target };
}

describe('4D-07: Transition duration, alignment, swap and parameter receiver', () => {
  it('validates duration against authoritative evaluateTransitionHandleBounds, refuses excess handles, and supports swap + shader uniforms', () => {
    const { timeline, assets, target } = makeTimelineFixture();
    const authority = { timeline, assets };

    // Legal 0.8s duration passes shared timeline handle bounds; 5.0s refuses.
    expect(validateTransitionDurationChange(target, 800_000, authority).ok).toBe(true);
    const excess = validateTransitionDurationChange(target, 5_000_000, authority);
    expect(excess.ok).toBe(false);

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onCommitTransition = vi.fn();

    act(() => {
      root?.render(
        <TransitionInspectorReceiver
          target={target}
          handleAuthority={authority}
          onCommitTransition={onCommitTransition}
        />,
      );
    });

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    const durationInput = host.querySelector<HTMLInputElement>('#transition-duration-seconds')!;

    // Excessive duration (5.0s) is refused with an actionable alert and NEVER dispatches an invalid edit.
    act(() => {
      setter.call(durationInput, '5.0');
      durationInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[data-handle-refused="true"]')).not.toBeNull();
    expect(onCommitTransition).not.toHaveBeenCalled();

    // Valid duration (0.75s) clears the error and commits exact microseconds.
    act(() => {
      setter.call(durationInput, '0.75');
      durationInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[data-handle-refused="true"]')).toBeNull();
    expect(onCommitTransition).toHaveBeenCalledWith('tr-1', { durationUs: 750_000 });

    // Swap button toggles transition direction.
    const swapBtn = host.querySelector<HTMLButtonElement>('.joy-receiver-btn')!;
    act(() => {
      swapBtn.click();
    });
    expect(onCommitTransition).toHaveBeenCalledWith('tr-1', { swapped: true });

    // Shader uniform edit clamps cleanly and commits exact uniform map.
    const uniformInput = host.querySelector<HTMLInputElement>('#transition-uniform-smoothness')!;
    act(() => {
      setter.call(uniformInput, '0.85');
      uniformInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onCommitTransition).toHaveBeenLastCalledWith('tr-1', {
      uniforms: { smoothness: 0.85 },
    });
  });
});
