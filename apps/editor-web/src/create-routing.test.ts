// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  CANONICAL_CREATE_TOOLS,
  CANONICAL_CREATE_TOOL_IDS,
  CREATE_QUALIFIED_RECEIVERS,
  DEFAULT_CREATE_TOOL_ID,
  normalizeCreateToolId,
  resolveCreateToolRoute,
} from './create-routing.js';
import type { DestinationContext } from './destination-routing.js';

function makeContext(overrides: Partial<DestinationContext> = {}): DestinationContext {
  return {
    active: true,
    projectId: 'proj-1',
    generationId: 'gen-1',
    revisionId: 'rev-10',
    compositionId: 'comp-root',
    occurrencePath: ['comp-root'],
    selectedIds: [],
    ...overrides,
  };
}

describe('create-routing (1A-01)', () => {
  it('defines the canonical five-tool Create map with Media as default and normalizes saved/deep-link IDs without recreating obsolete tabs', () => {
    expect(DEFAULT_CREATE_TOOL_ID).toBe('media');
    expect(CANONICAL_CREATE_TOOL_IDS).toEqual(['media', 'templates', 'text', 'voices', 'generate']);
    expect(CANONICAL_CREATE_TOOLS.map((tool) => tool.id)).toEqual([
      'media',
      'templates',
      'text',
      'voices',
      'generate',
    ]);

    expect(normalizeCreateToolId(undefined)).toBe('media');
    expect(normalizeCreateToolId('media')).toBe('media');
    expect(normalizeCreateToolId('templates')).toBe('templates');
    expect(normalizeCreateToolId('text')).toBe('text');
    expect(normalizeCreateToolId('voices')).toBe('voices');
    expect(normalizeCreateToolId('generate')).toBe('generate');
    // Saved/legacy standalone tab IDs never recreate obsolete standalone tabs.
    expect(normalizeCreateToolId('captions')).toBe('voices');
    expect(normalizeCreateToolId('cc')).toBe('voices');
    expect(normalizeCreateToolId('audio')).toBe('media');
    expect(normalizeCreateToolId('unknown-legacy-tab')).toBe('media');
  });

  it('routes caption, audio, runtime, and text intents to their receiving homes with target, draft, and focus preserved without mutating revision', () => {
    const idleCtx = makeContext();
    const clipCtx = makeContext({ selectedIds: ['clip-42'] });
    const draftInput = document.createElement('input');
    document.body.append(draftInput);
    try {
      // Canonical Media & Templates & Text & Voices entries
      const media = resolveCreateToolRoute('media', idleCtx, idleCtx);
      expect(media.status).toBe('ready');
      if (media.status === 'ready') {
        expect(media.destination.dockPanelId).toBe('media');
        expect(media.destination.toolId).toBe('media');
        expect(media.destination.history).toBe('preserve');
        expect(media.documentMutated).toBe(false);
      }

      const voices = resolveCreateToolRoute('voices', idleCtx, idleCtx, {
        qualifiedReceivers: CREATE_QUALIFIED_RECEIVERS,
        focus: 'first-control',
      });
      expect(voices.status).toBe('ready');
      if (voices.status === 'ready') {
        expect(voices.destination.dockPanelId).toBe('media');
        expect(voices.destination.hub).toBe('create');
        expect(voices.destination.toolId).toBe('voices');
        expect(voices.effectiveFocus).toBe('first-control');
      }

      // Legacy Caption edit -> Timeline CC; Caption style -> Inspector caption-style; Caption generate -> Voices
      const ccEdit = resolveCreateToolRoute('cc', idleCtx, idleCtx, {
        qualifiedReceivers: CREATE_QUALIFIED_RECEIVERS,
      });
      expect(ccEdit.status).toBe('ready');
      if (ccEdit.status === 'ready') {
        expect(ccEdit.destination.dockPanelId).toBe('timeline');
        expect(ccEdit.destination.sectionId).toBe('cc');
      }

      const ccStyle = resolveCreateToolRoute('captions', clipCtx, clipCtx, {
        target: { kind: 'clip', id: 'clip-42' },
        qualifiedReceivers: CREATE_QUALIFIED_RECEIVERS,
        focus: 'first-control',
        hasActiveDraft: true,
      });
      expect(ccStyle.status).toBe('ready');
      if (ccStyle.status === 'ready') {
        expect(ccStyle.destination.dockPanelId).toBe('inspector');
        expect(ccStyle.destination.sectionId).toBe('caption-style');
        expect(ccStyle.destination.selection.target).toEqual({ kind: 'clip', id: 'clip-42' });
        // Active draft preserves focus rather than stealing it.
        expect(ccStyle.effectiveFocus).toBe('preserve');
      }

      const ccGen = resolveCreateToolRoute('captions', idleCtx, idleCtx, {
        intent: 'caption-generate',
        qualifiedReceivers: CREATE_QUALIFIED_RECEIVERS,
      });
      expect(ccGen.status).toBe('ready');
      if (ccGen.status === 'ready') {
        expect(ccGen.destination.dockPanelId).toBe('media');
        expect(ccGen.destination.toolId).toBe('voices');
      }

      // Legacy Audio intents -> Clip Audio (Inspector), Audio Effects (Enhance), Master Audio (Timeline Mixer), Runtime Setup (Settings)
      const clipAudio = resolveCreateToolRoute('audio', clipCtx, clipCtx, {
        target: { kind: 'clip', id: 'clip-42' },
        qualifiedReceivers: CREATE_QUALIFIED_RECEIVERS,
      });
      expect(clipAudio.status).toBe('ready');
      if (clipAudio.status === 'ready') {
        expect(clipAudio.destination.dockPanelId).toBe('inspector');
        expect(clipAudio.destination.sectionId).toBe('audio');
      }

      const audioFx = resolveCreateToolRoute('audio', idleCtx, idleCtx, {
        intent: 'audio-effects',
        qualifiedReceivers: CREATE_QUALIFIED_RECEIVERS,
      });
      expect(audioFx.status).toBe('ready');
      if (audioFx.status === 'ready') {
        expect(audioFx.destination.dockPanelId).toBe('effects');
        expect(audioFx.destination.toolId).toBe('audio');
      }

      const masterAudio = resolveCreateToolRoute('audio', idleCtx, idleCtx, {
        qualifiedReceivers: CREATE_QUALIFIED_RECEIVERS,
      });
      expect(masterAudio.status).toBe('ready');
      if (masterAudio.status === 'ready') {
        expect(masterAudio.destination.dockPanelId).toBe('timeline');
        expect(masterAudio.destination.sectionId).toBe('mixer');
      }

      const runtime = resolveCreateToolRoute('audio', idleCtx, idleCtx, {
        intent: 'runtime-setup',
        qualifiedReceivers: CREATE_QUALIFIED_RECEIVERS,
      });
      expect(runtime.status).toBe('ready');
      if (runtime.status === 'ready') {
        expect(runtime.destination.dockPanelId).toBe('diagnostics');
        expect(runtime.destination.sectionId).toBe('local-runtimes');
        expect(runtime.destination.drawerId).toBe('settings.local-runtimes');
      }

      // Selected text clip edit routes to Inspector Text while preserving focused input draft.
      const textEdit = resolveCreateToolRoute('text', clipCtx, clipCtx, {
        target: { kind: 'clip', id: 'clip-42' },
        focus: 'first-control',
        activeElement: draftInput,
      });
      expect(textEdit.status).toBe('ready');
      if (textEdit.status === 'ready') {
        expect(textEdit.destination.dockPanelId).toBe('inspector');
        expect(textEdit.destination.sectionId).toBe('text');
        expect(textEdit.destination.selection.target).toEqual({ kind: 'clip', id: 'clip-42' });
        expect(textEdit.effectiveFocus).toBe('preserve');
      }
    } finally {
      draftInput.remove();
    }
  });

  it('guards pending intents when receivers are unavailable, target is unselected, or context revision is stale', () => {
    const idleCtx = makeContext();
    const staleCtx = makeContext({ revisionId: 'rev-11' });

    // Unqualified receiver fails closed with legacy fallback preserved.
    const guardedVoices = resolveCreateToolRoute('voices', idleCtx, idleCtx);
    expect(guardedVoices.status).toBe('guarded');
    if (guardedVoices.status === 'guarded') {
      expect(guardedVoices.reason).toBe('receiver-not-qualified');
      expect(guardedVoices.receiverId).toBe('create.voices');
      expect(guardedVoices.documentMutated).toBe(false);
    }

    const guardedAudio = resolveCreateToolRoute('audio', idleCtx, idleCtx);
    expect(guardedAudio.status).toBe('guarded');
    if (guardedAudio.status === 'guarded') {
      expect(guardedAudio.reason).toBe('receiver-not-qualified');
      expect(guardedAudio.legacyEntry).toBe('audio');
    }

    // Clip target not selected fails closed (never silently mutates selection or promotes to output).
    const unselectedClipAudio = resolveCreateToolRoute('audio', idleCtx, idleCtx, {
      target: { kind: 'clip', id: 'clip-42' },
      qualifiedReceivers: CREATE_QUALIFIED_RECEIVERS,
    });
    expect(unselectedClipAudio.status).toBe('guarded');
    if (unselectedClipAudio.status === 'guarded') {
      expect(unselectedClipAudio.reason).toBe('target-not-selected');
    }

    const unselectedTextEdit = resolveCreateToolRoute('text', idleCtx, idleCtx, {
      target: { kind: 'clip', id: 'clip-42' },
    });
    expect(unselectedTextEdit.status).toBe('guarded');
    if (unselectedTextEdit.status === 'guarded') {
      expect(unselectedTextEdit.reason).toBe('target-not-selected');
    }

    // Stale revision fails closed without navigating or mutating.
    const stale = resolveCreateToolRoute('media', idleCtx, staleCtx);
    expect(stale.status).toBe('guarded');
    if (stale.status === 'guarded') {
      expect(stale.reason).toBe('stale-context');
      expect(stale.documentMutated).toBe(false);
    }
  });
});
