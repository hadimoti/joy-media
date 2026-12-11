import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type * as Motion from '@joy-media/motion-core';
import type * as Persistence from '@joy-media/project-persistence/desktop';
import type { ProjectHead } from '@joy-media/project-persistence/desktop';
import type { NativeLookOperation } from './look-edit.js';
import { verifyNativeLookAudio } from './look-audio-native.js';

const state = vi.hoisted(() => ({ native: vi.fn() }));
vi.mock('@joy-media/motion-core', async (original) => ({
  ...(await original<typeof Motion>()),
  selectCompositionAudioClip: () => ({
    clipId: 'clip',
    assetId: 'audio',
    startUs: 0,
    durationUs: 1000000,
    sourceInUs: 0,
  }),
}));
vi.mock('@joy-media/project-persistence/desktop', async (original) => ({
  ...(await original<typeof Persistence>()),
  resolveNativeProjectOriginal: state.native,
}));
const fixtures: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const p of fixtures.splice(0)) rmSync(p, { recursive: true, force: true });
});

it('verifies Look audio through the supplied resolver without opening a native catalog', () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-look-resolver-'));
  fixtures.push(root);
  const file = join(root, 'audio.wav');
  copyFileSync(
    'C:/jgp/joy114-parallel/pc/evidence/PORT-01-r1/golden-inputs-r1/originals_آفتاب/میکس_دوکاناله.wav',
    file,
  );
  const sha256 = '91e3d672684ee5f93b19eeb448c9f99c7520377e5bdfb4c08e4fdfc300881d8f',
    bytes = 576078;
  const head = {
    bundle: {
      visual: {
        assets: { audio: { id: 'audio', kind: 'audio', displayName: 'audio', sha256, bytes } },
        universalTimeline: { items: [{ id: 'clip' }] },
      },
    },
  } as unknown as ProjectHead;
  const operation = {
    kind: 'look.apply',
    bakeFromAudio: true,
    audioAuthority: {
      clipId: 'clip',
      assetId: 'audio',
      sha256,
      bytes,
      startUs: 0,
      durationUs: 1000000,
      sourceInUs: 0,
      bakeDigest: 'fixture',
    },
  } as NativeLookOperation;
  state.native.mockImplementation(() => {
    throw new Error('native resolver must not run');
  });
  const resolver = vi.fn(() => ({ status: 'ready' as const, path: file, sha256, bytes }));
  expect(() => verifyNativeLookAudio('', head, operation, resolver)).not.toThrow();
  expect(resolver).toHaveBeenCalledOnce();
  expect(state.native).not.toHaveBeenCalled();
});
