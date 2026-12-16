import { describe, expect, it, vi } from 'vitest';
import {
  prepareReviewedRecipeInvocation,
  REVIEWED_RECIPE_SCHEMA_VERSION,
  validateReviewedRecipeDefinition,
  type ReviewedRecipeDefinition,
} from './reviewed-recipes.js';

function cleanRecipe(
  overrides: Partial<ReviewedRecipeDefinition> = {},
): ReviewedRecipeDefinition {
  return {
    schemaVersion: REVIEWED_RECIPE_SCHEMA_VERSION,
    id: 'recipe-silence-rough-cut',
    version: '1.0.0',
    domain: 'recipe',
    title: 'Silence Rough Cut',
    localOnly: true,
    variables: [{ name: 'thresholdDb', kind: 'number', required: false, defaultValue: -42 }],
    allowedOperations: ['timeline.splitClip', 'timeline.removeClip'],
    prerequisites: ['audio-track-present'],
    expectedChecks: ['no-overlap', 'source-bounds-valid'],
    ...overrides,
  };
}

describe('6B.2-04: reviewed recipes with fresh targets and fresh authorization', () => {
  it('rejects private paths, raw prompts, credentials, saved approvals, and project IDs in recipe definitions', () => {
    expect(validateReviewedRecipeDefinition(cleanRecipe()).valid).toBe(true);

    const poisoned = {
      ...cleanRecipe(),
      projectId: 'proj-secret-1',
      prompt: 'Cut my client video',
      approvalToken: 'approved-forever',
      apiKey: 'sk-1234567890abcdef1234567890',
      variables: [
        {
          name: 'sourceDir',
          kind: 'string',
          required: true,
          defaultValue: 'C:\\Users\\Private\\client\\raw.mp4',
        },
      ],
    };
    const result = validateReviewedRecipeDefinition(poisoned);
    expect(result.valid).toBe(false);
    expect(result.violations).toContain('forbidden-field:projectId');
    expect(result.violations).toContain('forbidden-field:prompt');
    expect(result.violations).toContain('forbidden-field:approvalToken');
    expect(result.violations).toContain('forbidden-field:apiKey');
    expect(result.violations).toContain('forbidden-literal:variables[0].defaultValue');
  });

  it('requires fresh target resolution and prepared diff, and refuses expired/replayed/stale authorization', async () => {
    const recipe = cleanRecipe({ domain: 'living-look', localOnly: true });
    const resolveTargets = vi.fn(async () => ({ resolved: true, targetIds: ['clip-live-1'] }));
    const buildPreparedDiff = vi.fn(async (targetIds: readonly string[]) => ({
      digest: 'sha256:fresh-diff-1',
      operations: [{ kind: 'timeline.splitClip', targetId: targetIds[0]! }],
      summary: 'Split clip-live-1 at silence boundaries',
    }));

    // Without authorization -> returns fresh prepared diff awaiting fresh authorization.
    const pending = await prepareReviewedRecipeInvocation({
      recipe,
      targetContext: { compositionId: 'comp-1' },
      activeProjectId: 'proj-1',
      activeProjectRevision: 'rev-10',
      resolveTargets,
      buildPreparedDiff,
    });
    expect(pending.status).toBe('awaiting-fresh-authorization');
    expect(resolveTargets).toHaveBeenCalledTimes(1);
    expect(buildPreparedDiff).toHaveBeenCalledTimes(1);

    // Expired authorization -> refused!
    const expired = await prepareReviewedRecipeInvocation({
      recipe,
      targetContext: { compositionId: 'comp-1' },
      activeProjectId: 'proj-1',
      activeProjectRevision: 'rev-10',
      nowMs: 2_000,
      resolveTargets,
      buildPreparedDiff,
      authorization: {
        projectId: 'proj-1',
        baseRevision: 'rev-10',
        recipeId: recipe.id,
        recipeVersion: recipe.version,
        diffDigest: 'sha256:fresh-diff-1',
        grantedAtMs: 1_000,
        expiresAtMs: 1_500,
      },
    });
    expect(expired).toMatchObject({ status: 'refused', code: 'EXPIRED_OR_STALE_AUTHORIZATION' });

    // Replayed saved recipe approval -> refused!
    const replayed = await prepareReviewedRecipeInvocation({
      recipe,
      targetContext: { compositionId: 'comp-1' },
      activeProjectId: 'proj-1',
      activeProjectRevision: 'rev-10',
      nowMs: 1_200,
      resolveTargets,
      buildPreparedDiff,
      authorization: {
        projectId: 'proj-1',
        baseRevision: 'rev-10',
        recipeId: recipe.id,
        recipeVersion: recipe.version,
        diffDigest: 'sha256:fresh-diff-1',
        grantedAtMs: 1_000,
        expiresAtMs: 5_000,
        replayedFromRecipe: true,
      },
    });
    expect(replayed).toMatchObject({ status: 'refused', code: 'EXPIRED_OR_STALE_AUTHORIZATION' });

    // Fresh matching authorization -> authorized!
    const ok = await prepareReviewedRecipeInvocation({
      recipe,
      targetContext: { compositionId: 'comp-1' },
      activeProjectId: 'proj-1',
      activeProjectRevision: 'rev-10',
      nowMs: 1_200,
      resolveTargets,
      buildPreparedDiff,
      authorization: {
        projectId: 'proj-1',
        baseRevision: 'rev-10',
        recipeId: recipe.id,
        recipeVersion: recipe.version,
        diffDigest: 'sha256:fresh-diff-1',
        grantedAtMs: 1_000,
        expiresAtMs: 5_000,
      },
    });
    expect(ok.status).toBe('authorized');
  });

  it('enforces local-only restriction and supports Creative Brief, Recipes, Living Looks, and QC domains', async () => {
    for (const domain of ['creative-brief', 'recipe', 'living-look', 'qc'] as const) {
      expect(validateReviewedRecipeDefinition(cleanRecipe({ domain })).valid).toBe(true);
    }

    const blockedRemote = await prepareReviewedRecipeInvocation({
      recipe: cleanRecipe({ domain: 'qc', localOnly: true }),
      targetContext: {},
      activeProjectId: 'proj-1',
      activeProjectRevision: 'rev-1',
      remoteProviderRequested: true,
      resolveTargets: async () => ({ resolved: true, targetIds: ['clip-1'] }),
      buildPreparedDiff: async () => ({
        digest: 'sha256:qc',
        operations: [{ kind: 'timeline.splitClip', targetId: 'clip-1' }],
        summary: 'QC',
      }),
    });
    expect(blockedRemote).toMatchObject({ status: 'refused', code: 'LOCAL_ONLY_RESTRICTED' });
  });
});
