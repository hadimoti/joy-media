// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { POINTER_FOCUS_ATTRIBUTE } from './focus-modality.js';
import {
  resolveRunwayDropInsertionIndex,
  resolveTimelineRunwayState,
  shouldTrackControlActivateOnSpace,
} from './timeline-runway-state.js';

const here = dirname(fileURLToPath(import.meta.url));
const cssPath = resolve(here, 'timeline-track-chrome.css');

describe('timeline-runway-state (5C-03)', () => {
  it('stays quiet at rest, shows placement cue only on compatible drag, and accepts empty/all-hidden/all-locked stacks', () => {
    // Empty stack at rest: zero idle placement cue, still valid add-layer target.
    const idleEmpty = resolveTimelineRunwayState({
      family: 'visual',
      tracks: [],
      drag: { active: false },
    });
    expect(idleEmpty.showPlacementCue).toBe(false);
    expect(idleEmpty.canCreateNewLayer).toBe(true);
    expect(idleEmpty.targetMode).toBe('new-track');

    // Incompatible drag (audio dragged over visual runway): zero placement cue.
    const wrongFamily = resolveTimelineRunwayState({
      family: 'visual',
      tracks: [],
      drag: { active: true, assetFamily: 'audio' },
    });
    expect(wrongFamily.showPlacementCue).toBe(false);
    expect(wrongFamily.compatible).toBe(false);

    // All-hidden and all-locked tracks: compatible drag shows cue and allocates a fresh layer safely.
    const blockedStack = resolveTimelineRunwayState({
      family: 'visual',
      tracks: [
        { id: 'V1', family: 'visual', visible: false, locked: false },
        { id: 'V2', family: 'visual', visible: true, locked: true },
      ],
      drag: { active: true, assetFamily: 'visual' },
      preferredTrackId: 'V2',
    });
    expect(blockedStack.showPlacementCue).toBe(true);
    expect(blockedStack.compatible).toBe(true);
    expect(blockedStack.canCreateNewLayer).toBe(true);
    expect(blockedStack.targetMode).toBe('new-track');
    expect(blockedStack.insertionIndex).toBe(0);

    // Coordinate calculation matches visual top insertion (0) and audio bottom append (count).
    expect(
      resolveRunwayDropInsertionIndex({
        family: 'visual',
        familyTrackCount: 3,
        runwayTopPx: 40,
        runwayHeightPx: 28,
        pointerYPx: 52,
      }),
    ).toBe(0);
    expect(
      resolveRunwayDropInsertionIndex({
        family: 'audio',
        familyTrackCount: 2,
        runwayTopPx: 240,
        runwayHeightPx: 28,
        pointerYPx: 254,
      }),
    ).toBe(2);
  });

  it('prevents pointer-then-Space from repeating track actions while preserving intentional keyboard focus', () => {
    const muteBtn = document.createElement('button');
    const spaceKey = {
      key: ' ',
      code: 'Space',
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      isComposing: false,
    };

    // Intentional keyboard focus (no pointer-focus attribute) -> Space activates normally.
    expect(shouldTrackControlActivateOnSpace(muteBtn, spaceKey)).toBe(true);

    // Pointer-retained focus -> Space must NOT repeat the track action.
    muteBtn.setAttribute(POINTER_FOCUS_ATTRIBUTE, '');
    expect(shouldTrackControlActivateOnSpace(muteBtn, spaceKey)).toBe(false);
  });

  it('keeps idle runway quiet with zero dashed decoration and guards :focus-visible selectors', () => {
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toContain('.timeline-runway[data-runway-drag-active=\'true\']');
    expect(css).toContain('border-style: none');
    expect(css).toContain(':focus-visible:not([data-joy-pointer-focus])');
  });
});
