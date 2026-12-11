import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  addPrimitiveNodeToScene,
  createDefaultEditableSceneDocument,
} from '@joy-media/project-schema';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildHeadlessWebglArgs,
  detectHeadlessDisplayServer,
  probeHeadlessRenderBackend,
  renderHeadlessFixtureWithBackend,
  resolveWindowsRenderRuntime,
} from './windows-render-runtime.js';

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

  function removeFixtureRoot(): void {
    const actual = realpathSync(root);
    if (dirname(actual) !== realpathSync(tmpdir()) || !basename(actual).startsWith('JOY '))
      throw new Error('Refusing to remove an unexpected fixture directory');
    rmSync(actual, { recursive: true, force: true });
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
    removeFixtureRoot();
  });

  it('resolves the Linux x64 package with spaces and Persian characters', () => {
    const { renderer } = packageLayout('linux');
    expect(resolveWindowsRenderRuntime(moduleUrl)).toEqual({ executable: renderer, args: [] });
  });

  it('retains Windows packaged sibling resolution in an ASCII path', () => {
    removeFixtureRoot();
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

  it.each([
    ['linux', 'renderer'],
    ['linux', 'page'],
    ['linux', 'companion'],
    ['win32', 'renderer'],
    ['win32', 'page'],
    ['win32', 'companion'],
  ] as const)('rejects a directory in place of the %s %s', (platform, entry) => {
    const { companion, renderer } = packageLayout(platform);
    const path =
      entry === 'renderer'
        ? renderer
        : entry === 'companion'
          ? companion
          : join(application, 'renderer', 'headless-render.html');
    rmSync(path);
    mkdirSync(path);
    expect(resolveWindowsRenderRuntime(moduleUrl)).toBeUndefined();
  });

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

  it('probes Linux x64 without DISPLAY/WAYLAND_DISPLAY using honest software-webgl SwiftShader/llvmpipe flags when WebGL probe succeeds, and rejects unprobed stubs', () => {
    const { renderer } = packageLayout('linux');
    // Unprobed dummy stub without probeWebglHost MUST NOT claim webglAvailable: true
    const unprobedReport = probeHeadlessRenderBackend({
      moduleUrl,
      platform: 'linux',
      arch: 'x64',
      env: {},
    });
    expect(unprobedReport).toMatchObject({
      schemaVersion: 1,
      ok: true,
      backendKind: 'cpu-headless',
      webglAvailable: false,
      cpuFallbackAvailable: true,
      displayServer: 'headless-no-display',
      executable: null,
    });

    // When a valid WebGL probe succeeds on headless Linux without DISPLAY, select SwiftShader/llvmpipe flags
    const probedReport = probeHeadlessRenderBackend({
      moduleUrl,
      platform: 'linux',
      arch: 'x64',
      env: {},
      probeWebglHost: () => ({
        available: true,
        hardware: false,
        renderer: 'ANGLE (Google, SwiftShader)',
        vendor: 'Google Inc.',
      }),
    });
    expect(probedReport).toMatchObject({
      schemaVersion: 1,
      ok: true,
      backendKind: 'software-webgl',
      webglAvailable: true,
      cpuFallbackAvailable: true,
      displayServer: 'headless-no-display',
      platform: 'linux',
      arch: 'x64',
      executable: renderer,
    });
    expect(probedReport.rendererArgs).toContain('--use-angle=swiftshader');
    expect(probedReport.rendererArgs).toContain('--enable-webgl');
    expect(probedReport.rendererArgs).toContain('--enable-unsafe-swiftshader');

    expect(detectHeadlessDisplayServer('linux', { DISPLAY: ':99' })).toBe('x11');
    expect(detectHeadlessDisplayServer('linux', { WAYLAND_DISPLAY: 'wayland-0' })).toBe('wayland');
    expect(buildHeadlessWebglArgs('linux', 'headless-no-display', 'llvmpipe')).toContain(
      '--use-gl=egl',
    );
  });

  it('rejects symlinked packaged binaries and test override executables in resolveWindowsRenderRuntime', () => {
    const { renderer } = packageLayout('win32');
    const outsideExe = join(root, 'outside-exe.exe');
    makeFile(outsideExe);
    rmSync(renderer);
    symlinkSync(outsideExe, renderer);
    expect(resolveWindowsRenderRuntime(moduleUrl)).toBeUndefined();

    const linkedTestExe = join(root, 'linked-test-exe.exe');
    symlinkSync(outsideExe, linkedTestExe);
    vi.stubEnv('JOY_MEDIA_TEST_RENDER_APP', application);
    vi.stubEnv('JOY_MEDIA_TEST_RENDER_ELECTRON', linkedTestExe);
    expect(resolveWindowsRenderRuntime(moduleUrl)).toBeUndefined();
  });

  it('never reports software-webgl or hardware-gpu when renderHeadlessFixtureWithBackend falls back to CPU without renderWebglFixture', () => {
    packageLayout('win32');
    const baseScene = createDefaultEditableSceneDocument('host02-honest-fallback');
    const sceneWithCube = addPrimitiveNodeToScene(baseScene, {
      nodeId: 'cube-1',
      name: 'Honest Cube',
      spec: { kind: 'cube', width: 1.2, height: 1.2, depth: 1.2 },
      translation: [0, 0.5, 0],
    }).scene;

    // WebGL probe passes, NO renderWebglFixture & non-Chromium stub, requireWebgl: false -> MUST downgrade to cpu-headless!
    const fallbackResult = renderHeadlessFixtureWithBackend({
      scene: sceneWithCube,
      width: 32,
      height: 32,
      requireWebgl: false,
      probeOptions: {
        moduleUrl,
        platform: 'win32',
        arch: 'x64',
        env: {},
        probeWebglHost: () => ({
          available: true,
          hardware: true,
          renderer: 'NVIDIA GeForce RTX 5070 Ti',
          vendor: 'NVIDIA',
        }),
      },
    });
    expect(fallbackResult).toMatchObject({
      ok: true,
      width: 32,
      height: 32,
      pixelBytes: 32 * 32 * 4,
      networkRequestsAttempted: 0,
      backend: {
        ok: true,
        backendKind: 'cpu-headless',
        webglAvailable: false,
        executable: null,
      },
    });

    // Same setup with requireWebgl: true -> MUST fail closed with HEADLESS_BACKEND_UNAVAILABLE!
    const requiredResult = renderHeadlessFixtureWithBackend({
      scene: sceneWithCube,
      width: 32,
      height: 32,
      requireWebgl: true,
      probeOptions: {
        moduleUrl,
        platform: 'win32',
        arch: 'x64',
        env: {},
        probeWebglHost: () => ({
          available: true,
          hardware: true,
          renderer: 'NVIDIA GeForce RTX 5070 Ti',
          vendor: 'NVIDIA',
        }),
      },
    });
    expect(requiredResult).toMatchObject({
      ok: false,
      errorCode: 'HEADLESS_BACKEND_UNAVAILABLE',
      networkRequestsAttempted: 0,
      backend: {
        ok: false,
        backendKind: 'unavailable',
        webglAvailable: false,
        errorCode: 'HEADLESS_BACKEND_UNAVAILABLE',
      },
    });

    // allowCpuFallback: false without real WebGL executor -> MUST fail closed!
    const noCpuResult = renderHeadlessFixtureWithBackend({
      scene: sceneWithCube,
      width: 32,
      height: 32,
      requireWebgl: false,
      allowCpuFallback: false,
      probeOptions: {
        moduleUrl,
        platform: 'win32',
        arch: 'x64',
        env: {},
        probeWebglHost: () => ({
          available: true,
          hardware: false,
          renderer: 'ANGLE SwiftShader',
        }),
      },
    });
    expect(noCpuResult).toMatchObject({
      ok: false,
      errorCode: 'HEADLESS_BACKEND_UNAVAILABLE',
      networkRequestsAttempted: 0,
    });
  });

  it('distinguishes hardware-gpu vs software-webgl honestly on Windows/Linux probes and never fakes hardware-gpu', () => {
    const { renderer } = packageLayout('win32');
    const hwReport = probeHeadlessRenderBackend({
      moduleUrl,
      platform: 'win32',
      arch: 'x64',
      env: {},
      probeWebglHost: () => ({
        available: true,
        hardware: true,
        renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 Direct3D11 vs_5_0 ps_5_0)',
        vendor: 'Google Inc. (NVIDIA)',
      }),
    });
    expect(hwReport).toMatchObject({
      ok: true,
      backendKind: 'hardware-gpu',
      webglAvailable: true,
      displayServer: 'windows-desktop',
      executable: renderer,
      gpuRenderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 Direct3D11 vs_5_0 ps_5_0)',
    });

    // Even if a probe falsely sets hardware: true for SwiftShader/llvmpipe, classify as software-webgl
    const { renderer: linuxRenderer } = packageLayout('linux');
    const swSpoofReport = probeHeadlessRenderBackend({
      moduleUrl,
      platform: 'linux',
      arch: 'x64',
      env: { DISPLAY: ':0' },
      probeWebglHost: () => ({
        available: true,
        hardware: true,
        renderer: 'Mesa llvmpipe (LLVM 17.0.6, 256 bits)',
        vendor: 'Mesa',
      }),
    });
    expect(swSpoofReport).toMatchObject({
      ok: true,
      backendKind: 'software-webgl',
      webglAvailable: true,
      displayServer: 'x11',
      executable: linuxRenderer,
    });
  });

  it('uses explicit CPU headless fallback when WebGL host is absent, and fails closed with HEADLESS_BACKEND_UNAVAILABLE when WebGL is required', () => {
    const { renderer } = packageLayout('linux');
    rmSync(renderer);

    const baseScene = createDefaultEditableSceneDocument('host02-scene');
    const sceneWithCube = addPrimitiveNodeToScene(baseScene, {
      nodeId: 'cube-1',
      name: 'Test Cube',
      spec: { kind: 'cube', width: 1.4, height: 1.4, depth: 1.4 },
      translation: [0, 0.5, 0],
    }).scene;

    // WebGL host absent + CPU fallback allowed -> renders real 3D fixture via @joy-media/renderer-headless
    const cpuResult = renderHeadlessFixtureWithBackend({
      scene: sceneWithCube,
      width: 64,
      height: 64,
      requireWebgl: false,
      probeOptions: {
        moduleUrl,
        platform: 'linux',
        arch: 'x64',
        env: {},
      },
    });
    expect(cpuResult.ok).toBe(true);
    expect(cpuResult.backend).toMatchObject({
      ok: true,
      backendKind: 'cpu-headless',
      webglAvailable: false,
      cpuFallbackAvailable: true,
      displayServer: 'headless-no-display',
      executable: null,
    });
    expect(cpuResult.pixelBytes).toBe(64 * 64 * 4);
    expect(cpuResult.pixelSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(cpuResult.networkRequestsAttempted).toBe(0);

    // WebGL required by fixture + WebGL host absent -> fails closed with HEADLESS_BACKEND_UNAVAILABLE
    const unavailableResult = renderHeadlessFixtureWithBackend({
      scene: sceneWithCube,
      width: 64,
      height: 64,
      requireWebgl: true,
      probeOptions: {
        moduleUrl,
        platform: 'linux',
        arch: 'x64',
        env: {},
      },
    });
    expect(unavailableResult).toMatchObject({
      ok: false,
      errorCode: 'HEADLESS_BACKEND_UNAVAILABLE',
      networkRequestsAttempted: 0,
      backend: {
        ok: false,
        backendKind: 'unavailable',
        webglAvailable: false,
        errorCode: 'HEADLESS_BACKEND_UNAVAILABLE',
      },
    });

    // WebGL not required, CPU fallback disabled -> fails closed
    const noFallback = probeHeadlessRenderBackend({
      moduleUrl,
      platform: 'linux',
      arch: 'x64',
      env: {},
      allowCpuFallback: false,
    });
    expect(noFallback).toMatchObject({
      ok: false,
      backendKind: 'unavailable',
      errorCode: 'HEADLESS_BACKEND_UNAVAILABLE',
    });
  });

  it('executes WebGL-backed fixture render when host is present and fails closed or falls back cleanly when probe fails', () => {
    packageLayout('linux');
    const baseScene = createDefaultEditableSceneDocument('host02-webgl-scene');
    const sceneWithCube = addPrimitiveNodeToScene(baseScene, {
      nodeId: 'cube-1',
      name: 'WebGL Cube',
      spec: { kind: 'cube', width: 1.2, height: 1.2, depth: 1.2 },
      translation: [0, 0.5, 0],
    }).scene;

    const webglRender = renderHeadlessFixtureWithBackend({
      scene: sceneWithCube,
      width: 32,
      height: 32,
      requireWebgl: true,
      probeOptions: {
        moduleUrl,
        platform: 'linux',
        arch: 'x64',
        env: {},
        probeWebglHost: () => ({
          available: true,
          hardware: false,
          renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))',
          vendor: 'Google Inc.',
        }),
      },
      renderWebglFixture: () => ({
        width: 32,
        height: 32,
        pixels: new Uint8Array(32 * 32 * 4).fill(255),
      }),
    });
    expect(webglRender).toMatchObject({
      ok: true,
      width: 32,
      height: 32,
      pixelBytes: 32 * 32 * 4,
      networkRequestsAttempted: 0,
      backend: {
        ok: true,
        backendKind: 'software-webgl',
        webglAvailable: true,
        displayServer: 'headless-no-display',
      },
    });
    expect(webglRender.pixelSha256).toMatch(/^[a-f0-9]{64}$/);

    // Probe fails while WebGL required -> fail closed with HEADLESS_BACKEND_UNAVAILABLE
    const probeFailRequired = renderHeadlessFixtureWithBackend({
      scene: sceneWithCube,
      width: 32,
      height: 32,
      requireWebgl: true,
      probeOptions: {
        moduleUrl,
        platform: 'linux',
        arch: 'x64',
        env: {},
        probeWebglHost: () => ({
          available: false,
          reason: 'libgbm1 missing on target host',
        }),
      },
    });
    expect(probeFailRequired).toMatchObject({
      ok: false,
      errorCode: 'HEADLESS_BACKEND_UNAVAILABLE',
      networkRequestsAttempted: 0,
      backend: {
        ok: false,
        backendKind: 'unavailable',
        webglAvailable: false,
        errorCode: 'HEADLESS_BACKEND_UNAVAILABLE',
      },
    });
    expect(probeFailRequired.diagnostic).toContain('libgbm1 missing');
  });

  it.skipIf(!hostIsLinux)(
    'rejects non-executable joy-render-host on Linux and fails closed when WebGL is required',
    () => {
      const { renderer } = packageLayout('linux');
      chmodSync(renderer, 0o644);
      const report = probeHeadlessRenderBackend({
        moduleUrl,
        platform: 'linux',
        arch: 'x64',
        env: {},
        requireWebgl: true,
      });
      expect(report).toMatchObject({
        ok: false,
        backendKind: 'unavailable',
        webglAvailable: false,
        errorCode: 'HEADLESS_BACKEND_UNAVAILABLE',
      });
    },
  );
});
