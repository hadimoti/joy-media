import { createEmptyEditorProject } from '@joy-media/project-schema';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { AgentPreviewBadge } from './AgentPreviewBadge.js';
import { numberStockProposalSources, StockProposalFrames } from './StockProposalFrames.js';
import { compileJoyCodeCompoundDraft } from './joy-code-compound-compiler.js';
import {
  buildJoyCodeEditBeforeAfterDetails,
  JoyCodeEditPreviewDetails,
} from './joy-code-edit-preview-card.js';
import { createAgentPreviewStore } from './agent-preview-store.js';

vi.mock('./agent-presence.js', () => ({
  useAgentPresenceSnapshot: () => ({ phase: 'awaiting-approval', preview: {} }),
}));

it('keeps Program and proposal labels explicit after stock first frames render', () => {
  const store = createAgentPreviewStore();
  const bundle = store.publish({
    runId: 'run',
    baseRevision: 'revision',
    timeline: {
      canonical: { clips: [] },
      preview: {
        clips: [{ id: 'placed', trackId: 'video', startUs: 500000, durationUs: 1000000 }],
      },
    },
    stock: new Map([['video', new Blob(['sample'], { type: 'video/mp4' })]]),
  });
  store.acknowledgeRender('run', bundle.version, 'timeline');
  store.acknowledgeStockFrame?.(bundle.version, 'video');
  const limited = store.getState().stockSourcesOnly === true;
  const program = renderToStaticMarkup(
    <AgentPreviewBadge surface="Program Monitor" stockSourcesOnly={limited} />,
  );
  const proposal = renderToStaticMarkup(
    <StockProposalFrames store={store} version={bundle.version} />,
  );
  expect(program).toContain('Stock placement not rendered');
  expect(program).not.toContain('AGENT PREVIEW');
  expect(proposal).toContain('Source thumbnails');
  expect(proposal).toContain('Source trims, fit and layer order');
  store.clear();
  expect(store.getState().stockSourcesOnly).toBeUndefined();
});

it('matches numbered thumbnails to compiled placements including repeat use', () => {
  const { timeline, visual } = createEmptyEditorProject({
    projectId: 'stock-source-order',
    title: 'Synthetic stock proposal',
    now: '2026-01-01T00:00:00.000Z',
    width: 160,
    height: 90,
    fps: 30,
  });
  const still = 'internal-portrait';
  const video = 'internal-video';
  const frames = new Map([
    [still, new Blob(['still'], { type: 'image/png' })],
    [video, new Blob(['video'], { type: 'video/mp4' })],
  ]);
  const compiled = compileJoyCodeCompoundDraft({
    planId: 'stock-order',
    baseRevision: 'revision',
    timeline,
    visualProject: visual,
    stockAssets: new Map([
      [still, { record: { id: still, displayName: 'Portrait', kind: 'image' } }],
      [video, { record: { id: video, displayName: 'Video', kind: 'video' } }],
    ]),
    operations: [
      ...[
        { id: 'video', assetId: video, startUs: 0, dependsOn: [] },
        { id: 'photo', assetId: still, startUs: 3000000, dependsOn: [] },
        { id: 'repeat', assetId: still, startUs: 6000000, dependsOn: [] },
      ].map((operation) => ({
        ...operation,
        kind: 'timeline.insertExistingAsset' as const,
        compositionId: 'root',
        targetTrackId: 'track-0',
        durationUs: 3000000,
      })),
      {
        id: 'trim',
        kind: 'timeline.trimClip',
        compositionId: 'root',
        trackId: 'track-0',
        clipId: 'stock-order-asset-0',
        newStartUs: 1000000,
        newEndUs: 2000000,
        dependsOn: [],
      },
    ],
  });
  if (!compiled.ok) throw new Error(compiled.error.code);
  const sources = numberStockProposalSources(frames, compiled.timeline);
  expect([...sources]).toEqual([
    [video, 1],
    [still, 2],
  ]);
  const details = buildJoyCodeEditBeforeAfterDetails({
    beforeTimeline: timeline,
    beforeVisual: visual,
    ...(compiled.timeline === undefined ? {} : { afterTimelineTransaction: compiled.timeline }),
    afterVisual: compiled.document,
    groups: compiled.groups,
    stockSourceNumbers: sources,
  });
  expect(details.map(({ summary, after }) => [summary, after])).toEqual([
    ['Insert stock source 1', 'track-0 · 00:01.000–00:02.000'],
    ['Insert stock source 2', 'track-0 · 00:03.000–00:06.000'],
    ['Insert stock source 2', 'track-0 · 00:06.000–00:09.000'],
    ['Trim stock-order-asset-0', 'track-0 · 00:01.000–00:02.000'],
  ]);

  const store = createAgentPreviewStore();
  const bundle = store.publish({
    runId: 'run',
    baseRevision: 'revision',
    timeline: { canonical: { clips: [] }, preview: { clips: [] } },
    stock: frames,
  });
  const markup = renderToStaticMarkup(
    <>
      <StockProposalFrames store={store} version={bundle.version} sourceNumbers={sources} />
      <JoyCodeEditPreviewDetails details={details} />
    </>,
  );
  expect(
    [...markup.matchAll(/aria-label="(Stock source [^"]+)"/g)].map((match) => match[1]),
  ).toEqual(['Stock source 1, first frame', 'Stock source 2']);
  expect(markup).toContain('>Stock source 1</span>');
  expect(markup).toContain('>Stock source 2</span>');
  expect(markup).not.toContain(still);
  expect(markup).not.toContain(video);
});
