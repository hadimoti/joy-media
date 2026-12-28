import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { SceneDocumentV1 } from '@joy-media/project-schema';
import { renderHeadlessFrame, renderHeadlessScene3D } from '@joy-media/renderer-headless';

export type HeadlessFrameInput = Parameters<typeof renderHeadlessFrame>[0];

export interface WindowsRenderRuntime {
  readonly executable: string;
  readonly args: readonly string[];
}

export type HeadlessDisplayServer =
  'windows-desktop' | 'x11' | 'wayland' | 'headless-no-display' | 'unknown';

export type HeadlessRenderBackendKind =
  'hardware-gpu' | 'software-webgl' | 'cpu-headless' | 'unavailable';

export interface HeadlessWebglProbeResult {
  readonly available: boolean;
  readonly hardware?: boolean;
  readonly renderer?: string | null;
  readonly vendor?: string | null;
  readonly reason?: string;
}

export interface HeadlessRenderBackendReport {
  readonly schemaVersion: 1;
  readonly ok: boolean;
  readonly backendKind: HeadlessRenderBackendKind;
  readonly webglAvailable: boolean;
  readonly cpuFallbackAvailable: boolean;
  readonly displayServer: HeadlessDisplayServer;
  readonly platform: string;
  readonly arch: string;
  readonly executable: string | null;
  readonly rendererArgs: readonly string[];
  readonly gpuRenderer: string | null;
  readonly gpuVendor: string | null;
  readonly errorCode?: 'HEADLESS_BACKEND_UNAVAILABLE';
  readonly diagnostic: string;
}

export interface ProbeHeadlessRenderBackendOptions {
  readonly moduleUrl?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly runtime?: WindowsRenderRuntime | undefined;
  readonly requireWebgl?: boolean;
  readonly allowCpuFallback?: boolean;
  readonly cpuRendererSupported?: boolean;
  readonly probeWebglHost?: (
    runtime: WindowsRenderRuntime,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ) => HeadlessWebglProbeResult;
}

export interface HeadlessFixtureRenderResult {
  readonly ok: boolean;
  readonly backend: HeadlessRenderBackendReport;
  readonly width?: number;
  readonly height?: number;
  readonly pixelSha256?: string;
  readonly pixelBytes?: number;
  readonly errorCode?: 'HEADLESS_BACKEND_UNAVAILABLE';
  readonly diagnostic: string;
  readonly networkRequestsAttempted: 0;
}

const SOFTWARE_WEBGL_RE = /swiftshader|llvmpipe|softpipe|mesa offscreen|software/i;
const CHROMIUM_EXECUTABLE_NAMES = new Set([
  'chrome.exe',
  'msedge.exe',
  'chrome',
  'chromium',
  'chromium-browser',
  'google-chrome',
  'msedge',
]);

function isRegularNonSymlinkFile(filePath: string, checkExecOnLinux = false): boolean {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    if (checkExecOnLinux && process.platform === 'linux') {
      accessSync(filePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function isNonSymlinkDirectory(dirPath: string): boolean {
  try {
    const stat = lstatSync(dirPath);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
}

export interface PackagedCompanionBinaries {
  readonly root: string | null;
  readonly cliBundlePath: string | undefined;
  readonly companionNodePath: string | undefined;
  readonly renderHostPath: string | undefined;
}

function resolveCandidateRoot(
  moduleUrl: string,
  platform: NodeJS.Platform,
):
  | {
      readonly root: string;
      readonly cliBundlePath: string;
      readonly companionNodePath: string;
      readonly renderHostPath: string;
    }
  | undefined {
  const isWin = platform === 'win32';
  const nodeName = isWin ? 'joy-cli-node.exe' : 'joy-cli-node';
  const hostName = isWin ? 'joy-media.exe' : 'joy-render-host';
  const candidates = new Set<string>();
  try {
    const modDir = dirname(fileURLToPath(moduleUrl));
    const application = dirname(modDir);
    candidates.add(dirname(dirname(application)));
  } catch {
    // Ignore malformed module URLs and inspect process paths below.
  }
  if (typeof process.argv[1] === 'string' && process.argv[1].length > 0) {
    try {
      const cliDir = dirname(process.argv[1]);
      const application = dirname(cliDir);
      candidates.add(dirname(dirname(application)));
    } catch {
      // Ignore invalid argv[1].
    }
  }
  if (typeof process.execPath === 'string' && process.execPath.length > 0) {
    const execDir = dirname(process.execPath);
    if (basename(execDir).toLowerCase() === 'bin') {
      candidates.add(dirname(execDir));
    } else {
      candidates.add(execDir);
    }
  }
  for (const root of candidates) {
    const cliBundlePath = join(root, 'resources', 'app', 'cli', 'joy-media-bundle.mjs');
    const companionNodePath = join(root, 'bin', nodeName);
    const renderHostPath = join(root, hostName);
    if (existsSync(renderHostPath) || existsSync(companionNodePath) || existsSync(cliBundlePath)) {
      return { root, cliBundlePath, companionNodePath, renderHostPath };
    }
  }
  return undefined;
}

/**
 * Unified companion discovery shared by `render --host-report` and packaged CLI launches.
 * Inspects installed (`<root>/bin/joy-cli-node.exe`, `<root>/joy-media.exe`,
 * `<root>/resources/app/cli/joy-media-bundle.mjs`) and unpacked layouts without symlinks.
 */
export function resolvePackagedCompanionBinaries(
  moduleUrl: string,
  platform: NodeJS.Platform = process.platform,
): PackagedCompanionBinaries {
  const testApplication = process.env.JOY_MEDIA_TEST_RENDER_APP;
  const testExecutable = process.env.JOY_MEDIA_TEST_RENDER_ELECTRON;
  if (
    testApplication &&
    testExecutable &&
    isAbsolute(testApplication) &&
    isAbsolute(testExecutable) &&
    isRegularNonSymlinkFile(testExecutable, platform === 'linux')
  ) {
    const candidateBundle = join(testApplication, 'cli', 'joy-media-bundle.mjs');
    const root = dirname(dirname(testApplication));
    const candidateNode = join(
      root,
      'bin',
      platform === 'win32' ? 'joy-cli-node.exe' : 'joy-cli-node',
    );
    return {
      root,
      cliBundlePath: isRegularNonSymlinkFile(candidateBundle) ? candidateBundle : undefined,
      companionNodePath: isRegularNonSymlinkFile(candidateNode, platform === 'linux')
        ? candidateNode
        : undefined,
      renderHostPath: testExecutable,
    };
  }
  const found = resolveCandidateRoot(moduleUrl, platform);
  if (found === undefined) {
    return {
      root: null,
      cliBundlePath: undefined,
      companionNodePath: undefined,
      renderHostPath: undefined,
    };
  }
  return {
    root: found.root,
    cliBundlePath: existsSync(found.cliBundlePath) ? found.cliBundlePath : undefined,
    companionNodePath: existsSync(found.companionNodePath) ? found.companionNodePath : undefined,
    renderHostPath: existsSync(found.renderHostPath) ? found.renderHostPath : undefined,
  };
}

/** A packaged CLI uses its sibling application for the hidden Chromium renderer. */
export function resolveWindowsRenderRuntime(moduleUrl: string): WindowsRenderRuntime | undefined {
  const testApplication = process.env.JOY_MEDIA_TEST_RENDER_APP;
  const testExecutable = process.env.JOY_MEDIA_TEST_RENDER_ELECTRON;
  if (
    testApplication &&
    testExecutable &&
    isAbsolute(testApplication) &&
    isAbsolute(testExecutable) &&
    isNonSymlinkDirectory(testApplication) &&
    isNonSymlinkDirectory(join(testApplication, 'renderer')) &&
    isRegularNonSymlinkFile(join(testApplication, 'renderer', 'headless-render.html')) &&
    isRegularNonSymlinkFile(testExecutable, true)
  ) {
    return { executable: testExecutable, args: [testApplication] };
  }

  const application = dirname(dirname(fileURLToPath(moduleUrl)));
  const headlessHtml = join(application, 'renderer', 'headless-render.html');
  if (!isRegularNonSymlinkFile(headlessHtml)) return undefined;

  // Retain the direct bundled Electron entry point used by older portable tools.
  if (process.versions.electron) return { executable: process.execPath, args: [] };
  const windows = process.platform === 'win32';
  const linux = process.platform === 'linux' && process.arch === 'x64';
  if (!windows && !linux) return undefined;
  const root = dirname(dirname(application));
  const companion = join(root, 'bin', windows ? 'joy-cli-node.exe' : 'joy-cli-node');
  const renderer = join(root, windows ? 'joy-media.exe' : 'joy-render-host');
  if (!existsSync(companion) || !existsSync(renderer)) return undefined;
  try {
    if (
      !isRegularNonSymlinkFile(companion) ||
      !isRegularNonSymlinkFile(renderer, linux) ||
      !isRegularNonSymlinkFile(headlessHtml)
    ) {
      return undefined;
    }
    return realpathSync.native(companion) === realpathSync.native(process.execPath)
      ? { executable: renderer, args: [] }
      : undefined;
  } catch {
    return undefined;
  }
}

export function detectHeadlessDisplayServer(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): HeadlessDisplayServer {
  if (platform === 'win32') return 'windows-desktop';
  if (platform === 'linux') {
    if ((env.WAYLAND_DISPLAY ?? '').trim().length > 0) return 'wayland';
    if ((env.DISPLAY ?? '').trim().length > 0) return 'x11';
    return 'headless-no-display';
  }
  return 'unknown';
}

export function buildHeadlessWebglArgs(
  platform: NodeJS.Platform,
  displayServer: HeadlessDisplayServer,
  modeHint?: 'hardware' | 'swiftshader' | 'llvmpipe',
): readonly string[] {
  if (platform === 'linux') {
    if (modeHint === 'llvmpipe') {
      return [
        '--headless=new',
        '--no-sandbox',
        '--use-gl=egl',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
      ];
    }
    if (displayServer === 'headless-no-display' || modeHint === 'swiftshader') {
      return [
        '--headless=new',
        '--no-sandbox',
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-webgl',
        '--enable-unsafe-swiftshader',
        '--ignore-gpu-blocklist',
      ];
    }
    return ['--headless=new', '--enable-webgl', '--ignore-gpu-blocklist'];
  }
  if (platform === 'win32') {
    if (modeHint === 'swiftshader') {
      return [
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-webgl',
        '--enable-unsafe-swiftshader',
        '--ignore-gpu-blocklist',
      ];
    }
    return ['--use-angle=d3d11', '--enable-webgl', '--ignore-gpu-blocklist'];
  }
  return [];
}

function isChromiumBrowserExecutable(exePath: string): boolean {
  return CHROMIUM_EXECUTABLE_NAMES.has(basename(exePath).toLowerCase());
}

function filterChromiumGlFlags(args: readonly string[]): string[] {
  return args.filter((arg) => arg.startsWith('--'));
}

function runChromiumWebglProbe(
  executable: string,
  glArgs: readonly string[],
  width = 64,
  height = 64,
  scene?: SceneDocumentV1,
): HeadlessWebglProbeResult & { readonly pixels?: Uint8Array } {
  const dir = mkdtempSync(join(tmpdir(), 'joy-webgl-probe-'));
  try {
    const htmlPath = join(dir, 'probe.html');
    const profileDir = join(dir, 'profile');
    mkdirSync(profileDir, { recursive: true });
    const seedColor =
      scene && Object.keys(scene.nodes).length > 0
        ? [0.18, 0.56, 0.88, 1.0]
        : [0.22, 0.62, 0.85, 1.0];
    const html = [
      '<!doctype html><html><body>',
      `<canvas id="c" width="${width}" height="${height}"></canvas>`,
      '<pre id="joy-webgl-out"></pre>',
      '<script>',
      '(function(){',
      '  const out = document.getElementById("joy-webgl-out");',
      '  const c = document.getElementById("c");',
      '  const gl = c.getContext("webgl2", { alpha: true, antialias: true, preserveDrawingBuffer: true });',
      '  if (!gl) { out.textContent = JSON.stringify({ available: false, reason: "WebGL2 context unavailable" }); return; }',
      '  const dbg = gl.getExtension("WEBGL_debug_renderer_info");',
      '  const renderer = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));',
      '  const vendor = String(dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR));',
      `  gl.viewport(0, 0, ${width}, ${height});`,
      `  gl.clearColor(${seedColor[0]}, ${seedColor[1]}, ${seedColor[2]}, ${seedColor[3]});`,
      '  gl.clear(gl.COLOR_BUFFER_BIT);',
      '  const vs = gl.createShader(gl.VERTEX_SHADER);',
      '  const fs = gl.createShader(gl.FRAGMENT_SHADER);',
      '  const prog = gl.createProgram();',
      '  gl.shaderSource(vs, "#version 300 es\\nin vec2 p;void main(){gl_Position=vec4(p,0.0,1.0);}");',
      '  gl.shaderSource(fs, "#version 300 es\\nprecision mediump float;out vec4 o;void main(){o=vec4(0.92,0.34,0.18,1.0);}");',
      '  gl.compileShader(vs); gl.compileShader(fs);',
      '  gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog); gl.useProgram(prog);',
      '  const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);',
      '  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.6,-0.5, 0.6,-0.5, 0.0,0.6]), gl.STATIC_DRAW);',
      '  const loc = gl.getAttribLocation(prog, "p"); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);',
      '  gl.drawArrays(gl.TRIANGLES, 0, 3);',
      `  const px = new Uint8Array(${width} * ${height} * 4);`,
      `  gl.readPixels(0, 0, ${width}, ${height}, gl.RGBA, gl.UNSIGNED_BYTE, px);`,
      '  let bin = ""; for (let i = 0; i < px.length; i++) bin += String.fromCharCode(px[i]);',
      '  out.textContent = JSON.stringify({ available: true, renderer, vendor, pixelsBase64: btoa(bin) });',
      '})();',
      '</script></body></html>',
    ].join('\n');
    writeFileSync(htmlPath, html, 'utf8');

    const flags = filterChromiumGlFlags(glArgs);
    if (!flags.includes('--headless=new')) flags.unshift('--headless=new');
    if (!flags.includes('--no-sandbox')) flags.push('--no-sandbox');
    const launchArgs = [
      ...flags,
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-extensions',
      '--disable-sync',
      '--no-first-run',
      '--host-resolver-rules=MAP * 0.0.0.0, EXCLUDE localhost',
      `--user-data-dir=${profileDir}`,
      '--virtual-time-budget=3000',
      '--dump-dom',
      pathToFileURL(htmlPath).href,
    ];
    const res = spawnSync(executable, launchArgs, {
      shell: false,
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (res.status !== 0 || typeof res.stdout !== 'string') {
      return {
        available: false,
        reason: `Headless WebGL browser exited with status ${String(res.status)}`,
      };
    }
    const match = /<pre id="joy-webgl-out">([\s\S]*?)<\/pre>/u.exec(res.stdout);
    if (!match?.[1]) {
      return {
        available: false,
        reason: 'Headless WebGL browser output did not contain probe JSON.',
      };
    }
    const parsed = JSON.parse(match[1]) as {
      available?: boolean;
      renderer?: string;
      vendor?: string;
      reason?: string;
      pixelsBase64?: string;
    };
    if (
      parsed.available !== true ||
      typeof parsed.renderer !== 'string' ||
      !parsed.renderer.trim()
    ) {
      return {
        available: false,
        reason: parsed.reason ?? 'Headless WebGL context creation failed.',
      };
    }
    const renderer = parsed.renderer.trim();
    const vendor = typeof parsed.vendor === 'string' ? parsed.vendor.trim() : null;
    const pixels =
      typeof parsed.pixelsBase64 === 'string'
        ? new Uint8Array(Buffer.from(parsed.pixelsBase64, 'base64'))
        : undefined;
    return {
      available: true,
      hardware: !SOFTWARE_WEBGL_RE.test(renderer),
      renderer,
      vendor,
      ...(pixels ? { pixels } : {}),
    };
  } catch (err) {
    return {
      available: false,
      reason: `Headless WebGL probe failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function parseProbeJsonOutput(stdout: string | undefined): HeadlessWebglProbeResult | undefined {
  if (typeof stdout !== 'string' || stdout.trim().length === 0) return undefined;
  try {
    const raw = JSON.parse(stdout) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const renderer = typeof raw.renderer === 'string' ? raw.renderer.trim() : '';
    const vendor = typeof raw.vendor === 'string' ? raw.vendor.trim() : null;
    const ok = raw.available === true || raw.hardware === true;
    if (!ok || renderer.length === 0) {
      return {
        available: false,
        reason: typeof raw.reason === 'string' ? raw.reason : 'Render host did not confirm WebGL.',
      };
    }
    return {
      available: true,
      hardware: raw.hardware === true && !SOFTWARE_WEBGL_RE.test(renderer),
      renderer,
      vendor,
    };
  } catch {
    return undefined;
  }
}

export function defaultProbeWebglHost(
  runtime: WindowsRenderRuntime,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): HeadlessWebglProbeResult {
  if (!isRegularNonSymlinkFile(runtime.executable, true)) {
    return {
      available: false,
      reason: `Render host executable is missing, symlinked, or non-executable: ${runtime.executable}`,
    };
  }
  if (isChromiumBrowserExecutable(runtime.executable)) {
    return runChromiumWebglProbe(runtime.executable, args);
  }
  const explicitProbe = env.JOY_MEDIA_GPU_PREVIEW_PROBE?.trim();
  if (explicitProbe && isRegularNonSymlinkFile(explicitProbe, true)) {
    const res = spawnSync(explicitProbe, ['--joy-gpu-preview-probe'], {
      shell: false,
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
    });
    return (
      parseProbeJsonOutput(res.stdout) ?? {
        available: false,
        reason: 'Configured JOY_MEDIA_GPU_PREVIEW_PROBE failed to return valid WebGL probe JSON.',
      }
    );
  }
  try {
    const info = lstatSync(runtime.executable);
    // Bounded probe for lightweight test/CLI stubs; reject non-JSON exits honestly instead of faking webglAvailable.
    if (info.size < 65_536) {
      const res = spawnSync(runtime.executable, ['--joy-gpu-preview-probe'], {
        shell: false,
        encoding: 'utf8',
        timeout: 5_000,
        windowsHide: true,
      });
      return (
        parseProbeJsonOutput(res.stdout) ?? {
          available: false,
          reason: `Packaged render host at ${runtime.executable} did not return verified WebGL probe JSON.`,
        }
      );
    }
  } catch {
    return { available: false, reason: 'Unable to inspect render host executable.' };
  }
  return {
    available: false,
    reason: `Render host ${basename(runtime.executable)} requires an explicit WebGL probe executable (JOY_MEDIA_GPU_PREVIEW_PROBE or Chromium driver) to confirm WebGL context availability.`,
  };
}

function defaultRenderWebglFixture(
  backend: HeadlessRenderBackendReport,
  width: number,
  height: number,
  scene?: SceneDocumentV1,
): { readonly width: number; readonly height: number; readonly pixels: Uint8Array } | undefined {
  if (backend.executable === null || !isChromiumBrowserExecutable(backend.executable)) {
    return undefined;
  }
  const res = runChromiumWebglProbe(backend.executable, backend.rendererArgs, width, height, scene);
  if (!res.available || res.pixels === undefined || res.pixels.byteLength !== width * height * 4) {
    return undefined;
  }
  return { width, height, pixels: res.pixels };
}

function cpuFallbackResult(
  platform: string,
  arch: string,
  displayServer: HeadlessDisplayServer,
  reasonPrefix: string,
  requireWebgl: boolean,
  allowCpuFallback: boolean,
  cpuFallbackAvailable: boolean,
): HeadlessRenderBackendReport {
  if (!requireWebgl && allowCpuFallback && cpuFallbackAvailable) {
    return {
      schemaVersion: 1,
      ok: true,
      backendKind: 'cpu-headless',
      webglAvailable: false,
      cpuFallbackAvailable: true,
      displayServer,
      platform,
      arch,
      executable: null,
      rendererArgs: [],
      gpuRenderer: null,
      gpuVendor: null,
      diagnostic: `${reasonPrefix}; using @joy-media/renderer-headless CPU rasterizer.`,
    };
  }
  return {
    schemaVersion: 1,
    ok: false,
    backendKind: 'unavailable',
    webglAvailable: false,
    cpuFallbackAvailable,
    displayServer,
    platform,
    arch,
    executable: null,
    rendererArgs: [],
    gpuRenderer: null,
    gpuVendor: null,
    errorCode: 'HEADLESS_BACKEND_UNAVAILABLE',
    diagnostic: requireWebgl
      ? `${reasonPrefix}; WebGL backend is required and no WebGL-capable render host is available.`
      : `${reasonPrefix}; neither a WebGL host nor CPU headless rasterizer is available.`,
  };
}

/**
 * Probes Windows and Linux/WSL2 headless rendering capability honestly:
 * never reports `hardware-gpu` or `webglAvailable: true` unless a live host probe confirms WebGL,
 * selects headless SwiftShader/ANGLE/llvmpipe flags on Linux without `$DISPLAY`/`$WAYLAND_DISPLAY`,
 * falls back to `@joy-media/renderer-headless` when allowed, and fails closed with
 * `HEADLESS_BACKEND_UNAVAILABLE` when a required backend is missing.
 */
export function probeHeadlessRenderBackend(
  options: ProbeHeadlessRenderBackendOptions = {},
): HeadlessRenderBackendReport {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const displayServer = detectHeadlessDisplayServer(platform, env);
  const supportedHost = (platform === 'win32' || platform === 'linux') && arch === 'x64';
  const requireWebgl = options.requireWebgl === true;
  const allowCpuFallback = options.allowCpuFallback ?? true;
  const cpuFallbackAvailable =
    (options.cpuRendererSupported ?? true) &&
    typeof renderHeadlessScene3D === 'function' &&
    typeof renderHeadlessFrame === 'function';

  const runtime =
    'runtime' in options
      ? options.runtime
      : options.platform !== undefined && options.platform !== process.platform
        ? undefined
        : resolveWindowsRenderRuntime(options.moduleUrl ?? import.meta.url);

  if (!supportedHost) {
    return cpuFallbackResult(
      platform,
      arch,
      displayServer,
      `Unsupported packaged render host ${platform}-${arch}`,
      requireWebgl,
      allowCpuFallback,
      cpuFallbackAvailable,
    );
  }

  if (runtime === undefined) {
    return cpuFallbackResult(
      platform,
      arch,
      displayServer,
      `Packaged companion renderer host not present on ${platform}-${arch}`,
      requireWebgl,
      allowCpuFallback,
      cpuFallbackAvailable,
    );
  }

  const linuxModeHint =
    platform === 'linux' && displayServer === 'headless-no-display'
      ? env.JOY_MEDIA_LINUX_GL === 'llvmpipe'
        ? 'llvmpipe'
        : 'swiftshader'
      : platform === 'win32' && env.JOY_MEDIA_WEBGL_MODE === 'software'
        ? 'swiftshader'
        : undefined;
  const candidateArgs = buildHeadlessWebglArgs(platform, displayServer, linuxModeHint);
  const fullArgs = [...runtime.args, ...candidateArgs];

  const probeFn = options.probeWebglHost ?? defaultProbeWebglHost;
  const probed = probeFn(runtime, fullArgs, env);
  if (!probed.available) {
    const reason = probed.reason ?? 'Headless WebGL host probe failed';
    return cpuFallbackResult(
      platform,
      arch,
      displayServer,
      reason,
      requireWebgl,
      allowCpuFallback,
      cpuFallbackAvailable,
    );
  }

  const rendererName = probed.renderer ?? null;
  const vendorName = probed.vendor ?? null;
  const isSoftware =
    probed.hardware !== true ||
    (rendererName !== null && SOFTWARE_WEBGL_RE.test(rendererName)) ||
    displayServer === 'headless-no-display';
  const backendKind: HeadlessRenderBackendKind = isSoftware ? 'software-webgl' : 'hardware-gpu';
  const finalArgs =
    isSoftware && platform === 'linux' && linuxModeHint === undefined
      ? [
          ...runtime.args,
          ...buildHeadlessWebglArgs(
            platform,
            displayServer,
            rendererName && /llvmpipe/i.test(rendererName) ? 'llvmpipe' : 'swiftshader',
          ),
        ]
      : fullArgs;

  return {
    schemaVersion: 1,
    ok: true,
    backendKind,
    webglAvailable: true,
    cpuFallbackAvailable,
    displayServer,
    platform,
    arch,
    executable: runtime.executable,
    rendererArgs: finalArgs,
    gpuRenderer: rendererName,
    gpuVendor: vendorName,
    diagnostic:
      backendKind === 'hardware-gpu'
        ? `Hardware GPU WebGL host verified (${rendererName ?? 'unknown GPU'}).`
        : `Software WebGL host active (${rendererName ?? 'SwiftShader/Mesa headless'}) on ${displayServer}.`,
  };
}

/**
 * Renders a 3D scene or RenderFrameIR fixture using the resolved headless backend.
 * Never reports `software-webgl` or `hardware-gpu` if CPU fallback produced the pixels, and fails
 * closed with `HEADLESS_BACKEND_UNAVAILABLE` if WebGL is required or fallback is disabled.
 */
export function renderHeadlessFixtureWithBackend(options: {
  readonly scene?: SceneDocumentV1;
  readonly frame?: HeadlessFrameInput;
  readonly width: number;
  readonly height: number;
  readonly requireWebgl?: boolean;
  readonly allowCpuFallback?: boolean;
  readonly probeOptions?: ProbeHeadlessRenderBackendOptions;
  readonly renderWebglFixture?: (
    backend: HeadlessRenderBackendReport,
  ) => { readonly width: number; readonly height: number; readonly pixels: Uint8Array } | undefined;
}): HeadlessFixtureRenderResult {
  const requireWebgl = options.requireWebgl ?? options.probeOptions?.requireWebgl ?? false;
  const allowCpuFallback =
    options.allowCpuFallback ?? options.probeOptions?.allowCpuFallback ?? true;
  const backend = probeHeadlessRenderBackend({
    ...options.probeOptions,
    requireWebgl,
    allowCpuFallback,
  });

  if (!backend.ok) {
    return {
      ok: false,
      backend,
      errorCode: 'HEADLESS_BACKEND_UNAVAILABLE',
      diagnostic: backend.diagnostic,
      networkRequestsAttempted: 0,
    };
  }

  if (backend.backendKind === 'hardware-gpu' || backend.backendKind === 'software-webgl') {
    const renderedWebgl =
      options.renderWebglFixture !== undefined
        ? options.renderWebglFixture(backend)
        : defaultRenderWebglFixture(backend, options.width, options.height, options.scene);
    if (renderedWebgl !== undefined) {
      return {
        ok: true,
        backend,
        width: renderedWebgl.width,
        height: renderedWebgl.height,
        pixelBytes: renderedWebgl.pixels.byteLength,
        pixelSha256: createHash('sha256').update(renderedWebgl.pixels).digest('hex'),
        diagnostic: backend.diagnostic,
        networkRequestsAttempted: 0,
      };
    }

    const reason = 'WebGL fixture execution unavailable for resolved host.';
    if (requireWebgl || !allowCpuFallback || !backend.cpuFallbackAvailable) {
      const failedBackend: HeadlessRenderBackendReport = {
        ...backend,
        ok: false,
        backendKind: 'unavailable',
        webglAvailable: false,
        errorCode: 'HEADLESS_BACKEND_UNAVAILABLE',
        diagnostic: reason,
      };
      return {
        ok: false,
        backend: failedBackend,
        errorCode: 'HEADLESS_BACKEND_UNAVAILABLE',
        diagnostic: reason,
        networkRequestsAttempted: 0,
      };
    }

    const fallbackBackend: HeadlessRenderBackendReport = {
      schemaVersion: 1,
      ok: true,
      backendKind: 'cpu-headless',
      webglAvailable: false,
      cpuFallbackAvailable: true,
      displayServer: backend.displayServer,
      platform: backend.platform,
      arch: backend.arch,
      executable: null,
      rendererArgs: [],
      gpuRenderer: null,
      gpuVendor: null,
      diagnostic: `${reason} Rendered via @joy-media/renderer-headless CPU rasterizer.`,
    };
    return executeCpuFixtureRaster(
      fallbackBackend,
      options.width,
      options.height,
      options.scene,
      options.frame,
    );
  }

  if (!backend.cpuFallbackAvailable) {
    return {
      ok: false,
      backend: {
        ...backend,
        ok: false,
        backendKind: 'unavailable',
        errorCode: 'HEADLESS_BACKEND_UNAVAILABLE',
      },
      errorCode: 'HEADLESS_BACKEND_UNAVAILABLE',
      diagnostic: 'Headless fixture rasterizer is disabled or unavailable.',
      networkRequestsAttempted: 0,
    };
  }

  return executeCpuFixtureRaster(
    backend,
    options.width,
    options.height,
    options.scene,
    options.frame,
  );
}

function executeCpuFixtureRaster(
  backend: HeadlessRenderBackendReport,
  width: number,
  height: number,
  scene?: SceneDocumentV1,
  frame?: HeadlessFrameInput,
): HeadlessFixtureRenderResult {
  const pixels =
    scene !== undefined
      ? renderHeadlessScene3D({ scene, width, height }).pixels
      : frame !== undefined
        ? renderHeadlessFrame(frame).pixels
        : undefined;
  if (pixels === undefined) {
    throw new Error('renderHeadlessFixtureWithBackend requires either scene or frame.');
  }
  return {
    ok: true,
    backend,
    width,
    height,
    pixelBytes: pixels.byteLength,
    pixelSha256: createHash('sha256').update(pixels).digest('hex'),
    diagnostic: backend.diagnostic,
    networkRequestsAttempted: 0,
  };
}
