import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { canonicalBindingKey, createEmptyEditorProject } from '@joy-media/project-schema';
import { TransitionsPanel } from './TransitionsPanel.js';

function inspector(playheadUs: number, rightStartUs = 4_000_000) {
  const pair = createEmptyEditorProject({
    projectId: 'clock-fixture',
    title: 'Clock',
    now: '2026-11-28T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
    durationUs: 8_000_000,
  });
  const clips = [
    {
      id: 'left',
      kind: 'video' as const,
      assetId: 'left-asset',
      startUs: 0,
      durationUs: rightStartUs,
      sourceInUs: 0,
    },
    {
      id: 'right',
      kind: 'video' as const,
      assetId: 'right-asset',
      startUs: rightStartUs,
      durationUs: 4_000_000,
      sourceInUs: 0,
    },
  ];
  const track = {
    id: 'track-0',
    kind: 'video' as const,
    family: 'visual' as const,
    name: 'Visual',
    order: 1,
    enabled: true,
    locked: false,
    clips,
  };
  const timeline = {
    ...pair.timeline,
    compositions: { root: { ...pair.timeline.compositions.root!, tracks: [track] } },
  };
  const transition = {
    id: 'clock',
    trackId: track.id,
    leftClipId: 'left',
    rightClipId: 'right',
    type: 'gl:CrossZoom',
    durationUs: 500_000,
  };
  const binding = {
    ownerKind: 'transition' as const,
    ownerId: transition.id,
    propertyId: 'strength',
    timeDomain: 'transition-local' as const,
  };
  const project = {
    ...pair.visual,
    transitions: [transition],
    propertyAnimations: {
      [canonicalBindingKey(binding)]: {
        binding,
        value: {
          kind: 'scalar' as const,
          curve: {
            keyframes: [
              { timeUs: 0, value: 0, interpolation: 'linear' as const },
              { timeUs: 500_000, value: 1, interpolation: 'linear' as const },
            ],
          },
        },
      },
    },
  };
  return renderToStaticMarkup(
    <TransitionsPanel
      project={project}
      timelineProject={timeline}
      selectedClipIds={['left', 'right']}
      playheadUs={playheadUs}
      onAddTransition={() => undefined}
      onRemoveTransition={() => undefined}
      onUpdateTransition={() => undefined}
      onDispatch={() => undefined}
      showToast={() => undefined}
    />,
  );
}

describe('Desktop transition inspector clock', () => {
  it('transition parity regression: samples a nonzero junction in transition-local time', () => {
    const markup = inspector(3_750_000);
    expect(markup).toContain('<span class="property-row-value">0.500</span>');
    expect(markup).toContain('property-row-keyframe is-between');
    expect(markup).toContain('aria-label="Add strength keyframe at playhead"');
  });
  it.each([
    [3_000_000, '0.000', 'keyed'],
    [3_500_000, '0.000', 'keyed'],
    [4_000_000, '1.000', 'keyed'],
    [5_000_000, '1.000', 'keyed'],
  ] as const)(
    'clamps composition time %s consistently with the renderer',
    (playhead, value, state) => {
      const markup = inspector(playhead);
      expect(markup).toContain('<span class="property-row-value">' + value + '</span>');
      expect(markup).toContain('property-row-keyframe is-' + state);
    },
  );
  it('keeps the renderer clock for an early cut whose nominal window starts before zero', () => {
    expect(inspector(50_000, 100_000)).toContain('<span class="property-row-value">0.100</span>');
  });
});
