// @vitest-environment jsdom
/**
 * Creative Brief Panel Tests - WP-37 S4-D
 *
 * Tests CreativeBriefPanel fixtures and synthetic storyboard interactions.
 * Uses static typed CreativeBriefV1 fixtures - never imports fake adapters.
 */

import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, it, expect } from 'vitest';
import { EditorSession } from './editor-session.js';
import { StoryboardEditor } from './StoryboardEditor.js';
import {
  applyStoryboardPromotionToSession,
  applyTimelineSyncToSession,
  attachCharacterRefToStoryboardCards,
  duplicateStoryboardAsTemplate,
} from './storyboard-promotion.js';
import {
  createEmptyEditorProject,
  validateJoyProjectV1,
  type StoryboardCharacterRefV1,
} from '@joy-media/project-schema';
import {
  buildDuplicateSpatialCanvasBoard,
  computeSpatialCanvasStaleness,
} from '@joy-media/property-system';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { CREATIVE_BRIEF_CONSENT_DISCLOSURE_V1 } from './CreativeBriefPanel.js';

describe('CreativeBriefPanel', () => {
  it('keeps a synthetic storyboard ordered in project data without creating timeline clips', () => {
    const { visual, timeline } = createEmptyEditorProject({
      projectId: 'storyboard-fixture',
      title: 'Storyboard',
      now: '2026-12-03T00:00:00Z',
      width: 640,
      height: 360,
      fps: 30,
    });
    const saved = JSON.parse(
      JSON.stringify({
        ...visual,
        storyboard: {
          version: 1,
          cards: [
            { id: 'first', durationUs: 1_000_000, caption: 'Opening' },
            { id: 'second', durationUs: 2_000_000, caption: 'پایان' },
          ],
        },
      }),
    );
    expect(validateJoyProjectV1(saved)).toEqual([]);
    expect(saved.storyboard.cards.map((card: { id: string }) => card.id)).toEqual([
      'first',
      'second',
    ]);
    expect(timeline.compositions.root!.tracks.every((track) => track.clips.length === 0)).toBe(
      true,
    );
  });

  it('uses the versioned BYOK remote-processing disclosure', () => {
    expect(CREATIVE_BRIEF_CONSENT_DISCLOSURE_V1).toContain('project summary');
    expect(CREATIVE_BRIEF_CONSENT_DISCLOSURE_V1).toContain('never media files, URLs, or secrets');
    expect(CREATIVE_BRIEF_CONSENT_DISCLOSURE_V1).toContain('provider you choose');
    expect(CREATIVE_BRIEF_CONSENT_DISCLOSURE_V1).toContain('key stays in this browser');
    expect(CREATIVE_BRIEF_CONSENT_DISCLOSURE_V1).toContain('may cost money');
  });
});

it('edits and reorders existing storyboard cards through session history', () => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  const { visual, timeline } = createEmptyEditorProject({
    projectId: 'synthetic-board',
    title: 'Fixture',
    now: '2026-12-03T00:00:00Z',
    width: 640,
    height: 360,
    fps: 30,
  });
  const original = {
    ...visual,
    futureProject: 'keep',
    storyboard: {
      version: 1 as const,
      futureBoard: true,
      cards: [
        { id: 'a', caption: 'Opening', durationUs: 1_000_000, futureCard: 'keep' },
        { id: 'b', caption: 'پایان', durationUs: 2_000_000 },
      ],
    },
  };
  const data = new Map<string, string>();
  const session = new EditorSession(
    {
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => {
        data.set(key, value);
      },
    },
    timeline,
    original,
  );
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  function Harness() {
    const [, update] = useState(0);
    return (
      <>
        <StoryboardEditor
          board={session.visualProject.storyboard}
          onDispatch={(transaction) => {
            session.dispatchVisualObjects(transaction);
            update((n) => n + 1);
          }}
        />
        <button
          onClick={() => {
            session.undo();
            update((n) => n + 1);
          }}
        >
          Undo
        </button>
        <button
          onClick={() => {
            session.redo();
            update((n) => n + 1);
          }}
        >
          Redo
        </button>
      </>
    );
  }
  const button = (label: string) => {
    const found = [...host.querySelectorAll('button')].find(
      (element) => element.getAttribute('aria-label') === label || element.textContent === label,
    );
    if (!found) throw new Error(`Missing button ${label}`);
    return found;
  };
  const change = (label: string, value: string) => {
    const input = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      `[aria-label="${label}"]`,
    );
    if (!input) throw new Error(`Missing input ${label}`);
    const prototype =
      input instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  try {
    act(() => root.render(<Harness />));
    expect(button('Move card 1 earlier').disabled).toBe(true);
    expect(button('Move card 2 later').disabled).toBe(true);
    act(() => change('Duration in microseconds for card 1', '0'));
    expect(
      host
        .querySelector<HTMLInputElement>('[aria-label="Duration in microseconds for card 1"]')
        ?.checkValidity(),
    ).toBe(false);
    act(() => button('Save card 1').click());
    expect(session.visualProject.storyboard).toEqual(original.storyboard);
    act(() => {
      change('Caption for card 1', 'شروع');
      change('Duration in microseconds for card 1', '3000000');
    });
    act(() => button('Save card 1').click());
    act(() => button('Move card 1 later').click());
    expect(session.visualProject.storyboard?.cards.map((card) => card.id)).toEqual(['b', 'a']);
    expect(session.visualProject.storyboard?.cards[1]).toEqual({
      ...original.storyboard.cards[0],
      caption: 'شروع',
      durationUs: 3_000_000,
    });
    expect(session.visualProject).toHaveProperty('futureProject', 'keep');
    expect(session.visualProject.storyboard).toHaveProperty('futureBoard', true);
    expect(session.timelineProject).toEqual(timeline);
    act(() => button('Undo').click());
    act(() => button('Undo').click());
    expect(session.visualProject.storyboard).toEqual(original.storyboard);
    act(() => button('Redo').click());
    act(() => button('Redo').click());
    expect(session.visualProject.storyboard?.cards.map((card) => card.id)).toEqual(['b', 'a']);
    expect(session.visualProject.storyboard?.cards[1]?.caption).toBe('شروع');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

describe('storyboard promotion, character continuity & reusable templates (CANVAS-01-T2 / OF-088)', () => {
  const createMemoryStorage = () => {
    const data = new Map<string, string>();
    return {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        data.set(key, value);
      },
      removeItem: (key: string) => {
        data.delete(key);
      },
    };
  };

  it('promotes selected storyboard sequence bidirectionally with timeline while preserving untouched cards and unrelated tracks/clips', () => {
    const storage = createMemoryStorage();
    const baseTimeline = buildReferenceSpikeProject();
    const rootComp = baseTimeline.compositions[baseTimeline.rootCompositionId]!;
    const timelineWithExtraTrack = {
      ...baseTimeline,
      compositions: {
        ...baseTimeline.compositions,
        [rootComp.id]: {
          ...rootComp,
          tracks: [
            ...rootComp.tracks,
            {
              id: 'track-unrelated',
              kind: 'video' as const,
              family: 'audio' as const,
              name: 'Music Bed',
              order: 2,
              enabled: true,
              clips: [
                {
                  id: 'music-clip',
                  kind: 'video' as const,
                  assetId: 'clip-intro',
                  startUs: 0,
                  durationUs: 12_000_000,
                  sourceInUs: 0,
                },
              ],
            },
          ],
        },
      },
    };
    const { visual } = createEmptyEditorProject({
      projectId: 'promo-project',
      title: 'Promotion Project',
      now: '2026-12-03T00:00:00Z',
      width: 1280,
      height: 720,
      fps: 30,
    });
    const seededVisual = {
      ...visual,
      futureProjectField: 'keep-me',
      assets: {
        'still-1': { id: 'still-1', kind: 'image' as const, displayName: 'Opening Frame' },
        'vid-1': { id: 'vid-1', kind: 'video' as const, displayName: 'Hero Shot' },
      },
      storyboard: {
        version: 1 as const,
        id: 'board-main',
        name: 'Main Sequence',
        futureBoardField: 'keep-board',
        cards: [
          {
            id: 'card-1',
            durationUs: 1_500_000,
            durationRational: { num: 3, den: 2 },
            caption: 'Opening beat',
            assetId: 'still-1',
            futureCardField: 'keep-1',
          },
          {
            id: 'card-note',
            durationUs: 2_000_000,
            caption: 'یادداشت صحنه میانی — بدون مدیا',
          },
          {
            id: 'card-2',
            durationUs: 2_500_000,
            durationRational: { num: 5, den: 2 },
            caption: 'نمای پایانی',
            assetId: 'vid-1',
          },
        ],
      },
    };

    const session = new EditorSession(storage, timelineWithExtraTrack, seededVisual);
    const track0Before = session.timelineProject.compositions.root!.tracks.find(
      (t) => t.id === 'track-0',
    )!;
    const trackEndBefore = track0Before.clips.reduce(
      (maxEnd, clip) => Math.max(maxEnd, clip.startUs + clip.durationUs),
      0,
    );
    const promotion = applyStoryboardPromotionToSession(session, {
      cardIds: ['card-1', 'card-2'],
      trackId: 'track-0',
    });

    expect(promotion.skippedCardIds).toEqual(['card-note']);
    expect(promotion.promoted.map((p) => p.cardId)).toEqual(['card-1', 'card-2']);

    const track0 = session.timelineProject.compositions.root!.tracks.find(
      (t) => t.id === 'track-0',
    )!;
    // All existing unrelated clips on track-0 stay untouched; promoted cuts follow cleanly.
    for (const origClip of track0Before.clips) {
      expect(track0.clips.find((c) => c.id === origClip.id)).toEqual(origClip);
    }
    expect(track0.clips.find((c) => c.id === 'sb-clip-card-1')).toMatchObject({
      startUs: trackEndBefore,
      durationUs: 1_500_000,
      assetId: 'still-1',
    });
    expect(track0.clips.find((c) => c.id === 'sb-clip-card-2')).toMatchObject({
      startUs: trackEndBefore + 1_500_000,
      durationUs: 2_500_000,
      assetId: 'vid-1',
    });
    // All unrelated tracks stay untouched.
    expect(
      session.timelineProject.compositions.root!.tracks.find((t) => t.id === 'track-1'),
    ).toEqual(timelineWithExtraTrack.compositions.root!.tracks.find((t) => t.id === 'track-1'));
    expect(
      session.timelineProject.compositions.root!.tracks.find((t) => t.id === 'track-unrelated'),
    ).toEqual(
      timelineWithExtraTrack.compositions.root!.tracks.find((t) => t.id === 'track-unrelated'),
    );
    // Untouched planning card stays untouched.
    expect(session.visualProject.storyboard?.cards[1]).toEqual(seededVisual.storyboard.cards[1]);
    expect(session.visualProject.storyboard?.cards[0]).toMatchObject({
      linkedClipId: 'sb-clip-card-1',
      futureCardField: 'keep-1',
    });

    // One unified Undo reverts both timeline clips and storyboard card links.
    session.undo();
    expect(
      session.timelineProject.compositions
        .root!.tracks.find((t) => t.id === 'track-0')!
        .clips.map((c) => c.id),
    ).toEqual(track0Before.clips.map((c) => c.id));
    expect(session.visualProject.storyboard?.cards[0]?.linkedClipId).toBeUndefined();

    // Redo restores both.
    session.redo();
    expect(session.visualProject.storyboard?.cards[0]?.linkedClipId).toBe('sb-clip-card-1');

    // Timeline -> Storyboard reverse sync: trim clip-1 & place clip-2 before clip-1.
    session.dispatchTimeline({
      label: 'Edit promoted clips on timeline',
      commands: [
        {
          type: 'timeline.trimClipEnd',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clipId: 'sb-clip-card-1',
            newEndUs: trackEndBefore + 1_000_000,
          },
        },
        {
          type: 'timeline.moveClip',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clipId: 'sb-clip-card-2',
            newStartUs: trackEndBefore + 5_000_000,
          },
        },
        {
          type: 'timeline.moveClip',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clipId: 'sb-clip-card-1',
            newStartUs: trackEndBefore + 7_500_000,
          },
        },
      ],
    });

    const synced = applyTimelineSyncToSession(session, { trackId: 'track-0' });
    expect(synced.updatedCardIds).toContain('card-1');
    expect(session.visualProject.storyboard?.cards.map((c) => c.id)).toEqual([
      'card-2',
      'card-note',
      'card-1',
    ]);
    expect(session.visualProject.storyboard?.cards[2]?.durationUs).toBe(1_000_000);
    expect(session.visualProject.storyboard?.cards[2]?.durationRational).toEqual({
      num: 1,
      den: 1,
    });
    // Untouched planning card stays in place and untouched!
    expect(session.visualProject.storyboard?.cards[1]).toEqual(seededVisual.storyboard.cards[1]);
  });

  it('attaches one canonical character reference to three shots, duplicates board as reusable template with fresh IDs, and keeps attribution & original board independent across save/reopen and timeline promotion (OF-088)', () => {
    const storage = createMemoryStorage();
    const { visual, timeline } = createEmptyEditorProject({
      projectId: 'char-continuity',
      title: 'Character Continuity',
      now: '2026-12-03T00:00:00Z',
      width: 1920,
      height: 1080,
      fps: 24,
    });
    const characterRef: StoryboardCharacterRefV1 = {
      characterId: 'char-mina',
      assetId: 'asset-mina-sheet',
      label: 'مینا (طرح مرجع)',
      attribution: {
        sourceAssetId: 'asset-mina-sheet',
        sourceTitle: 'Mina Turnaround Model Sheet',
        author: 'Lead Character Artist',
        license: 'Studio-Owned',
        provenance: 'char-library:mina:v3',
      },
    };
    const baseBoard = attachCharacterRefToStoryboardCards(
      {
        version: 1,
        id: 'episode-1-board',
        name: 'Episode 1 Master Board',
        cards: [
          {
            id: 'shot-1',
            durationUs: 1_000_000,
            durationRational: { num: 1, den: 1 },
            caption: 'Shot 1 Wide',
            assetId: 'asset-shot-1',
          },
          {
            id: 'shot-2',
            durationUs: 1_500_000,
            durationRational: { num: 3, den: 2 },
            caption: 'Shot 2 Medium',
            assetId: 'asset-shot-2',
          },
          {
            id: 'shot-3',
            durationUs: 2_000_000,
            durationRational: { num: 2, den: 1 },
            caption: 'نمای سوم کلوزآپ',
            assetId: 'asset-shot-3',
          },
        ],
      },
      ['shot-1', 'shot-2', 'shot-3'],
      characterRef,
    );

    const seededVisual = {
      ...visual,
      assets: {
        'asset-mina-sheet': {
          id: 'asset-mina-sheet',
          kind: 'image' as const,
          displayName: 'Mina Turnaround Sheet',
        },
        'asset-shot-1': { id: 'asset-shot-1', kind: 'image' as const, displayName: 'Shot 1 Still' },
        'asset-shot-2': { id: 'asset-shot-2', kind: 'image' as const, displayName: 'Shot 2 Still' },
        'asset-shot-3': { id: 'asset-shot-3', kind: 'video' as const, displayName: 'Shot 3 Clip' },
      },
      storyboard: baseBoard,
      spatialCanvas: {
        version: 1 as const,
        activeBoardId: 'episode-1-board',
        boards: [
          {
            id: 'episode-1-board',
            name: 'Episode 1 Master Board',
            viewport: { panX: 25, panY: 50, zoom: 1.2 },
            nodes: [
              {
                id: 'node-char-mina',
                kind: 'character' as const,
                title: 'Mina Reference',
                x: 0,
                y: 0,
                version: 1,
                assetId: 'asset-mina-sheet',
                characterId: 'char-mina',
                ...(characterRef.attribution === undefined
                  ? {}
                  : { characterAttribution: characterRef.attribution }),
              },
              {
                id: 'node-shot-1',
                kind: 'shot' as const,
                title: 'Shot 1',
                x: 220,
                y: 0,
                version: 1,
                assetId: 'asset-shot-1',
                storyboardCardId: 'shot-1',
                characterRefs: [characterRef],
              },
              {
                id: 'node-shot-2',
                kind: 'shot' as const,
                title: 'Shot 2',
                x: 220,
                y: 120,
                version: 1,
                assetId: 'asset-shot-2',
                storyboardCardId: 'shot-2',
                characterRefs: [characterRef],
              },
              {
                id: 'node-shot-3',
                kind: 'shot' as const,
                title: 'Shot 3',
                x: 220,
                y: 240,
                version: 1,
                assetId: 'asset-shot-3',
                storyboardCardId: 'shot-3',
                characterRefs: [characterRef],
              },
            ],
            edges: [
              {
                id: 'ce-1',
                fromNodeId: 'node-char-mina',
                toNodeId: 'node-shot-1',
                relation: 'character-to-shot' as const,
                syncedUpstreamVersion: 1,
              },
              {
                id: 'ce-2',
                fromNodeId: 'node-char-mina',
                toNodeId: 'node-shot-2',
                relation: 'character-to-shot' as const,
                syncedUpstreamVersion: 1,
              },
              {
                id: 'ce-3',
                fromNodeId: 'node-char-mina',
                toNodeId: 'node-shot-3',
                relation: 'character-to-shot' as const,
                syncedUpstreamVersion: 1,
              },
            ],
            storyboard: baseBoard,
          },
        ],
      },
    };

    const open = () => new EditorSession(storage, timeline, seededVisual);
    const session = open();

    // Promote the original board to timeline first so original cuts exist.
    const origPromotion = applyStoryboardPromotionToSession(session, { trackId: 'track-0' });
    expect(origPromotion.promoted).toHaveLength(3);
    for (const cut of origPromotion.promoted) {
      expect(cut.characterRefs[0]).toEqual(characterRef);
    }

    // Duplicate board as reusable template minting fresh IDs while keeping canonical attribution.
    const originalCanvasBoard = session.visualProject.spatialCanvas!.boards[0]!;
    const duplicatedCanvasBoard = buildDuplicateSpatialCanvasBoard({
      sourceBoard: originalCanvasBoard,
      newBoardId: 'episode-2-template',
      newName: 'Episode 2 From Template',
    });
    const duplicatedStoryboard = duplicateStoryboardAsTemplate(session.visualProject.storyboard!, {
      newBoardId: 'episode-2-storyboard',
      newName: 'Episode 2 From Template',
    }).board;

    // Fresh IDs minted; no linkedClipId carried over from original timeline cuts.
    const origNodeIds = new Set(originalCanvasBoard.nodes.map((n) => n.id));
    const dupNodeIds = new Set(duplicatedCanvasBoard.nodes.map((n) => n.id));
    expect([...dupNodeIds].some((id) => origNodeIds.has(id))).toBe(false);
    expect(duplicatedStoryboard.cards.map((c) => c.id)).not.toEqual(
      session.visualProject.storyboard!.cards.map((c) => c.id),
    );
    expect(duplicatedStoryboard.cards.every((c) => c.linkedClipId === undefined)).toBe(true);
    expect(duplicatedStoryboard.templateSourceBoardId).toBe('episode-1-board');

    // Canonical character/asset attribution preserved across all 3 duplicated shots.
    const dupShots = duplicatedCanvasBoard.nodes.filter((n) => n.kind === 'shot');
    expect(dupShots).toHaveLength(3);
    for (const shot of dupShots) {
      expect(shot.characterRefs?.[0]).toEqual(characterRef);
    }

    // Persist template duplication & edit duplicated board without disturbing original board/timeline cuts.
    session.dispatchVisualObjects({
      label: 'Duplicate board as reusable template',
      commands: [
        {
          type: 'spatialCanvas.board.duplicate',
          payload: {
            sourceBoardId: 'episode-1-board',
            newBoard: duplicatedCanvasBoard,
            setActive: true,
          },
        },
        {
          type: 'spatialCanvas.node.upsert',
          payload: {
            boardId: 'episode-2-template',
            node: {
              ...duplicatedCanvasBoard.nodes[1]!,
              title: 'Episode 2 Shot 1 Edited',
            },
          },
        },
      ],
    });

    const reopened = open();
    const origAfter = reopened.visualProject.spatialCanvas!.boards.find(
      (b) => b.id === 'episode-1-board',
    )!;
    const dupAfter = reopened.visualProject.spatialCanvas!.boards.find(
      (b) => b.id === 'episode-2-template',
    )!;
    expect(origAfter.nodes.find((n) => n.id === 'node-shot-1')?.title).toBe('Shot 1');
    expect(dupAfter.nodes.find((n) => n.templateOriginNodeId === 'node-shot-1')?.title).toBe(
      'Episode 2 Shot 1 Edited',
    );
    expect(computeSpatialCanvasStaleness(origAfter).hasStale).toBe(false);

    // Promote the duplicated storyboard as well & verify attribution survives save/reopen and timeline promotion!
    reopened.dispatchVisualObjects({
      label: 'Load duplicated storyboard as active for promotion',
      commands: [
        {
          type: 'storyboard.board.replace',
          payload: {
            expectedBoard: reopened.visualProject.storyboard ?? null,
            board: duplicatedStoryboard,
          },
        },
      ],
    });
    const dupPromotion = applyStoryboardPromotionToSession(reopened, { trackId: 'track-0' });
    expect(dupPromotion.promoted).toHaveLength(3);
    for (const cut of dupPromotion.promoted) {
      expect(cut.characterRefs[0]).toEqual(characterRef);
      // Original clips were NOT overwritten by duplicated board promotion.
      expect(cut.clipId).not.toBe('sb-clip-shot-1');
    }

    const finalReopened = open();
    const track0 = finalReopened.timelineProject.compositions.root!.tracks.find(
      (t) => t.id === 'track-0',
    )!;
    expect(track0.clips.map((c) => c.id)).toHaveLength(6);
    expect(finalReopened.visualProject.storyboard?.cards[0]?.characterRefs?.[0]).toEqual(
      characterRef,
    );

    // Verify StoryboardEditor renders EN/FA captions with dir="auto", rational hint, linked cut, and character continuity badges.
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      act(() =>
        root.render(
          <StoryboardEditor
            board={finalReopened.visualProject.storyboard}
            assets={finalReopened.visualProject.assets}
            onDispatch={(tx) => finalReopened.dispatchVisualObjects(tx)}
            onPromoteToTimeline={() => {}}
            onSyncFromTimeline={() => {}}
            onDuplicateTemplate={() => {}}
          />,
        ),
      );
      expect(host.querySelector('[aria-label="Caption for card 3"]')?.getAttribute('dir')).toBe(
        'auto',
      );
      expect(host.textContent).toContain('Rational: 1/1s');
      expect(host.textContent).toContain('مینا (طرح مرجع)');
      expect(host.textContent).toContain('Lead Character Artist');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
