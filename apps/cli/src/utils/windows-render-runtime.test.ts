import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveWindowsRenderRuntime } from './windows-render-runtime.js';

const hostIsLinux = process.platform === 'linux';

describe('packaged renderer runtime', () => {
  let root: string;
  let application: string;
  let moduleUrl: string;
  const originals = new Map<string, PropertyDescriptor>();

  function setProcess(name: 'platform' | 'arch' | 'execPath', value: string): void {
    if (!originals.has(name)) originals.set(name, Object.getOwnPropertyDescriptor(process, name)!);
    Object.defineProperty(process, name, { configurable: true, value });
  }

  function makeFile(path: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'fixture');
  }

  function packageLayout(platform: 'linux' | 'win32'): { companion: string; renderer: string } {
    const companion = join(root, 'bin', platform === 'win32' ? 'joy-cli-node.exe' : 'joy-cli-node');
    const renderer = join(root, platform === 'win32' ? 'joy-media.exe' : 'joy-render-host');
    makeFile(join(application, 'renderer', 'headless-render.html'));
    makeFile(companion);
    makeFile(renderer);
    chmodSync(renderer, 0o755);
    setProcess('platform', platform);
    setProcess('arch', 'x64');
    setProcess('execPath', companion);
    return { companion, renderer };
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'JOY پوشه with spaces-'));
    application = join(root, 'resources', 'app');
    moduleUrl = pathToFileURL(join(application, 'cli', 'bundle.mjs')).href;
    vi.stubEnv('JOY_MEDIA_TEST_RENDER_APP', '');
    vi.stubEnv('JOY_MEDIA_TEST_RENDER_ELECTRON', '');
  });

  afterEach(() => {
    for (const [name, descriptor] of originals) Object.defineProperty(process, name, descriptor);
    originals.clear();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('resolves the Linux x64 package with spaces and Persian characters', () => {
    const { renderer } = packageLayout('linux');
    expect(resolveWindowsRenderRuntime(moduleUrl)).toEqual({ executable: renderer, args: [] });
  });

  it('retains Windows packaged sibling resolution in an ASCII path', () => {
    rmSync(root, { recursive: true, force: true });
    root = mkdtempSync(join(tmpdir(), 'JOY ASCII spaces-'));
    application = join(root, 'resources', 'app');
    moduleUrl = pathToFileURL(join(application, 'cli', 'bundle.mjs')).href;
    const { renderer } = packageLayout('win32');
    expect(resolveWindowsRenderRuntime(moduleUrl)).toEqual({ executable: renderer, args: [] });
  });

  it.each(['linux', 'win32'] as const)(
    '%s does not let unrelated Node borrow the renderer',
    (platform) => {
      packageLayout(platform);
      const unrelated = join(root, 'other', 'node');
      makeFile(unrelated);
      setProcess('execPath', unrelated);
      expect(resolveWindowsRenderRuntime(moduleUrl)).toBeUndefined();
    },
  );

  it.each([
    ['linux', 'companion'],
    ['linux', 'renderer'],
    ['linux', 'page'],
    ['win32', 'companion'],
    ['win32', 'renderer'],
    ['win32', 'page'],
  ] as const)('%s fails closed when %s is missing', (platform, missing) => {
    const { companion, renderer } = packageLayout(platform);
    rmSync(
      missing === 'companion'
        ? companion
        : missing === 'renderer'
          ? renderer
          : join(application, 'renderer', 'headless-render.html'),
    );
    expect(resolveWindowsRenderRuntime(moduleUrl)).toBeUndefined();
  });

  it.each(['renderer', 'page', 'companion'] as const)(
    'rejects a directory in place of the Linux %s',
    (entry) => {
      const { companion, renderer } = packageLayout('linux');
      const path =
        entry === 'renderer'
          ? renderer
          : entry === 'companion'
            ? companion
            : join(application, 'renderer', 'headless-render.html');
      rmSync(path);
      mkdirSync(path);
      expect(resolveWindowsRenderRuntime(moduleUrl)).toBeUndefined();
    },
  );

  it.skipIf(!hostIsLinux)('rejects a Linux renderer without execute permission', () => {
    const { renderer } = packageLayout('linux');
    chmodSync(renderer, 0o644);
    expect(resolveWindowsRenderRuntime(moduleUrl)).toBeUndefined();
  });
  it('fails closed on unsupported platforms and Linux architectures', () => {
    packageLayout('linux');
    setProcess('platform', 'darwin');
    expect(resolveWindowsRenderRuntime(moduleUrl)).toBeUndefined();
    setProcess('platform', 'linux');
    setProcess('arch', 'arm64');
    expect(resolveWindowsRenderRuntime(moduleUrl)).toBeUndefined();
  });

  it('retains the older direct Electron entry point', () => {
    packageLayout('win32');
    const descriptor = Object.getOwnPropertyDescriptor(process.versions, 'electron');
    Object.defineProperty(process.versions, 'electron', { configurable: true, value: 'fixture' });
    try {
      expect(resolveWindowsRenderRuntime(moduleUrl)).toEqual({
        executable: process.execPath,
        args: [],
      });
    } finally {
      if (descriptor) Object.defineProperty(process.versions, 'electron', descriptor);
      else delete (process.versions as Record<string, string | undefined>).electron;
    }
  });
  it('preserves the explicit test override', () => {
    const { renderer } = packageLayout('linux');
    setProcess('platform', 'darwin');
    vi.stubEnv('JOY_MEDIA_TEST_RENDER_APP', application);
    vi.stubEnv('JOY_MEDIA_TEST_RENDER_ELECTRON', renderer);
    expect(resolveWindowsRenderRuntime(moduleUrl)).toEqual({
      executable: renderer,
      args: [application],
    });
  });
});
