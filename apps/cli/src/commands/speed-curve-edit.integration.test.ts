import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { createSpeedCurvePlacement, resolveSpeedCurveEdit } from '@joy-media/project-schema';
import {
  importProjectFolderAsset,
  SqliteProjectHeadStore,
} from '@joy-media/project-persistence/desktop';
import { qualifiedTestRoot } from '../../../../tooling/qa/qualified-test-root.mjs';
import { runCli } from '../cli.js';
import { openLocatedFolder } from '../utils/project-folder-route.js';
import { compileStockMediaInsert } from './edit-cmd.js';

it('previews, applies, reopens and undoes both catalog-bound authored video speed plans', async () => {
  const temp = mkdtempSync(join(qualifiedTestRoot(), 'joy-speed-cli-'));
  const catalog = join(temp, 'profile.sqlite');
  const planPath = join(temp, 'plan.json');
  const source = fileURLToPath(
    new URL(
      '../../../../packages/test-fixtures/live-director-generated/cfr-numbered.mp4',
      import.meta.url,
    ),
  );
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.stubEnv('JOY_MEDIA_HOME', join(temp, 'home'));
  vi.stubEnv('APPDATA', join(temp, 'appdata'));
  vi.stubEnv('LOCALAPPDATA', join(temp, 'localappdata'));

  const run = async (args: string[]) => {
    stdout.mockClear();
    const code = await runCli([...args, '--sqlite-path', catalog, '--json']);
    const output = stdout.mock.calls.map(([chunk]) => String(chunk)).join('');
    return { code, value: output ? JSON.parse(output) : undefined };
  };

  try {
    const created = await run([
      'project',
      'create',
      'Speed plan',
      '--projects-root',
      temp,
      '--idempotency-key',
      'create',
    ]);
    expect(created.code).toBe(0);
    const id = created.value.projectId as string;
    const folder = await openLocatedFolder(catalog, id, 'write');
    if (!folder) throw new Error('Missing fixture folder.');
    let asset: Awaited<ReturnType<typeof importProjectFolderAsset>>;
    try {
      asset = await importProjectFolderAsset(folder, {
        id: 'authored-original',
        kind: 'video',
        displayName: 'Numbered source',
        path: source,
        mimeType: 'video/mp4',
      });
    } finally {
      await folder.close();
    }
    if (!asset.ok) throw new Error(asset.message);
    const originalPath = join(folder.root, asset.value.relativePath);
    const file = join(folder.root, 'project.sqlite');
    const readHead = () => {
      const store = new SqliteProjectHeadStore(file);
      try {
        return store.readHead(id)!;
      } finally {
        store.close();
      }
    };
    const sourceFrameRate = { num: 30, den: 1 };
    const points = [
      { at: 0, speed: 1, easing: 'hold' },
      { at: 1, speed: 1, easing: 'hold' },
    ] as const;
    const placed = compileStockMediaInsert(readHead(), {
      clipId: 'authored',
      startUs: 1_000_000,
      durationUs: 1_000_000,
      asset: {
        id: asset.value.id,
        displayName: asset.value.displayName,
        kind: 'video',
        sha256: asset.value.sha256,
        bytes: asset.value.bytes,
        descriptor: { durationUs: 2_000_000, width: 160, height: 90, mimeType: 'video/mp4' },
      },
    });
    const { compositionId, trackId, clipId } = placed;
    const composition = placed.bundle.timeline.compositions[compositionId]!;
    const clip = composition.tracks.find(({ id }) => id === trackId)?.clips[0];
    if (clip?.kind !== 'video') throw new Error('Missing fixture clip.');
    const placement = createSpeedCurvePlacement(
      { version: 1, preservePitch: false, points },
      { startUs: 0, endUs: 1_000_000, mediaDurationUs: 2_000_000, direction: 'forward' },
      clip.durationUs,
    );
    const compiled = resolveSpeedCurveEdit(placement, { sourceFrameRate });
    if (!compiled.ok) throw new Error(compiled.reason);
    const visualComposition = placed.bundle.visual.compositions[compositionId]!;
    const store = new SqliteProjectHeadStore(file);
    try {
      store.commit({
        projectId: id,
        expectedRevision: readHead().revision,
        requestKey: 'seed-authored',
        policyDigest: 'test',
        operationDigest: 'test',
        bundle: {
          ...placed.bundle,
          timeline: {
            ...placed.bundle.timeline,
            compositions: {
              [compositionId]: {
                ...composition,
                tracks: composition.tracks.map((track) =>
                  track.id !== trackId
                    ? track
                    : {
                        ...track,
                        clips: [
                          {
                            ...clip,
                            timeRemap: compiled.remap,
                            speedCurve: {
                              version: 1,
                              placement,
                              effectiveSpeedScale: compiled.effectiveSpeedScale,
                              pitchMode: 'follow-rate',
                              assetId: clip.assetId,
                              kind: 'video',
                              sha256: asset.value.sha256,
                              bytes: asset.value.bytes,
                              sourceFrameRate,
                            },
                          },
                        ],
                      },
                ),
              },
            },
          },
          visual: {
            ...placed.bundle.visual,
            compositions: {
              [compositionId]: {
                ...visualComposition,
                tracks: visualComposition.tracks.map((track) => ({
                  ...track,
                  clips: track.clips.filter((item) => item.id !== clipId),
                })),
              },
            },
          },
        },
      });
    } finally {
      store.close();
    }

    const initial = readHead();
    const target = ['--clip', clipId, '--track', trackId, '--project', id];
    const shape = ['edit', 'prepare', 'timeline.setSpeedCurve', ...target];
    const stretch = ['edit', 'prepare', 'timeline.rateStretchClip', ...target];
    const apply = ['edit', 'apply', planPath, '--project', id];
    const undo = ['edit', 'undo', planPath, '--project', id, '--apply'];
    for (const invalid of [
      [...shape, '--preset', 'ease-in', '--keep-pitch', 'true'],
      [...shape, '--preset', 'ease-in', '--points', '[]'],
      [...shape, '--preset', 'ease-in', '--fps', '60'],
      [...shape, '--preset', 'ease-in', '--clip', clipId],
      [...shape, '--preset', 'ease-in', '--project-folder', folder.root],
      [...stretch, '--edge', 'start', '--target-duration', '1.4'],
    ]) {
      expect((await run(invalid)).code).not.toBe(0);
    }

    const preparedShape = await run([...shape, '--preset', 'ease-in']);
    expect(preparedShape.code).toBe(0);
    expect(preparedShape.value).toMatchObject({
      baseRevision: initial.revision,
      operation: {
        kind: 'timeline.setSpeedCurve',
        request: {
          baseRevision: initial.revision,
          preservePitch: false,
          shape: { preset: 'ease-in' },
        },
        grid: { startUs: 1_000_000, endUs: 2_000_000, durationUs: 1_000_000 },
      },
    });
    const custom = await run([
      ...shape,
      '--points',
      JSON.stringify(points),
      '--target-duration',
      '1.2',
      '--keep-pitch',
      'false',
    ]);
    expect(custom).toMatchObject({
      code: 0,
      value: {
        operation: {
          request: { shape: { points } },
          grid: { durationUs: 1_200_000 },
        },
      },
    });
    const staleStretch = await run([...stretch, '--target-duration', '1.4']);
    expect(staleStretch.code).toBe(0);
    writeFileSync(planPath, JSON.stringify(preparedShape.value));
    expect((await run([...apply, '--dry-run'])).code).toBe(0);
    expect((await run([...apply, '--apply', '--fps', '60'])).code).not.toBe(0);
    expect(readHead()).toEqual(initial);
    const original = readFileSync(originalPath);
    const changed = Buffer.from(original);
    changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
    writeFileSync(originalPath, changed);
    expect((await run([...apply, '--apply'])).code).not.toBe(0);
    expect(readHead()).toEqual(initial);
    writeFileSync(originalPath, original);

    const shapeReceipt = await run([...apply, '--apply']);
    expect(shapeReceipt.code).toBe(0);
    expect(await run([...apply, '--apply'])).toEqual(shapeReceipt);
    const shaped = readHead();
    const currentClip = () =>
      readHead().bundle.timeline.compositions[compositionId]!.tracks.find(
        (track) => track.id === trackId,
      )!.clips[0];
    const afterShape = currentClip();
    expect(afterShape).toMatchObject({
      speedCurve: { placement: { curve: { presetId: 'ease-in' } } },
    });

    writeFileSync(planPath, JSON.stringify(staleStretch.value));
    expect((await run([...apply, '--apply'])).code).not.toBe(0);
    expect(readHead()).toEqual(shaped);
    writeFileSync(planPath, JSON.stringify(preparedShape.value));
    expect((await run(undo)).code).toBe(0);
    expect(readHead().bundle).toEqual(initial.bundle);

    const stretchedPlan = await run([...stretch, '--edge', 'start', '--target-time', '0.6']);
    expect(stretchedPlan.code).toBe(0);
    expect(stretchedPlan.value.operation.grid).toMatchObject({
      startUs: 600_000,
      endUs: 2_000_000,
      durationUs: 1_400_000,
    });
    writeFileSync(planPath, JSON.stringify(stretchedPlan.value));
    expect((await run([...apply, '--apply'])).code).toBe(0);
    expect(currentClip()).toMatchObject({
      startUs: 600_000,
      durationUs: 1_400_000,
      speedCurve: { placement: { source: placement.source, curve: { points } } },
    });
    expect(
      readHead().bundle.visual.universalTimeline?.items.find(({ id }) => id === clipId),
    ).toMatchObject({ startUs: 600_000, durationUs: 1_400_000 });
    expect((await run(undo)).code).toBe(0);
    expect(readHead().bundle).toEqual(initial.bundle);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
    vi.unstubAllEnvs();
    rmSync(temp, { recursive: true, force: true });
  }
}, 30_000);
