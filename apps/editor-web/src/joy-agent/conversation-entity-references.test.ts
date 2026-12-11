import { describe, expect, it } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { createExecutionReceipt } from '../execution-receipt.js';
import { INITIAL_EDITOR_PROJECT } from '../editor-project.js';
import type { JoyProjectV1 } from '@joy-media/project-schema';
import {
  deriveJoyAgentConversationEntityReferences,
  filterJoyAgentMentionCandidates,
  findActiveJoyAgentMentionQuery,
  applyJoyAgentMentionSelection,
  buildJoyAgentMentionCandidates,
  isJoyAgentConversationReferenceFollowUp,
  JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_MAX_COUNT,
  parseAndResolveJoyAgentPromptMentions,
  resolveJoyAgentConversationEntityReference,
  type JoyAgentConversationEntitySource,
} from './conversation-entity-references.js';

function source(visual: JoyProjectV1 = INITIAL_EDITOR_PROJECT): JoyAgentConversationEntitySource {
  return { timeline: buildReferenceSpikeProject(), visual };
}

function receipt(changedEntityIds: readonly string[]) {
  const timeline = buildReferenceSpikeProject();
  return createExecutionReceipt({
    executionId: 'host-execution-1',
    projectId: timeline.id,
    operationDigest: 'a'.repeat(64),
    baseRevision: 'revision-base',
    resultRevision: 'revision-result',
    writerFence: 1,
    changedEntityIds,
    undoEntryId: 'history-1',
  });
}

describe('JOY conversation entity references', () => {
  it('recognizes colloquial Persian follow-ups without matching inside ordinary words', () => {
    expect(isJoyAgentConversationReferenceFollowUp('همون عنوان رو تغییر بده')).toBe(true);
    expect(isJoyAgentConversationReferenceFollowUp('Use the same clip again')).toBe(true);
    expect(isJoyAgentConversationReferenceFollowUp('اینکه خوبه')).toBe(false);
  });

  it('derives only unambiguous current canonical entities from a committed host receipt', () => {
    const result = deriveJoyAgentConversationEntityReferences(
      receipt(['intro', 'intro-title', 'product-still']),
      source(),
    );

    expect(result).toEqual({
      kind: 'references',
      omittedEntityCount: 0,
      references: [
        expect.objectContaining({ entityId: 'intro', entityKind: 'timeline-video-clip' }),
        expect.objectContaining({ entityId: 'intro-title', entityKind: 'visual-text' }),
        expect.objectContaining({ entityId: 'product-still', entityKind: 'asset-image' }),
      ],
    });
    if (result.kind !== 'references') throw new Error('Expected references');
    expect(result.references.every(Object.isFrozen)).toBe(true);
    expect(Object.isFrozen(result.references)).toBe(true);
  });

  it('does not retain source text, display names, provider-like values, URLs, or arbitrary metadata', () => {
    const visual: JoyProjectV1 = {
      ...INITIAL_EDITOR_PROJECT,
      visualObjects: {
        ...INITIAL_EDITOR_PROJECT.visualObjects,
        'intro-title': {
          ...INITIAL_EDITOR_PROJECT.visualObjects['intro-title']!,
          text: 'https://provider.invalid/v1 apiKey=do-not-retain',
          arbitraryProviderOutput: 'sk-syntheticfixture01ABCDEFGHIJKLMNOPQRSTUVWXYZ',
        } as JoyProjectV1['visualObjects'][string],
      },
      assets: {
        ...INITIAL_EDITOR_PROJECT.assets,
        'product-still': {
          ...INITIAL_EDITOR_PROJECT.assets['product-still']!,
          displayName: 'Bearer secret-token',
          providerMetadata: { prompt: 'never retain this' },
        } as JoyProjectV1['assets'][string],
      },
    };
    const result = deriveJoyAgentConversationEntityReferences(
      receipt(['intro-title', 'product-still', 'secret-token']),
      source(visual),
    );
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain('provider.invalid');
    expect(serialized).not.toContain('apiKey');
    expect(serialized).not.toContain('secret-token');
    expect(serialized).not.toContain('arbitraryProviderOutput');
    expect(serialized).not.toContain('providerMetadata');
    expect(serialized).toContain('Text layer');
    expect(serialized).toContain('Image asset');
  });

  it('bounds references and reports the omitted canonical receipt IDs without storing their content', () => {
    const visualObjects = Object.fromEntries(
      Array.from({ length: JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_MAX_COUNT + 6 }, (_, index) => {
        const id = `title-${String(index).padStart(2, '0')}`;
        return [
          id,
          {
            ...INITIAL_EDITOR_PROJECT.visualObjects['intro-title']!,
            id,
          },
        ];
      }),
    );
    const ids = Object.keys(visualObjects);
    const result = deriveJoyAgentConversationEntityReferences(
      receipt(ids),
      source({ ...INITIAL_EDITOR_PROJECT, visualObjects }),
    );

    if (result.kind !== 'references') throw new Error('Expected bounded references');
    expect(result.references).toHaveLength(JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_MAX_COUNT);
    expect(result.omittedEntityCount).toBe(6);
  });

  it('returns a fixed structured clarification when a stored prior entity was deleted', () => {
    const derived = deriveJoyAgentConversationEntityReferences(receipt(['intro-title']), source());
    if (derived.kind !== 'references') throw new Error('Expected a safe reference fixture');
    const reference = derived.references[0];
    if (reference === undefined) throw new Error('Expected one reference');
    const visual: JoyProjectV1 = {
      ...INITIAL_EDITOR_PROJECT,
      visualObjects: Object.fromEntries(
        Object.entries(INITIAL_EDITOR_PROJECT.visualObjects).filter(([id]) => id !== 'intro-title'),
      ),
    };

    const result = resolveJoyAgentConversationEntityReference(reference, source(visual));

    expect(result).toEqual({
      kind: 'clarification',
      clarification: {
        version: 1,
        code: 'JOY_AGENT_CONVERSATION_REFERENCE_MISSING_OR_DELETED',
        message:
          'A previously edited item is no longer available. Select an existing item before continuing.',
        entityIds: ['intro-title'],
        omittedEntityCount: 1,
      },
    });
  });

  it('fails closed when a receipt belongs to another timeline document', () => {
    const result = deriveJoyAgentConversationEntityReferences(
      { ...receipt(['intro-title']), projectId: 'other-project' },
      source(),
    );

    expect(result).toEqual({
      kind: 'clarification',
      references: [],
      clarification: expect.objectContaining({
        code: 'JOY_AGENT_CONVERSATION_REFERENCE_PROJECT_MISMATCH',
        entityIds: ['intro-title'],
      }),
    });
  });

  it('does not resolve a prototype-chain identifier to a phantom entity', () => {
    for (const phantom of ['constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
      const result = deriveJoyAgentConversationEntityReferences(receipt([phantom]), source());
      expect(result).toEqual({
        kind: 'clarification',
        references: [],
        clarification: expect.objectContaining({
          code: 'JOY_AGENT_CONVERSATION_REFERENCE_MISSING_OR_DELETED',
          entityIds: [phantom],
        }),
      });
    }
  });

  it('builds disambiguated @asset, @clip, and @range candidates and resolves mixed EN/FA mentions', () => {
    const timeline = buildReferenceSpikeProject();
    const visual: JoyProjectV1 = {
      ...INITIAL_EDITOR_PROJECT,
      assets: {
        ...INITIAL_EDITOR_PROJECT.assets,
        'asset-dup-1': {
          id: 'asset-dup-1',
          kind: 'video',
          displayName: 'clip.mp4',
          sha256: '1'.repeat(64),
          bytes: 10,
          descriptor: { mimeType: 'video/mp4', durationUs: 3_000_000 },
        },
        'asset-dup-2': {
          id: 'asset-dup-2',
          kind: 'video',
          displayName: 'clip.mp4',
          sha256: '2'.repeat(64),
          bytes: 20,
          descriptor: { mimeType: 'video/mp4', durationUs: 4_000_000 },
        },
        'asset-zwnj': {
          id: 'asset-zwnj',
          kind: 'video',
          displayName: 'تیزر\u200Cاصلی.mp4',
          sha256: '3'.repeat(64),
          bytes: 30,
          descriptor: { mimeType: 'video/mp4', durationUs: 5_000_000 },
        },
      },
    };
    const rootComp = timeline.compositions[timeline.rootCompositionId]!;
    const firstClip = rootComp.tracks[0]!.clips[0]!;
    const candidates = buildJoyAgentMentionCandidates({
      source: { timeline, visual },
      selectedClipIds: [firstClip.id],
      playheadUs: 1_500_000,
    });

    const dupAssets = candidates.filter(
      (candidate) => candidate.mentionKind === 'asset' && candidate.label === 'clip.mp4',
    );
    expect(dupAssets).toHaveLength(2);
    expect(dupAssets.every((candidate) => candidate.duplicateName)).toBe(true);
    expect(dupAssets[0]!.insertText).not.toBe(dupAssets[1]!.insertText);
    expect(
      candidates.some((candidate) => candidate.mentionKind === 'clip' && candidate.selected),
    ).toBe(true);
    expect(candidates.some((candidate) => candidate.mentionKind === 'range')).toBe(true);

    const active = findActiveJoyAgentMentionQuery('برش @asset:تیزر', 'برش @asset:تیزر'.length);
    expect(active?.kindFilter).toBe('asset');
    const filtered = filterJoyAgentMentionCandidates(candidates, active);
    expect(filtered.some((candidate) => candidate.entityId === 'asset-zwnj')).toBe(true);

    const inserted = applyJoyAgentMentionSelection(
      'برش @asset:تیزر',
      active!,
      filtered.find((candidate) => candidate.entityId === 'asset-zwnj')!,
    );
    expect(inserted.nextText).toContain('@asset[تیزر\u200Cاصلی.mp4#asset-zwnj]');

    const ambiguous = parseAndResolveJoyAgentPromptMentions('Use @asset[clip.mp4]', {
      timeline,
      visual,
    });
    expect(ambiguous.ambiguous).toHaveLength(1);
    expect(ambiguous.ambiguous[0]!.candidates.map((candidate) => candidate.id)).toEqual([
      'asset-dup-1',
      'asset-dup-2',
    ]);

    const resolved = parseAndResolveJoyAgentPromptMentions(
      `Trim ${dupAssets[1]!.insertText} and @clip:${firstClip.id} over @range[00:01-00:05] and @asset[تیزر\u200Cاصلی.mp4#asset-zwnj]`,
      { timeline, visual },
    );
    expect(resolved.ambiguous).toHaveLength(0);
    expect(resolved.unresolved).toHaveLength(0);
    expect(resolved.mentions.map((mention) => mention.kind)).toEqual([
      'asset',
      'clip',
      'range',
      'asset',
    ]);
  });
});
