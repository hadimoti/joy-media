import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const VALIDATOR_PATH = fileURLToPath(
  new URL('../../../../skills/joy-media-desktop/scripts/validate-scene.mjs', import.meta.url),
);

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function runValidator(args: readonly string[], input?: string) {
  return spawnSync(process.execPath, [VALIDATOR_PATH, ...args], {
    encoding: 'utf8',
    input,
    shell: false,
  });
}

const VALID_OPENFILM_HTML = `<!doctype html>
<html lang="fa" dir="rtl">
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="/__joy/fonts/vazirmatn.css" />
  </head>
  <body>
    <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100">
      <circle id="dot" cx="50" cy="50" r="24" fill="#ffffff" />
    </svg>
    <h1 id="title">داستان کوتاه آغاز می‌شود</h1>
    <script type="module">
      // Pure stateless beat-reactive render loop (no external URLs, no Web Audio)
      import { sampleBeatReaction } from '/__joy/libs/beat-reactive.js';
      const beatTimesUs = [250_000, 750_000, 1_250_000];
      const dot = document.getElementById('dot');
      window.film = {
        duration: 2.0,
        width: 1920,
        height: 1080,
        async ready() {
          await document.fonts.ready;
        },
        frame(t, _mode) {
          const hit = sampleBeatReaction(t, beatTimesUs, { unit: 'us' });
          dot?.setAttribute('r', String(24 + hit.pulse * 12));
        },
      };
    </script>
  </body>
</html>
`;

describe('skills/joy-media-desktop/scripts/validate-scene.mjs', () => {
  it('prints usage and exits 0 on --help', () => {
    const res = runValidator(['--help']);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('Usage:');
    expect(res.stdout).toContain('Exit codes:');
  });

  it('validates a compliant openfilm-0.1 HTML file with inline SVG, beat-reactive.js, vazirmatn, and Persian ZWNJ', () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-validate-html-'));
    tempDirs.push(dir);
    const htmlPath = join(dir, 'scene.html');
    writeFileSync(htmlPath, VALID_OPENFILM_HTML, 'utf8');

    const res = runValidator([htmlPath, '--json']);
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      valid: boolean;
      kind: string;
      summary: { hasFilmContract: boolean; virtualAssets: string[] };
      warnings: unknown[];
    };
    expect(parsed.valid).toBe(true);
    expect(parsed.kind).toBe('openfilm-html');
    expect(parsed.summary.hasFilmContract).toBe(true);
    expect(parsed.summary.virtualAssets).toEqual([
      '/__joy/fonts/vazirmatn.css',
      '/__joy/libs/beat-reactive.js',
    ]);
    expect(parsed.warnings).toEqual([]);
  });

  it('supports stdin (-) input cleanly', () => {
    const res = runValidator(['-', '--json'], VALID_OPENFILM_HTML);
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout) as { valid: boolean; kind: string };
    expect(parsed.valid).toBe(true);
    expect(parsed.kind).toBe('openfilm-html');
  });

  it('validates a scene directory and catches missing local assets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-validate-dir-'));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, 'index.html'),
      `<!doctype html>
<html>
  <body>
    <script type="module" src="./scene.js"></script>
  </body>
</html>`,
      'utf8',
    );
    writeFileSync(
      join(dir, 'scene.js'),
      `import { sampleBeatReaction } from '/__joy/libs/beat-reactive.mjs';
window.film = { duration: 1, frame(t) { sampleBeatReaction(t, [0.5]); } };`,
      'utf8',
    );
    writeFileSync(
      join(dir, 'scene.json'),
      JSON.stringify({
        formatVersion: 1,
        id: 'scene-beat-dir',
        version: '1.0.0',
        runtime: 'openfilm-0.1',
        entry: 'index.html',
        viewport: { width: 1920, height: 1080 },
        transparent: false,
        durationUs: 1_000_000,
        permissions: { network: [], storage: 'none' },
        determinism: { seededRandom: true, wallClock: false },
      }),
      'utf8',
    );

    const okRes = runValidator([dir, '--json']);
    expect(okRes.status, okRes.stderr).toBe(0);
    expect(JSON.parse(okRes.stdout)).toMatchObject({ valid: true, kind: 'scene-directory' });

    // Remove scene.js and verify missing local asset detection.
    rmSync(join(dir, 'scene.js'));
    const missingRes = runValidator([dir, '--json']);
    expect(missingRes.status).toBe(1);
    const missingJson = JSON.parse(missingRes.stdout) as {
      valid: boolean;
      issues: Array<{ code: string }>;
    };
    expect(missingJson.valid).toBe(false);
    expect(missingJson.issues.some((item) => item.code === 'SCENE_MISSING_LOCAL_ASSET')).toBe(true);
  });

  it('validates joy_scene_write_html MCP payloads and rejects invalid schemas or missing inline files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-validate-mcp-'));
    tempDirs.push(dir);
    const payloadPath = join(dir, 'payload.json');
    writeFileSync(
      payloadPath,
      JSON.stringify({
        projectId: 'proj-1',
        expectedRevision: 'rev-1',
        idempotencyKey: 'idem-scene-1',
        title: 'Beat Pulse — داستان کوتاه آغاز می‌شود',
        entryPath: 'index.html',
        html: VALID_OPENFILM_HTML,
        width: 1920,
        height: 1080,
        fps: 30,
        durationUs: 2_000_000,
        transparentBackground: false,
      }),
      'utf8',
    );

    const okRes = runValidator([payloadPath, '--json']);
    expect(okRes.status, okRes.stderr).toBe(0);
    expect(JSON.parse(okRes.stdout)).toMatchObject({
      valid: true,
      kind: 'mcp-write-html-payload',
    });

    const badPayloadPath = join(dir, 'bad-payload.json');
    writeFileSync(
      badPayloadPath,
      JSON.stringify({
        projectId: '',
        expectedRevision: 'rev-1',
        idempotencyKey: 'idem-bad',
        title: 'Bad Dimensions',
        html: '<!doctype html><html><body><script src="./missing.js"></script><script>window.film={frame(t){}}</script></body></html>',
        width: 99999,
        height: 1080,
        fps: 999,
        durationUs: 0,
      }),
      'utf8',
    );
    const badRes = runValidator([badPayloadPath, '--json']);
    expect(badRes.status).toBe(1);
    const badJson = JSON.parse(badRes.stdout) as {
      valid: boolean;
      issues: Array<{ code: string }>;
    };
    expect(badJson.valid).toBe(false);
    expect(badJson.issues.some((item) => item.code === 'SCENE_PAYLOAD_SCHEMA')).toBe(true);
    expect(badJson.issues.some((item) => item.code === 'SCENE_MISSING_LOCAL_ASSET')).toBe(true);
  });

  it('validates AgentHtmlSceneRecordV1 JSON records with inlineFiles', () => {
    const record = JSON.stringify({
      id: 'scene-record-1',
      title: 'Persian Title — داستان کوتاه آغاز می‌شود',
      runtime: 'openfilm-0.1',
      entryPath: 'index.html',
      inlineFiles: {
        'index.html': VALID_OPENFILM_HTML,
      },
      width: 1920,
      height: 1080,
      fps: 30,
      durationUs: 2_000_000,
      transparentBackground: false,
      contentRevision: 1,
      updatedAtIso: '2026-12-27T13:00:00.000Z',
    });
    const res = runValidator(['-', '--json'], record);
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({
      valid: true,
      kind: 'agent-html-scene-record',
    });
  });

  it('rejects missing window.film.frame contract', () => {
    const res = runValidator(
      ['-', '--json'],
      '<!doctype html><html><body><script>console.log("no contract");</script></body></html>',
    );
    expect(res.status).toBe(1);
    const parsed = JSON.parse(res.stdout) as { issues: Array<{ code: string }> };
    expect(parsed.issues.map((i) => i.code)).toContain('SCENE_CONTRACT_MISSING');
  });

  it('rejects remote https:// and protocol-relative CDN URLs', () => {
    const html = `<!doctype html><html><head>
      <script src="https://cdn.example.com/lib.js"></script>
      <link rel="stylesheet" href="//fonts.example.com/font.css" />
    </head><body><script>window.film = { frame(t) {} };</script></body></html>`;
    const res = runValidator(['-', '--json'], html);
    expect(res.status).toBe(1);
    const parsed = JSON.parse(res.stdout) as { issues: Array<{ code: string }> };
    expect(
      parsed.issues.filter((i) => i.code === 'SCENE_EXTERNAL_URL_FORBIDDEN').length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('rejects unknown /__joy/libs/tone.js virtual mount', () => {
    const html = `<!doctype html><html><body><script type="module">
      import '/__joy/libs/tone.js';
      window.film = { frame(t) {} };
    </script></body></html>`;
    const res = runValidator(['-', '--json'], html);
    expect(res.status).toBe(1);
    const parsed = JSON.parse(res.stdout) as { issues: Array<{ code: string }> };
    expect(parsed.issues.map((i) => i.code)).toContain('SCENE_UNKNOWN_VIRTUAL_ASSET');
  });

  it('rejects Web Audio (new AudioContext()) and forbidden browser APIs', () => {
    const html = `<!doctype html><html><body><script>
      const ctx = new AudioContext();
      const ws = new WebSocket('ws://127.0.0.1:9999');
      localStorage.setItem('k', 'v');
      window.film = { frame(t) { void ctx; void ws; } };
    </script></body></html>`;
    const res = runValidator(['-', '--json'], html);
    expect(res.status).toBe(1);
    const parsed = JSON.parse(res.stdout) as { issues: Array<{ code: string }> };
    const codes = parsed.issues.map((i) => i.code);
    expect(codes).toContain('SCENE_WEB_AUDIO_UNEXPORTED');
    expect(codes).toContain('SCENE_FORBIDDEN_API');
  });

  it('rejects ../ local asset path traversal and emits stderr JSON in human mode', () => {
    const html = `<!doctype html><html><body>
      <script src="../escape.js"></script>
      <script>window.film = { frame(t) {} };</script>
    </body></html>`;
    const res = runValidator(['-'], html);
    expect(res.status).toBe(1);
    expect(res.stdout).toBe('');
    const parsed = JSON.parse(res.stderr) as { valid: boolean; issues: Array<{ code: string }> };
    expect(parsed.valid).toBe(false);
    expect(parsed.issues.map((i) => i.code)).toContain('SCENE_PATH_TRAVERSAL');
  });

  it('rejects symlinked sibling-prefix directory escapes for both local assets and manifest entries', () => {
    const parent = mkdtempSync(join(tmpdir(), 'joy-validate-prefix-'));
    tempDirs.push(parent);
    const sceneDir = join(parent, 'scene');
    const siblingEvilDir = join(parent, 'scene-evil');
    mkdirSync(sceneDir, { recursive: true });
    mkdirSync(siblingEvilDir, { recursive: true });

    writeFileSync(
      join(siblingEvilDir, 'escaped.js'),
      'window.film = { frame(t) { void t; } };',
      'utf8',
    );
    writeFileSync(join(siblingEvilDir, 'escaped.html'), VALID_OPENFILM_HTML, 'utf8');

    const linkedSub = join(sceneDir, 'linked');
    symlinkSync(siblingEvilDir, linkedSub, process.platform === 'win32' ? 'junction' : 'dir');

    // 1) Local asset inside symlinked subdir resolving to sibling prefix dir `scene-evil`
    writeFileSync(
      join(sceneDir, 'index.html'),
      `<!doctype html><html><body><script type="module" src="./linked/escaped.js"></script></body></html>`,
      'utf8',
    );
    const assetEscapeRes = runValidator([sceneDir, '--json']);
    expect(assetEscapeRes.status).toBe(1);
    const assetEscapeJson = JSON.parse(assetEscapeRes.stdout) as {
      valid: boolean;
      issues: Array<{ code: string }>;
    };
    expect(assetEscapeJson.valid).toBe(false);
    expect(assetEscapeJson.issues.map((i) => i.code)).toContain('SCENE_PATH_TRAVERSAL');

    // 2) Manifest `entry` resolving through symlinked subdir to sibling prefix dir `scene-evil`
    writeFileSync(
      join(sceneDir, 'scene.json'),
      JSON.stringify({
        formatVersion: 1,
        id: 'scene-escape',
        version: '1.0.0',
        runtime: 'openfilm-0.1',
        entry: 'linked/escaped.html',
        viewport: { width: 1920, height: 1080 },
        transparent: false,
        durationUs: 1_000_000,
        permissions: { network: [], storage: 'none' },
        determinism: { seededRandom: true, wallClock: false },
      }),
      'utf8',
    );
    const manifestEscapeRes = runValidator([sceneDir, '--json']);
    expect(manifestEscapeRes.status).toBe(1);
    const manifestEscapeJson = JSON.parse(manifestEscapeRes.stdout) as {
      valid: boolean;
      issues: Array<{ code: string }>;
    };
    expect(manifestEscapeJson.valid).toBe(false);
    expect(manifestEscapeJson.issues.map((i) => i.code)).toContain('SCENE_PATH_TRAVERSAL');

    // 3) AgentHtmlSceneRecord-style scene.json `entryPath` resolving through symlinked subdir
    writeFileSync(
      join(sceneDir, 'scene.json'),
      JSON.stringify({
        id: 'scene-escape-record',
        title: 'Escaped Record',
        runtime: 'openfilm-0.1',
        entryPath: 'linked/escaped.html',
        width: 1920,
        height: 1080,
        fps: 30,
        durationUs: 1_000_000,
        transparentBackground: false,
        contentRevision: 1,
        updatedAtIso: '2026-12-27T13:00:00.000Z',
      }),
      'utf8',
    );
    const dirRecordEscapeRes = runValidator([sceneDir, '--json']);
    expect(dirRecordEscapeRes.status).toBe(1);
    const dirRecordEscapeJson = JSON.parse(dirRecordEscapeRes.stdout) as {
      valid: boolean;
      issues: Array<{ code: string }>;
    };
    expect(dirRecordEscapeJson.valid).toBe(false);
    expect(dirRecordEscapeJson.issues.map((i) => i.code)).toContain('SCENE_PATH_TRAVERSAL');
  });

  it('rejects traversal entryPath and invalid metadata in non-manifest scene.json without falling back to index.html', () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-validate-dir-record-'));
    tempDirs.push(dir);
    writeFileSync(join(dir, 'index.html'), VALID_OPENFILM_HTML, 'utf8');

    const baseValidRecord = {
      id: 'scene-dir-record-1',
      title: 'Directory Record Scene',
      runtime: 'openfilm-0.1',
      entryPath: 'index.html',
      width: 1920,
      height: 1080,
      fps: 30,
      durationUs: 2_000_000,
      transparentBackground: false,
      contentRevision: 1,
      updatedAtIso: '2026-12-27T13:00:00.000Z',
    };

    // Valid AgentHtmlSceneRecordV1 scene.json + index.html passes.
    writeFileSync(join(dir, 'scene.json'), JSON.stringify(baseValidRecord), 'utf8');
    const validRes = runValidator([dir, '--json']);
    expect(validRes.status, validRes.stderr).toBe(0);
    expect(JSON.parse(validRes.stdout)).toMatchObject({ valid: true, kind: 'scene-directory' });

    // Unsafe traversal entryPath must emit SCENE_PATH_TRAVERSAL instead of silently falling back to index.html.
    for (const unsafeEntry of ['../escape.html', '..\\escape.html']) {
      writeFileSync(
        join(dir, 'scene.json'),
        JSON.stringify({ ...baseValidRecord, entryPath: unsafeEntry }),
        'utf8',
      );
      const traversalRes = runValidator([dir, '--json']);
      expect(traversalRes.status).toBe(1);
      const traversalJson = JSON.parse(traversalRes.stdout) as {
        valid: boolean;
        issues: Array<{ code: string; path?: string }>;
      };
      expect(traversalJson.valid).toBe(false);
      expect(
        traversalJson.issues.some(
          (item) => item.code === 'SCENE_PATH_TRAVERSAL' && item.path === 'entryPath',
        ),
      ).toBe(true);
    }

    // Invalid AgentHtmlSceneRecordV1 metadata in scene.json must fail schema validation even with valid index.html.
    writeFileSync(
      join(dir, 'scene.json'),
      JSON.stringify({
        ...baseValidRecord,
        runtime: 'wrong-runtime',
        width: 99999,
        fps: 0,
        durationUs: 0,
        unknownEvilProp: 123,
      }),
      'utf8',
    );
    const badMetaRes = runValidator([dir, '--json']);
    expect(badMetaRes.status).toBe(1);
    const badMetaJson = JSON.parse(badMetaRes.stdout) as {
      valid: boolean;
      issues: Array<{ code: string; path?: string }>;
    };
    expect(badMetaJson.valid).toBe(false);
    const schemaPaths = badMetaJson.issues
      .filter((item) => item.code === 'SCENE_PAYLOAD_SCHEMA')
      .map((item) => item.path);
    expect(schemaPaths).toEqual(
      expect.arrayContaining(['runtime', 'width', 'fps', 'durationUs', 'unknownEvilProp']),
    );
  });

  it('strictly enforces AgentHtmlSceneRecordV1 schema and inlineFiles entry presence', () => {
    // Exact repro: unknown property + missing required contentRevision/updatedAtIso + inlineFiles missing entryPath.
    const reproRes = runValidator(
      ['-', '--json'],
      JSON.stringify({
        id: 's1',
        title: 'T',
        runtime: 'openfilm-0.1',
        entryPath: 'index.html',
        inlineFiles: { 'other.js': 'const x = 1;' },
        width: 1920,
        height: 1080,
        fps: 30,
        durationUs: 1_000_000,
        transparentBackground: false,
        unknownEvilProp: 123,
      }),
    );
    expect(reproRes.status).toBe(1);
    const reproJson = JSON.parse(reproRes.stdout) as {
      valid: boolean;
      kind: string;
      issues: Array<{ code: string; path?: string }>;
    };
    expect(reproJson.valid).toBe(false);
    expect(reproJson.kind).toBe('agent-html-scene-record');
    expect(
      reproJson.issues.some(
        (item) => item.code === 'SCENE_PAYLOAD_SCHEMA' && item.path === 'unknownEvilProp',
      ),
    ).toBe(true);
    expect(
      reproJson.issues.some(
        (item) => item.code === 'SCENE_PAYLOAD_SCHEMA' && item.path === 'contentRevision',
      ),
    ).toBe(true);
    expect(
      reproJson.issues.some(
        (item) => item.code === 'SCENE_PAYLOAD_SCHEMA' && item.path === 'updatedAtIso',
      ),
    ).toBe(true);
    expect(
      reproJson.issues.some(
        (item) => item.code === 'SCENE_MISSING_LOCAL_ASSET' && item.path === 'index.html',
      ),
    ).toBe(true);

    // Valid required fields except inlineFiles omits entryPath -> must still fail with SCENE_MISSING_LOCAL_ASSET.
    const missingEntryRes = runValidator(
      ['-', '--json'],
      JSON.stringify({
        id: 's2',
        title: 'Missing Inline Entry',
        runtime: 'openfilm-0.1',
        entryPath: 'index.html',
        inlineFiles: { 'other.js': 'const x = 1;' },
        width: 1920,
        height: 1080,
        fps: 30,
        durationUs: 1_000_000,
        transparentBackground: false,
        contentRevision: 1,
        updatedAtIso: '2026-12-27T13:00:00.000Z',
      }),
    );
    expect(missingEntryRes.status).toBe(1);
    const missingEntryJson = JSON.parse(missingEntryRes.stdout) as {
      valid: boolean;
      issues: Array<{ code: string; path?: string }>;
    };
    expect(missingEntryJson.valid).toBe(false);
    expect(missingEntryJson.issues).toEqual([
      expect.objectContaining({ code: 'SCENE_MISSING_LOCAL_ASSET', path: 'index.html' }),
    ]);

    // Valid inlineFiles + valid required fields + extra unknown property -> rejected by additionalProperties: false.
    const extraPropRes = runValidator(
      ['-', '--json'],
      JSON.stringify({
        id: 's3',
        title: 'Unknown Prop',
        runtime: 'openfilm-0.1',
        entryPath: 'index.html',
        inlineFiles: { 'index.html': VALID_OPENFILM_HTML },
        width: 1920,
        height: 1080,
        fps: 30,
        durationUs: 1_000_000,
        transparentBackground: false,
        contentRevision: 1,
        updatedAtIso: '2026-12-27T13:00:00.000Z',
        unknownEvilProp: 123,
      }),
    );
    expect(extraPropRes.status).toBe(1);
    const extraPropJson = JSON.parse(extraPropRes.stdout) as {
      valid: boolean;
      issues: Array<{ code: string; path?: string }>;
    };
    expect(extraPropJson.valid).toBe(false);
    expect(extraPropJson.issues).toEqual([
      expect.objectContaining({ code: 'SCENE_PAYLOAD_SCHEMA', path: 'unknownEvilProp' }),
    ]);
  });

  it('exits 2 on missing or unreadable input path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-validate-missing-'));
    tempDirs.push(dir);
    mkdirSync(join(dir, 'empty'), { recursive: true });
    const res = runValidator([join(dir, 'does-not-exist.html')]);
    expect(res.status).toBe(2);
    expect(JSON.parse(res.stderr)).toMatchObject({ valid: false, code: 'INPUT_UNREADABLE' });
  });

  it('exports programmatic validateSceneTarget without running main() on import', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'joy-validate-prog-'));
    tempDirs.push(dir);
    const htmlPath = join(dir, 'scene.html');
    writeFileSync(htmlPath, VALID_OPENFILM_HTML, 'utf8');

    const prevExitCode = process.exitCode;
    const mod = (await import(pathToFileURL(VALIDATOR_PATH).href)) as {
      validateSceneTarget: (
        target: string,
        opts?: { stdinText?: string },
      ) => { exitCode: 0 | 1 | 2; payload: Record<string, unknown> };
    };
    expect(process.exitCode).toBe(prevExitCode);
    expect(typeof mod.validateSceneTarget).toBe('function');

    const ok = mod.validateSceneTarget(htmlPath);
    expect(ok.exitCode).toBe(0);
    expect(ok.payload).toMatchObject({ valid: true, kind: 'openfilm-html' });

    const invalid = mod.validateSceneTarget('-', {
      stdinText: '<!doctype html><html><body><p>no film contract</p></body></html>',
    });
    expect(invalid.exitCode).toBe(1);
    expect(invalid.payload).toMatchObject({
      valid: false,
      kind: 'openfilm-html',
      issues: expect.arrayContaining([expect.objectContaining({ code: 'SCENE_CONTRACT_MISSING' })]),
    });

    const missing = mod.validateSceneTarget(join(dir, 'nope.html'));
    expect(missing.exitCode).toBe(2);
    expect(missing.payload).toMatchObject({ valid: false, code: 'INPUT_UNREADABLE' });
  });
});
