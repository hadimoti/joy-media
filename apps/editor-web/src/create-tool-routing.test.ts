// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  canonicalCreateToolIds,
  DEFAULT_QUALIFIED_CREATE_RECEIVERS,
  normalizeCreateToolSelection,
  resolveCreateToolRoute,
} from './create-tool-routing.js';
import type { DestinationContext } from './destination-routing.js';
import { DEFAULT_CREATE_TOOL_ID } from './feature-architecture.js';

function makeContext(overrides: Partial<DestinationContext> = {}): DestinationContext {
  return {
    active: true,
    projectId: 'proj-create-route',
    generationId: 'gen-1',
    revisionId: 'rev-2',
    compositionId: 'comp-root',
    occurrencePath: [],
    selectedIds: ['clip-1'],
    ...overrides,
  };
}

describe('1A-01: Route Create tools and relocate legacy intents', () => {
  it('defines the canonical five-tool Create map with Media default and never recreates obsolete standalone tabs', () => {
    expect(canonicalCreateToolIds()).toEqual(['media', 'templates', 'text', 'voices', 'generate']);
    expect(DEFAULT_CREATE_TOOL_ID).toBe('media');
    expect(normalizeCreateToolSelection(undefined)).toBe('media');
    expect(normalizeCreateToolSelection('captions')).toBe('media');
    expect(normalizeCreateToolSelection('audio')).toBe('media');
    expect(normalizeCreateToolSelection('stickers')).toBe('media');
    expect(normalizeCreateToolSelection('tts')).toBe('voices');

    for (const tool of ['media', 'templates', 'text', 'voices', 'generate'] as const) {
      const outcome = resolveCreateToolRoute(
        { entry: tool, focus: 'first-control' },
        makeContext(),
      );
      expect(outcome.status, tool).toBe('ready');
      expect(outcome.canonicalCreateTool).toBe(tool);
      expect(outcome.recreatedObsoleteStandaloneTab).toBe(false);
      expect(outcome.mutatedDocument).toBe(false);
      expect(outcome.history).toBe('preserve');
    }
  });

  it('routes caption, audio, runtime, and text intents to their receiving homes with target, draft, and focus preserved', () => {
    const input = document.createElement('textarea');
    document.body.appendChild(input);

    // Caption generation -> Create -> Voices (qualified by default).
    const voicesOutcome = resolveCreateToolRoute(
      {
        entry: 'captions',
        intent: 'caption-generate',
        draft: { kind: 'voice', value: 'Narrator intro line' },
        focus: 'first-control',
      },
      makeContext(),
    );
    expect(voicesOutcome.status).toBe('ready');
    expect(voicesOutcome.canonicalCreateTool).toBe('voices');
    expect(voicesOutcome.preservedDraft).toEqual({ kind: 'voice', value: 'Narrator intro line' });
    expect(voicesOutcome.mutatedDocument).toBe(false);

    // Runtime setup -> Settings -> Local Runtimes (qualified by default via 7C-02).
    const runtimeOutcome = resolveCreateToolRoute(
      { entry: 'audio', intent: 'runtime-setup', focus: 'first-control' },
      makeContext(),
    );
    expect(runtimeOutcome.status).toBe('ready');
    expect(runtimeOutcome.resolution?.status).toBe('ready');
    if (runtimeOutcome.resolution?.status === 'ready') {
      expect(runtimeOutcome.resolution.destination.sectionId).toBe('settings.local-runtimes');
    }

    // Qualified caption style & clip audio receivers preserve clip target, draft, and active-input focus.
    const fullReceivers = {
      ...DEFAULT_QUALIFIED_CREATE_RECEIVERS,
      'timeline.cc': { dockPanelId: 'timeline' as const, sectionId: 'timeline.cc' },
      'inspector.caption-style': {
        dockPanelId: 'inspector' as const,
        sectionId: 'inspector.caption-style',
      },
      'inspector.audio.clip': {
        dockPanelId: 'inspector' as const,
        sectionId: 'inspector.audio.clip',
      },
      'enhance.audio': {
        dockPanelId: 'effects' as const,
        hub: 'enhance' as const,
        sectionId: 'enhance.audio',
      },
      'timeline.mixer': { dockPanelId: 'timeline' as const, sectionId: 'timeline.mixer' },
    };

    const captionStyle = resolveCreateToolRoute(
      {
        entry: 'captions',
        intent: 'caption-style',
        target: { kind: 'clip', id: 'clip-1' },
        draft: { kind: 'caption', value: 'Bold yellow' },
        focus: 'first-control',
      },
      makeContext(),
      { qualifiedReceivers: fullReceivers, activeElement: input, hasActiveDraft: true },
    );
    expect(captionStyle.status).toBe('ready');
    expect(captionStyle.preservedTarget).toEqual({ kind: 'clip', id: 'clip-1' });
    expect(captionStyle.preservedDraft).toEqual({ kind: 'caption', value: 'Bold yellow' });
    expect(captionStyle.focusPolicy).toBe('preserve');
    expect(captionStyle.mutatedDocument).toBe(false);

    const clipAudio = resolveCreateToolRoute(
      {
        entry: 'audio',
        target: { kind: 'clip', id: 'clip-1' },
      },
      makeContext(),
      { qualifiedReceivers: fullReceivers },
    );
    expect(clipAudio.status).toBe('ready');
    expect(clipAudio.recreatedObsoleteStandaloneTab).toBe(false);
    input.remove();
  });

  it('keeps pending intents guarded when a destination is unavailable or clip target is deselected', () => {
    const unavailableCaptionEdit = resolveCreateToolRoute(
      { entry: 'captions', intent: 'caption-edit' },
      makeContext(),
    );
    expect(unavailableCaptionEdit.status).toBe('guarded');
    expect(unavailableCaptionEdit.guardReason).toBe('receiver-not-qualified');
    expect(unavailableCaptionEdit.receiverId).toBe('timeline.cc');
    expect(unavailableCaptionEdit.recreatedObsoleteStandaloneTab).toBe(false);
    expect(unavailableCaptionEdit.mutatedDocument).toBe(false);

    const deselectedClipAudio = resolveCreateToolRoute(
      { entry: 'audio', intent: 'clip-audio', target: { kind: 'clip', id: 'clip-other' } },
      makeContext({ selectedIds: ['clip-1'] }),
    );
    expect(deselectedClipAudio.status).toBe('guarded');
    expect(deselectedClipAudio.guardReason).toBe('target-not-selected');
    expect(deselectedClipAudio.mutatedDocument).toBe(false);
  });
});
