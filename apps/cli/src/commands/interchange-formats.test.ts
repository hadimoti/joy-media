import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createFolderProject,
  SqliteProjectFolderCatalog,
  type ProjectHeadCommitRequest,
} from '@joy-media/project-persistence/desktop';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import { runCli } from '../cli.js';
import { withStructuredCliOutput } from '../utils/logger.js';

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

async function execCli(args: string[]) {
  let payload: unknown;
  const exitCode = await withStructuredCliOutput(
    {
      emit: (value) => {
        payload = value;
      },
      diagnostics: false,
    },
    () => runCli(args),
  );
  return { exitCode, payload: payload as Record<string, any> };
}

describe('CLI project interchange multi-format round-trip & safety (XCHG-01-T3)', () => {
  it('bundles verified folder media into CapCut/Jianying and FCPXML exports, refuses inside-project paths, and imports bundled media cleanly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-xchg-formats-'));
    roots.push(root);
    const database = join(root, 'catalog.sqlite3');
    const projectsRoot = join(root, 'projects');
    mkdirSync(projectsRoot, { recursive: true });
    const sourceId = 'src-folder-proj';

    const mediaBytes = Buffer.from('synthetic-verified-video-bytes');
    const mediaSha = createHash('sha256').update(mediaBytes).digest('hex');
    const assetId = 'asset-fa-1';

    const empty = createEmptyEditorProject({
      projectId: sourceId,
      title: 'پروژهٔ_منبع_测试',
      now: '2026-12-09T00:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 30,
      durationUs: 2_000_000,
    });
    const clip = {
      id: 'clip-1',
      kind: 'video' as const,
      assetId,
      startUs: 0,
      durationUs: 1_000_000,
      sourceInUs: 0,
    };
    const timeline = {
      ...empty.timeline,
      compositions: {
        ...empty.timeline.compositions,
        root: {
          ...empty.timeline.compositions.root!,
          tracks: [{ ...empty.timeline.compositions.root!.tracks[0]!, clips: [clip] }],
        },
      },
    };
    const visual = {
      ...empty.visual,
      assets: {
        [assetId]: {
          id: assetId,
          kind: 'video' as const,
          displayName: 'ویدیو_می‌خواهم_测试.mp4',
          sha256: mediaSha,
          bytes: mediaBytes.length,
          descriptor: { mimeType: 'video/mp4', width: 1920, height: 1080, durationUs: 2_000_000 },
        },
      },
      visualObjects: {
        'obj-clip-1': {
          id: 'obj-clip-1',
          kind: 'null' as const,
          assetId,
          transform: {
            x: 960 + 80,
            y: 540 - 40,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 10,
            opacity: 1,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
      },
      pluginData: { 'joy.clipObjects': { 'clip-1': 'obj-clip-1' } },
      audio: {
        clips: { 'clip-1': { gain: 0.5, pan: 0, mute: false, solo: false } },
        buses: [],
        effects: [],
      },
      markers: [{ id: 'm1', timeUs: 500_000, label: 'نشانگر_اصلی' }],
    };
    const commit: ProjectHeadCommitRequest = {
      projectId: sourceId,
      requestKey: 'seed-src',
      expectedRevision: null,
      policyDigest: 'test',
      operationDigest: 'seed-src',
      bundle: { timeline, visual, lookInstances: emptyLookInstancesDocument(sourceId) },
    };
    const created = await createFolderProject({
      catalogPath: database,
      projectsRoot,
      title: 'پروژهٔ_منبع_测试',
      commit,
      originals: [{ assetId, bytes: mediaBytes }],
    });
    expect(created.ok).toBe(true);

    const catalog = new SqliteProjectFolderCatalog(database, { readOnly: true });
    const folderRecord = catalog.get(sourceId)!;
    catalog.close();

    // 1. Refuse exporting inside the saved project folder
    const insideTarget = join(folderRecord.root, 'escaped.xml');
    const unsafe = await execCli([
      'project',
      'interchange',
      'xmeml-export',
      '--project',
      sourceId,
      '--sqlite-path',
      database,
      '--output',
      insideTarget,
      '--json',
    ]);
    expect(unsafe.exitCode).toBe(1);
    expect(unsafe.payload).toMatchObject({
      type: 'error',
      code: 'PROJECT_INTERCHANGE_OUTPUT_UNSAFE',
    });
    expect(existsSync(insideTarget)).toBe(false);

    // 2. Full-project FCPXML 1.10+ export (without --track) + custom --report sidecar + fcpxml-import round-trip
    const fcpxmlFile = join(root, 'full-project.fcpxml');
    const customReport = join(root, 'custom-fcpxml-report.json');
    const fcpExport = await execCli([
      'project',
      'interchange',
      'fcpxml-export',
      '--project',
      sourceId,
      '--sqlite-path',
      database,
      '--output',
      fcpxmlFile,
      '--report',
      customReport,
      '--json',
    ]);
    expect(fcpExport.exitCode).toBe(0);
    expect(existsSync(fcpxmlFile)).toBe(true);
    expect(existsSync(customReport)).toBe(true);
    expect(JSON.parse(readFileSync(customReport, 'utf8'))).toMatchObject({
      format: 'fcpxml-1.10',
      direction: 'export',
    });

    const fcpImport = await execCli([
      'project',
      'interchange',
      'fcpxml-import',
      fcpxmlFile,
      '--project',
      'fcp-imported',
      '--idempotency-key',
      'fcp-k1',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      database,
      '--json',
    ]);
    expect(fcpImport.exitCode).toBe(0);
    expect(fcpImport.payload).toMatchObject({
      kind: 'project-interchange-import-prepared',
      writesFiles: false,
    });

    const fcpApply = await execCli([
      'project',
      'interchange',
      'fcpxml-import',
      fcpxmlFile,
      '--project',
      'fcp-imported',
      '--idempotency-key',
      'fcp-k1',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      database,
      '--apply',
      '--expected-archive-digest',
      fcpImport.payload.archiveDigest,
      '--json',
    ]);
    expect(fcpApply.exitCode).toBe(0);
    expect(fcpApply.payload).toMatchObject({
      kind: 'project-interchange-imported',
      projectId: 'fcp-imported',
    });

    // 3. CapCut draft directory export with bundled media + capcut-import owning the verified bytes
    const capcutDir = join(root, 'capcut-draft');
    const ccExport = await execCli([
      'project',
      'interchange',
      'capcut-export',
      '--project',
      sourceId,
      '--sqlite-path',
      database,
      '--output',
      capcutDir,
      '--json',
    ]);
    expect(ccExport.exitCode).toBe(0);
    expect(existsSync(join(capcutDir, 'draft_content.json'))).toBe(true);
    expect(existsSync(join(capcutDir, 'media', 'ویدیو_می‌خواهم_测试.mp4'))).toBe(true);
    expect(existsSync(`${capcutDir}.fidelity.json`)).toBe(true);

    const ccPrepare = await execCli([
      'project',
      'interchange',
      'capcut-import',
      capcutDir,
      '--project',
      'cc-imported',
      '--idempotency-key',
      'cc-k1',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      database,
      '--json',
    ]);
    expect(ccPrepare.exitCode).toBe(0);
    const ccApply = await execCli([
      'project',
      'interchange',
      'capcut-import',
      capcutDir,
      '--project',
      'cc-imported',
      '--idempotency-key',
      'cc-k1',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      database,
      '--apply',
      '--expected-archive-digest',
      ccPrepare.payload.archiveDigest,
      '--json',
    ]);
    expect(ccApply.exitCode).toBe(0);
    const ccCatalog = new SqliteProjectFolderCatalog(database, { readOnly: true });
    const ccRecord = ccCatalog.get('cc-imported')!;
    ccCatalog.close();
    expect(readFileSync(join(ccRecord.root, 'assets', `${mediaSha}.bin`))).toEqual(mediaBytes);

    // 4. Reject symlinked bundled media inside draft on import
    const evilDraft = join(root, 'evil-capcut');
    mkdirSync(join(evilDraft, 'media'), { recursive: true });
    const secret = join(root, 'secret.mp4');
    writeFileSync(secret, 'secret');
    symlinkSync(secret, join(evilDraft, 'media', 'link.mp4'));
    writeFileSync(
      join(evilDraft, 'draft_content.json'),
      JSON.stringify({
        id: 'evil',
        name: 'Evil',
        fps: 30,
        duration: 1_000_000,
        canvas_config: { width: 1280, height: 720 },
        materials: {
          videos: [
            {
              id: 'm1',
              type: 'video',
              material_name: 'link.mp4',
              path: './media/link.mp4',
              width: 1280,
              height: 720,
              duration: 1_000_000,
            },
          ],
          audios: [],
          texts: [],
        },
        tracks: [
          {
            id: 't1',
            type: 'video',
            segments: [
              {
                id: 's1',
                material_id: 'm1',
                target_timerange: { start: 0, duration: 1_000_000 },
                source_timerange: { start: 0, duration: 1_000_000 },
              },
            ],
          },
        ],
      }),
    );
    const evilRes = await execCli([
      'project',
      'interchange',
      'capcut-import',
      evilDraft,
      '--project',
      'evil-proj',
      '--idempotency-key',
      'evil-k1',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      database,
      '--json',
    ]);
    expect(evilRes.exitCode).toBe(1);
    expect(evilRes.payload).toMatchObject({
      type: 'error',
      code: 'PROJECT_INTERCHANGE_MEDIA_INVALID',
    });

    // 5. Plain .otio Clip.1/Clip.2 import parity
    const otioFile = join(root, 'clip1-import.otio');
    writeFileSync(
      otioFile,
      JSON.stringify({
        OTIO_SCHEMA: 'Timeline.1',
        name: 'OTIO Clip1 Import',
        tracks: {
          OTIO_SCHEMA: 'Stack.1',
          children: [
            {
              OTIO_SCHEMA: 'Track.1',
              name: 'V1',
              kind: 'Video',
              children: [
                {
                  OTIO_SCHEMA: 'Clip.1',
                  name: 'Shot1',
                  media_reference: {
                    OTIO_SCHEMA: 'ExternalReference.1',
                    name: 'shot1.mov',
                    target_url: 'file:///ext/shot1.mov',
                  },
                  source_range: {
                    OTIO_SCHEMA: 'TimeRange.1',
                    start_time: { OTIO_SCHEMA: 'RationalTime.1', value: 0, rate: 24 },
                    duration: { OTIO_SCHEMA: 'RationalTime.1', value: 48, rate: 24 },
                  },
                },
              ],
            },
          ],
          markers: [],
        },
      }),
    );
    const otioPrep = await execCli([
      'project',
      'interchange',
      'otio-import',
      otioFile,
      '--project',
      'otio-plain-proj',
      '--idempotency-key',
      'otio-k1',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      database,
      '--json',
    ]);
    expect(otioPrep.exitCode).toBe(0);
    const otioApply = await execCli([
      'project',
      'interchange',
      'otio-import',
      otioFile,
      '--project',
      'otio-plain-proj',
      '--idempotency-key',
      'otio-k1',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      database,
      '--apply',
      '--expected-archive-digest',
      otioPrep.payload.archiveDigest,
      '--json',
    ]);
    expect(otioApply.exitCode).toBe(0);
    expect(otioApply.payload).toMatchObject({
      kind: 'project-interchange-imported',
      projectId: 'otio-plain-proj',
    });

    // 6. Premiere/Resolve XMEML export + fidelity sidecar + EEXIST refusal + xmeml-import
    const xmemlFile = join(root, 'sequence.xmeml.xml');
    const xmExport = await execCli([
      'project',
      'interchange',
      'xmeml-export',
      '--project',
      sourceId,
      '--sqlite-path',
      database,
      '--output',
      xmemlFile,
      '--json',
    ]);
    expect(xmExport.exitCode).toBe(0);
    expect(existsSync(xmemlFile)).toBe(true);
    expect(existsSync(`${xmemlFile}.fidelity.json`)).toBe(true);
    expect(JSON.parse(readFileSync(`${xmemlFile}.fidelity.json`, 'utf8'))).toMatchObject({
      format: 'xmeml-5',
      direction: 'export',
    });

    const xmExists = await execCli([
      'project',
      'interchange',
      'xmeml-export',
      '--project',
      sourceId,
      '--sqlite-path',
      database,
      '--output',
      xmemlFile,
      '--json',
    ]);
    expect(xmExists.exitCode).toBe(1);
    expect(xmExists.payload).toMatchObject({
      type: 'error',
      code: 'PROJECT_INTERCHANGE_OUTPUT_EXISTS',
    });

    const xmPrep = await execCli([
      'project',
      'interchange',
      'xmeml-import',
      xmemlFile,
      '--project',
      'xmeml-imported',
      '--idempotency-key',
      'xm-k1',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      database,
      '--json',
    ]);
    expect(xmPrep.exitCode).toBe(0);
    const xmApply = await execCli([
      'project',
      'interchange',
      'xmeml-import',
      xmemlFile,
      '--project',
      'xmeml-imported',
      '--idempotency-key',
      'xm-k1',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      database,
      '--apply',
      '--expected-archive-digest',
      xmPrep.payload.archiveDigest,
      '--json',
    ]);
    expect(xmApply.exitCode).toBe(0);
    expect(xmApply.payload).toMatchObject({
      kind: 'project-interchange-imported',
      projectId: 'xmeml-imported',
    });

    // 7. Jianying Pro draft export + bundled media + EEXIST refusal + jianying-import
    const jianyingDir = join(root, 'jianying-draft');
    const jyExport = await execCli([
      'project',
      'interchange',
      'jianying-export',
      '--project',
      sourceId,
      '--sqlite-path',
      database,
      '--output',
      jianyingDir,
      '--json',
    ]);
    expect(jyExport.exitCode).toBe(0);
    expect(existsSync(join(jianyingDir, 'draft_content.json'))).toBe(true);
    expect(existsSync(join(jianyingDir, 'draft_meta_info.json'))).toBe(true);
    expect(existsSync(join(jianyingDir, 'media', 'ویدیو_می‌خواهم_测试.mp4'))).toBe(true);
    expect(existsSync(`${jianyingDir}.fidelity.json`)).toBe(true);
    expect(JSON.parse(readFileSync(`${jianyingDir}.fidelity.json`, 'utf8'))).toMatchObject({
      format: 'jianying',
      direction: 'export',
    });

    const jyExists = await execCli([
      'project',
      'interchange',
      'jianying-export',
      '--project',
      sourceId,
      '--sqlite-path',
      database,
      '--output',
      jianyingDir,
      '--json',
    ]);
    expect(jyExists.exitCode).toBe(1);
    expect(jyExists.payload).toMatchObject({
      type: 'error',
      code: 'PROJECT_INTERCHANGE_OUTPUT_EXISTS',
    });

    const jyPrep = await execCli([
      'project',
      'interchange',
      'jianying-import',
      jianyingDir,
      '--project',
      'jy-imported',
      '--idempotency-key',
      'jy-k1',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      database,
      '--json',
    ]);
    expect(jyPrep.exitCode).toBe(0);
    const jyApply = await execCli([
      'project',
      'interchange',
      'jianying-import',
      jianyingDir,
      '--project',
      'jy-imported',
      '--idempotency-key',
      'jy-k1',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      database,
      '--apply',
      '--expected-archive-digest',
      jyPrep.payload.archiveDigest,
      '--json',
    ]);
    expect(jyApply.exitCode).toBe(0);
    expect(jyApply.payload).toMatchObject({
      kind: 'project-interchange-imported',
      projectId: 'jy-imported',
    });
    const jyCatalog = new SqliteProjectFolderCatalog(database, { readOnly: true });
    const jyRecord = jyCatalog.get('jy-imported')!;
    jyCatalog.close();
    expect(readFileSync(join(jyRecord.root, 'assets', `${mediaSha}.bin`))).toEqual(mediaBytes);

    // 8. Existing-destination EEXIST refusal for CapCut & full-project FCPXML exports
    const ccExists = await execCli([
      'project',
      'interchange',
      'capcut-export',
      '--project',
      sourceId,
      '--sqlite-path',
      database,
      '--output',
      capcutDir,
      '--json',
    ]);
    expect(ccExists.exitCode).toBe(1);
    expect(ccExists.payload).toMatchObject({
      type: 'error',
      code: 'PROJECT_INTERCHANGE_OUTPUT_EXISTS',
    });

    const fcpExists = await execCli([
      'project',
      'interchange',
      'fcpxml-export',
      '--project',
      sourceId,
      '--sqlite-path',
      database,
      '--output',
      fcpxmlFile,
      '--json',
    ]);
    expect(fcpExists.exitCode).toBe(1);
    expect(fcpExists.payload).toMatchObject({
      type: 'error',
      code: 'PROJECT_INTERCHANGE_OUTPUT_EXISTS',
    });

    // 9. Reject intra-draft ./media/../ sibling path escape & emit media-unresolved loss when referenced ./media/ file is missing on disk
    const travDraft = join(root, 'trav-capcut');
    mkdirSync(join(travDraft, 'media'), { recursive: true });
    writeFileSync(
      join(travDraft, 'draft_content.json'),
      JSON.stringify({
        id: 'trav',
        name: 'Trav',
        fps: 30,
        duration: 1_000_000,
        canvas_config: { width: 1280, height: 720 },
        materials: {
          videos: [
            {
              id: 'm-esc',
              type: 'video',
              material_name: 'esc',
              path: './media/../draft_content.json',
              width: 1280,
              height: 720,
              duration: 1_000_000,
            },
            {
              id: 'm-miss',
              type: 'video',
              material_name: 'missing.mp4',
              path: './media/missing.mp4',
              width: 1280,
              height: 720,
              duration: 1_000_000,
            },
          ],
          audios: [],
          texts: [],
        },
        tracks: [
          {
            id: 't1',
            type: 'video',
            segments: [
              { id: 's1', material_id: 'm-esc', target_timerange: { start: 0, duration: 500_000 } },
              {
                id: 's2',
                material_id: 'm-miss',
                target_timerange: { start: 500_000, duration: 500_000 },
              },
            ],
          },
        ],
      }),
    );
    const travPrep = await execCli([
      'project',
      'interchange',
      'capcut-import',
      travDraft,
      '--project',
      'trav-miss-proj',
      '--idempotency-key',
      'trav-k1',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      database,
      '--json',
    ]);
    expect(travPrep.exitCode).toBe(0);
    expect(
      travPrep.payload.timeline.assets.every(
        (a: Record<string, unknown>) =>
          a.relativePath === undefined || a.relativePath === './media/missing.mp4',
      ),
    ).toBe(true);
    expect(travPrep.payload.fidelityReport.lossless).toBe(false);
    expect(travPrep.payload.fidelityReport.counts.unresolvedMedia).toBeGreaterThanOrEqual(2);
    expect(travPrep.payload.losses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'media-unresolved', assetId: 'm-esc' }),
        expect.objectContaining({ code: 'media-unresolved', assetId: 'm-miss' }),
      ]),
    );

    // Symlinked media/ directory inside draft is refused with PROJECT_INTERCHANGE_MEDIA_INVALID
    const symMediaDraft = join(root, 'symlink-media-dir-capcut');
    const externalMediaDir = join(root, 'external-media');
    mkdirSync(symMediaDraft, { recursive: true });
    mkdirSync(externalMediaDir, { recursive: true });
    writeFileSync(join(externalMediaDir, 'ext.mp4'), 'outside');
    symlinkSync(externalMediaDir, join(symMediaDraft, 'media'), 'dir');
    writeFileSync(
      join(symMediaDraft, 'draft_content.json'),
      JSON.stringify({
        id: 'symdir',
        name: 'SymDir',
        fps: 30,
        duration: 1_000_000,
        canvas_config: { width: 1280, height: 720 },
        materials: {
          videos: [
            {
              id: 'm1',
              type: 'video',
              material_name: 'ext.mp4',
              path: './media/ext.mp4',
              width: 1280,
              height: 720,
              duration: 1_000_000,
            },
          ],
          audios: [],
          texts: [],
        },
        tracks: [
          {
            id: 't1',
            type: 'video',
            segments: [
              { id: 's1', material_id: 'm1', target_timerange: { start: 0, duration: 1_000_000 } },
            ],
          },
        ],
      }),
    );
    const symDirRes = await execCli([
      'project',
      'interchange',
      'capcut-import',
      symMediaDraft,
      '--project',
      'symdir-proj',
      '--idempotency-key',
      'symdir-k1',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      database,
      '--json',
    ]);
    expect(symDirRes.exitCode).toBe(1);
    expect(symDirRes.payload).toMatchObject({
      type: 'error',
      code: 'PROJECT_INTERCHANGE_MEDIA_INVALID',
    });

    // Standalone single-file import (!draftBaseDir) referencing ./media/clip.mp4 must emit media-unresolved and lossless: false
    const standaloneXmeml = join(root, 'standalone-media.xml');
    writeFileSync(
      standaloneXmeml,
      `<?xml version="1.0" encoding="UTF-8"?>
<xmeml version="5">
  <sequence id="s-standalone"><name>Standalone Relative</name><duration>30</duration><rate><timebase>30</timebase><ntsc>FALSE</ntsc></rate>
    <media><video><track>
      <clipitem id="c1"><name>Cut</name><start>0</start><end>30</end><in>0</in><out>30</out>
        <file id="f1"><name>clip.mp4</name><pathurl>./media/clip.mp4</pathurl><rate><timebase>30</timebase></rate><duration>30</duration></file>
      </clipitem>
    </track></video></media>
  </sequence>
</xmeml>`,
    );
    const singleFilePrep = await execCli([
      'project',
      'interchange',
      'xmeml-import',
      standaloneXmeml,
      '--project',
      'standalone-rel-proj',
      '--idempotency-key',
      'single-rel-k1',
      '--projects-root',
      projectsRoot,
      '--sqlite-path',
      database,
      '--json',
    ]);
    expect(singleFilePrep.exitCode).toBe(0);
    expect(singleFilePrep.payload.fidelityReport.lossless).toBe(false);
    expect(singleFilePrep.payload.fidelityReport.counts.unresolvedMedia).toBeGreaterThanOrEqual(1);
    expect(singleFilePrep.payload.losses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'media-unresolved',
          assetId: 'f1',
          relinkHint: './media/clip.mp4',
        }),
      ]),
    );
  });
});
