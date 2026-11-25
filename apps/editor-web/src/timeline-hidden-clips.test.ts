import type { Composition, JoyProjectV1 } from '@joy-media/project-schema';
import { describe, expect, it } from 'vitest';
import { hiddenClipIds } from './timeline-hidden-clips.js';

describe('hiddenClipIds (the eye button on a track)', () => {
  it('hides non-solo visual rows while keeping audio-family rows available', () => {
    const composition = {
      id: 'root',
      tracks: [
        {
          id: 'V1',
          kind: 'video',
          family: 'visual',
          enabled: true,
          solo: true,
          clips: [{ id: 'kept-picture' }],
        },
        {
          id: 'V2',
          kind: 'video',
          family: 'visual',
          enabled: true,
          clips: [{ id: 'other-picture' }],
        },
        { id: 'A1', kind: 'video', family: 'audio', enabled: true, clips: [{ id: 'voice' }] },
      ],
    } as unknown as Composition;
    expect([
      ...hiddenClipIds({ rootCompositionId: 'root', compositions: { root: composition } }),
    ]).toEqual(['other-picture']);
  });

  it('propagates a hidden compound ancestor to descendant visual clips', () => {
    const project = {
      rootCompositionId: 'root',
      compositions: {
        root: {
          id: 'root',
          tracks: [
            { id: 'V1', enabled: true, family: 'visual', solo: true, clips: [{ id: 'solo' }] },
            {
              id: 'V2',
              enabled: true,
              family: 'visual',
              clips: [{ id: 'compound', kind: 'composition', compositionId: 'child' }],
            },
          ],
        },
        child: {
          id: 'child',
          tracks: [{ id: 'CV1', enabled: true, family: 'visual', clips: [{ id: 'nested-title' }] }],
        },
      },
    } as unknown as { rootCompositionId: string; compositions: Record<string, Composition> };
    expect([...hiddenClipIds(project)]).toEqual(['compound', 'nested-title']);
  });

  it('collects the clips of the hidden tracks only', () => {
    const composition = {
      id: 'root',
      tracks: [
        { id: 'V1', enabled: true, clips: [{ id: 'a' }] },
        { id: 'V2', enabled: false, clips: [{ id: 'text-1' }, { id: 'text-2' }] },
        { id: 'V3', clips: [{ id: 'b' }] },
      ],
    } as unknown as Composition;
    expect(
      [...hiddenClipIds({ rootCompositionId: 'root', compositions: { root: composition } })].sort(),
    ).toEqual(['text-1', 'text-2']);
  });

  it('hides unsoloed Creative-only and shared-row bindings while keeping visible bindings', () => {
    const project = {
      rootCompositionId: 'root',
      compositions: {
        root: {
          id: 'root',
          tracks: [
            { id: 'solo', family: 'visual', enabled: true, solo: true, clips: [{ id: 'picture' }] },
            { id: 'shared', family: 'visual', enabled: true, clips: [] },
          ],
        },
      },
    } as unknown as { rootCompositionId: string; compositions: Record<string, Composition> };
    const authority = {
      compositions: {
        root: {
          tracks: [
            { id: 'solo', kind: 'object', enabled: true, clips: [{ id: 'solo-title' }] },
            { id: 'shared', kind: 'object', enabled: true, clips: [{ id: 'shared-title' }] },
            {
              id: 'creative-only',
              kind: 'caption',
              enabled: true,
              clips: [{ id: 'creative-title' }],
            },
          ],
        },
      },
    } as unknown as JoyProjectV1;
    expect([...hiddenClipIds(project, authority)].sort()).toEqual([
      'creative-title',
      'shared-title',
    ]);
  });

  it('uses Deck-only visual solo to hide Classic pictures, but treats muted as audio-only', () => {
    const composition = {
      id: 'root',
      tracks: [
        {
          id: 'picture-a',
          kind: 'video',
          family: 'visual',
          enabled: true,
          muted: true,
          clips: [{ id: 'muted-picture' }],
        },
        {
          id: 'picture-b',
          kind: 'video',
          family: 'visual',
          enabled: true,
          clips: [{ id: 'other-picture' }],
        },
      ],
    } as unknown as Composition;
    const authority = {
      timelineTrackDeck: {
        rows: [
          {
            compositionId: 'root',
            trackId: 'deck-only-solo',
            family: 'visual',
            name: 'Solo',
            order: 2,
            enabled: true,
            locked: false,
            solo: true,
          },
        ],
      },
    } as unknown as JoyProjectV1;
    expect(
      [
        ...hiddenClipIds(
          { rootCompositionId: 'root', compositions: { root: composition } },
          authority,
        ),
      ].sort(),
    ).toEqual(['muted-picture', 'other-picture']);

    const withMatchedDeckSolo = {
      timelineTrackDeck: {
        rows: [
          {
            compositionId: 'root',
            trackId: 'picture-a',
            family: 'visual',
            name: 'Picture A',
            order: 0,
            enabled: true,
            locked: false,
            solo: true,
          },
        ],
      },
    } as unknown as JoyProjectV1;
    expect([
      ...hiddenClipIds(
        { rootCompositionId: 'root', compositions: { root: composition } },
        withMatchedDeckSolo,
      ),
    ]).toEqual(['other-picture']);
  });
});
