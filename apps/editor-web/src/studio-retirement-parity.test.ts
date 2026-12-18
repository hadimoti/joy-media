import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  captureDestinationRequest,
  resolveDestination,
  resolveLegacyEntryIntent,
  type DestinationContext,
} from './destination-routing.js';
import { migrateDockLayoutAliases } from './dock-layout.js';
import { LEGACY_STUDIO_KEYS, readLegacyStudioArchive } from './legacy-studio-recovery.js';

const here = dirname(fileURLToPath(import.meta.url));

describe('Studio retirement parity & restored project routes (2A-03, 2A-04, 2A-05)', () => {
  it('2A-03: removes dead Motion Studio and Effect Studio authoring files while preserving non-studio exports and audio runtime', () => {
    const removedPaths = [
      'motion-studio/MotionStudioShell.tsx',
      'motion-studio/MotionStudioCanvas.tsx',
      'motion-studio/MotionStudioInspector.tsx',
      'motion-studio/MotionStudioLayersPanel.tsx',
      'motion-studio/MotionStudioTimeline.tsx',
      'motion-studio/MotionStudioTopBar.tsx',
      'motion-studio/MsIcons.tsx',
      'motion-studio/MsTitle.tsx',
      'motion-studio/font-family.ts',
      'motion-studio/font-family.test.ts',
      'motion-studio/motionSceneToTimelineTracks.ts',
      'motion-studio/motionSceneToTimelineTracks.test.ts',
      'motion-studio/index.ts',
      'motion-studio/state/index.ts',
      'motion-studio/state/layerFactory.ts',
      'motion-studio/state/motionCapabilities.ts',
      'motion-studio/state/sceneCommands.ts',
      'motion-studio/state/useSceneEditor.ts',
      'effect-studio/EffectStudioShell.tsx',
      'effect-studio/EffectStudioInspector.tsx',
      'effect-studio/EffectStudioPreview.tsx',
      'effect-studio/EffectStudioStackPanel.tsx',
      'effect-studio/EffectStudioTimeline.tsx',
      'effect-studio/EffectStudioTopBar.tsx',
      'effect-studio/effect-recipe-editor.ts',
      'effect-studio/effect-recipe-editor.test.ts',
      'effect-studio/index.ts',
      'motion-scene-catalog.ts',
      'effect-recipe-catalog.ts',
      'effect-recipe-catalog.test.ts',
    ];
    for (const rel of removedPaths) {
      expect(existsSync(join(here, rel)), `${rel} must be deleted`).toBe(false);
    }

    // Non-studio files with "studio" in their name MUST remain intact.
    for (const preserved of [
      'studio-marked-export.ts',
      'studio-selection-export.ts',
      'audio-studio-runtime.ts',
      'motion-scene-commands.ts',
      'legacy-studio-recovery.ts',
    ]) {
      expect(existsSync(join(here, preserved)), `${preserved} must be preserved`).toBe(true);
    }
  });

  it('2A-04: removes MyMotionsTab and Studio authoring imports from MotionPanel and EffectsPanel', () => {
    const motionSrc = readFileSync(join(here, 'MotionPanel.tsx'), 'utf8');
    const effectsSrc = readFileSync(join(here, 'EffectsPanel.tsx'), 'utf8');
    expect(motionSrc).not.toContain('motion-scene-catalog');
    expect(motionSrc).not.toContain('MyMotionsTab');
    expect(motionSrc).not.toContain('MotionSceneCard');
    expect(effectsSrc).not.toContain('effect-recipe-catalog');
  });

  it('2A-05: preserves legacy Studio route aliases and read-only archive recovery without mutating storage', async () => {
    expect(migrateDockLayoutAliases({ views: ['motion-studio'] })).toMatchObject({
      views: ['motion'],
    });
    expect(resolveLegacyEntryIntent('motion-studio')).toBe('motion-studio');
    expect(resolveLegacyEntryIntent('effect-studio')).toBe('effect-studio');
    const ctx: DestinationContext = {
      active: true,
      projectId: 'proj-1',
      generationId: 'gen-1',
      revisionId: 'rev-1',
      compositionId: 'comp-1',
      occurrencePath: [],
      selectedIds: ['clip-1'],
    };
    const motionDest = resolveDestination(captureDestinationRequest('motion-studio', ctx), ctx);
    const effectDest = resolveDestination(captureDestinationRequest('effect-studio', ctx), ctx);
    expect(motionDest).toMatchObject({ status: 'guarded', receiverId: 'studio.motion-session' });
    expect(effectDest).toMatchObject({ status: 'guarded', receiverId: 'studio.effect-session' });

    // Read-only archive recovery isolates malformed JSON and preserves all 5 legacy keys.
    expect(LEGACY_STUDIO_KEYS).toHaveLength(5);
    const kv = new Map<string, string>([[LEGACY_STUDIO_KEYS[0], '{malformed-json']]);
    const result = await readLegacyStudioArchive({ getItem: (k) => kv.get(k) ?? null });
    expect(result.issues.some((i) => i.reason === 'invalid-json')).toBe(true);
    expect(kv.get(LEGACY_STUDIO_KEYS[0])).toBe('{malformed-json');
  });
});
