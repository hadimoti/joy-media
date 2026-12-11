import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { runCli } from '../cli.js';

const fixtures: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

function buildStereo48kWav(durationSeconds = 3): Buffer {
  const sampleRate = 48_000;
  const channels = 2;
  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const totalFrames = sampleRate * durationSeconds;
  const dataBytes = totalFrames * blockAlign;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * blockAlign, 28);
  wav.writeUInt16LE(blockAlign, 32);
  wav.writeUInt16LE(bitsPerSample, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(dataBytes, 40);
  for (let frame = 0; frame < totalFrames; frame += 1) {
    const left = Math.round(9000 * Math.sin((2 * Math.PI * 440 * frame) / sampleRate));
    const right = Math.round(9000 * Math.sin((2 * Math.PI * 660 * frame) / sampleRate));
    const offset = 44 + frame * blockAlign;
    wav.writeInt16LE(left, offset);
    wav.writeInt16LE(right, offset + 2);
  }
  return wav;
}

it('imports real stereo WAV into an owned folder and verifies it without the source', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-cli-folder-media-'));
  fixtures.push(root);
  const profile = join(root, 'profile.sqlite');
  const source = join(root, 'stereo.wav');
  const wavBytes = buildStereo48kWav(3);
  const expectedSha256 = createHash('sha256').update(wavBytes).digest('hex');
  writeFileSync(source, wavBytes);
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const createExit = await runCli([
    'project',
    'create',
    'Media',
    '--projects-root',
    root,
    '--sqlite-path',
    profile,
    '--json',
  ]);
  expect(createExit, JSON.stringify(output.mock.calls)).toBe(0);
  const created = JSON.parse(String(output.mock.calls[0]?.[0]));
  output.mockClear();
  const importExit = await runCli([
    'assets',
    'import',
    source,
    '--project',
    created.projectId,
    '--sqlite-path',
    profile,
    '--json',
  ]);
  expect(importExit, JSON.stringify(output.mock.calls)).toBe(0);
  const imported = JSON.parse(String(output.mock.calls[0]?.[0]));
  expect(imported).toMatchObject({
    kind: 'asset-imported',
    mediaKind: 'audio',
    sha256: expectedSha256,
    bytes: wavBytes.byteLength,
  });
  unlinkSync(source);
  output.mockClear();
  const inspectExit = await runCli([
    'assets',
    'inspect',
    imported.assetId,
    '--project',
    created.projectId,
    '--sqlite-path',
    profile,
    '--json',
  ]);
  expect(inspectExit, JSON.stringify(output.mock.calls)).toBe(0);
  expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
    state: 'verified',
    sha256: imported.sha256,
  });
  output.mockClear();
  const prepareExit = await runCli([
    'edit',
    'prepare',
    'timeline.insertExistingAsset',
    '--asset',
    imported.assetId,
    '--track',
    'track-1',
    '--start',
    '0.1',
    '--duration',
    '1.2',
    '--project',
    created.projectId,
    '--sqlite-path',
    profile,
    '--json',
  ]);
  expect(prepareExit, JSON.stringify(output.mock.calls)).toBe(0);
  const plan = JSON.parse(String(output.mock.calls[0]?.[0]));
  const planPath = join(root, 'plan.json');
  writeFileSync(planPath, JSON.stringify(plan));
  output.mockClear();
  const applyExit = await runCli([
    'edit',
    'apply',
    planPath,
    '--project',
    created.projectId,
    '--sqlite-path',
    profile,
    '--apply',
    '--json',
  ]);
  expect(applyExit, JSON.stringify(output.mock.calls)).toBe(0);
  expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({ kind: 'edit-receipt' });
  output.mockClear();
  const timelineExit = await runCli([
    'timeline',
    'query',
    '--project',
    created.projectId,
    '--sqlite-path',
    profile,
    '--json',
  ]);
  expect(timelineExit, JSON.stringify(output.mock.calls)).toBe(0);
  expect(JSON.stringify(JSON.parse(String(output.mock.calls[0]?.[0])))).toContain(imported.assetId);
  const second = join(root, 'replacement.wav');
  const bytes = Buffer.from(wavBytes);
  bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
  writeFileSync(second, bytes);
  output.mockClear();
  const replacementExit = await runCli([
    'assets',
    'import',
    second,
    '--project',
    created.projectId,
    '--sqlite-path',
    profile,
    '--json',
  ]);
  expect(replacementExit, JSON.stringify(output.mock.calls)).toBe(0);
  const replacement = JSON.parse(String(output.mock.calls[0]?.[0]));
  output.mockClear();
  const replacePrepare = await runCli([
    'edit',
    'prepare',
    'media.replaceAsset',
    imported.assetId,
    replacement.assetId,
    '--project',
    created.projectId,
    '--sqlite-path',
    profile,
    '--json',
  ]);
  expect(replacePrepare, JSON.stringify(output.mock.calls)).toBe(0);
  const replacePlan = join(root, 'replacement-plan.json');
  writeFileSync(replacePlan, String(output.mock.calls[0]?.[0]));
  output.mockClear();
  const replaceApply = await runCli([
    'edit',
    'apply',
    replacePlan,
    '--project',
    created.projectId,
    '--sqlite-path',
    profile,
    '--apply',
    '--json',
  ]);
  expect(replaceApply, JSON.stringify(output.mock.calls)).toBe(0);
  output.mockClear();
  expect(
    await runCli([
      'timeline',
      'query',
      '--project',
      created.projectId,
      '--sqlite-path',
      profile,
      '--json',
    ]),
  ).toBe(0);
  expect(JSON.stringify(JSON.parse(String(output.mock.calls[0]?.[0])))).toContain(
    replacement.assetId,
  );
  output.mockClear();
  const undoExit = await runCli([
    'edit',
    'undo',
    replacePlan,
    '--project',
    created.projectId,
    '--sqlite-path',
    profile,
    '--apply',
    '--json',
  ]);
  expect(undoExit, JSON.stringify(output.mock.calls)).toBe(0);
  output.mockClear();
  expect(
    await runCli([
      'timeline',
      'query',
      '--project',
      created.projectId,
      '--sqlite-path',
      profile,
      '--json',
    ]),
  ).toBe(0);
  expect(JSON.stringify(JSON.parse(String(output.mock.calls[0]?.[0])))).toContain(imported.assetId);
});
