import { spawn, type ChildProcess } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { stopTree } from './acp/vendor/openfilm/agents.js';
import type {
  LiveHeadlessRenderInput,
  LiveHeadlessRenderResult,
} from './acp/joy-live-mcp-bridge.js';
import { HEADLESS_RENDER_ARGUMENT } from './headless-render.js';
import {
  createWindowsRenderLifeline,
  type WindowsRenderLifelineServer,
} from './windows-render-lifeline.js';

export const LIVE_RENDER_TIMEOUT_MS = 10 * 60_000;

export interface LiveRenderPresetConfig {
  readonly preset: 'custom';
  readonly crf: number;
  readonly videoBitrate?: number | undefined;
}

export function resolveLiveRenderPreset(
  profile: 'encode' | 'master' | 'draft',
): LiveRenderPresetConfig {
  if (profile === 'draft') {
    return { preset: 'custom', crf: 28, videoBitrate: 2_500_000 };
  }
  if (profile === 'master') {
    return { preset: 'custom', crf: 16 };
  }
  return { preset: 'custom', crf: 20 };
}

function isPathInsideOrEqual(candidate: string, ancestor: string): boolean {
  const normCandidate =
    process.platform === 'win32' ? resolve(candidate).toLowerCase() : resolve(candidate);
  const normAncestor =
    process.platform === 'win32' ? resolve(ancestor).toLowerCase() : resolve(ancestor);
  const rel = relative(normAncestor, normCandidate);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

/**
 * Validates a `joy_render` destination path fail-closed before spawning any renderer:
 * - Must be an absolute `.mp4` path with no NUL bytes or `..` traversal segments.
 * - Must NOT equal or reside inside the project's `.joyproj` folder (case-insensitive on Windows).
 * - Must NOT target an existing symlink or non-regular file (checked via `lstatSync`).
 * - Creates missing parent directories safely (after verifying the destination is outside `.joyproj`).
 */
export function validateAndPrepareLiveRenderOutputPath(
  rawOutputPath: string,
  folderRoot: string,
): string {
  const trimmed = rawOutputPath.trim();
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
    throw new Error('joy_render requires an absolute outputPath ending in .mp4.');
  }
  if (trimmed.split(/[\\/]+/u).includes('..')) {
    throw new Error('joy_render outputPath must not contain ".." path traversal segments.');
  }
  const outputPath = resolve(trimmed);
  if (extname(outputPath).toLowerCase() !== '.mp4') {
    throw new Error('joy_render outputPath must end in ".mp4".');
  }
  const canonicalFolderRoot = existsSync(folderRoot)
    ? realpathSync(folderRoot)
    : resolve(folderRoot);
  if (
    isPathInsideOrEqual(outputPath, folderRoot) ||
    isPathInsideOrEqual(outputPath, canonicalFolderRoot)
  ) {
    throw new Error('joy_render outputPath must be outside the .joyproj project folder.');
  }
  if (existsSync(outputPath)) {
    const st = lstatSync(outputPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error('joy_render refuses to overwrite symlinks or non-regular files.');
    }
  }
  const parentDir = dirname(outputPath);
  mkdirSync(parentDir, { recursive: true });
  const canonicalParent = realpathSync(parentDir);
  if (
    isPathInsideOrEqual(canonicalParent, folderRoot) ||
    isPathInsideOrEqual(canonicalParent, canonicalFolderRoot)
  ) {
    throw new Error('joy_render output directory resolves inside the .joyproj project folder.');
  }
  return outputPath;
}

export interface LiveNativeHeadlessRenderDeps {
  readonly databasePath: string;
  readonly readHead: (projectId: string) => Promise<
    | {
        readonly projectId: string;
        readonly revision: string;
        readonly bundle: unknown;
      }
    | undefined
  >;
  readonly resolveElectronLaunch: () => {
    readonly command: string;
    readonly prefixArgs: readonly string[];
  };
  readonly tempRoot?: string | undefined;
  readonly timeoutMs?: number | undefined;
  /** Optional custom process spawner (used in unit tests to verify exact request.json & lifecycle). */
  readonly spawnProcess?:
    | ((
        command: string,
        args: readonly string[],
        options: {
          readonly cwd: string;
          readonly env: NodeJS.ProcessEnv;
          readonly windowsHide: boolean;
          readonly stdio: ['pipe' | 'ignore', 'ignore', 'ignore'];
        },
      ) => ChildProcess)
    | undefined;
}

/**
 * Renders an already-open Desktop `.joyproj` via Desktop's own native sandboxed Chromium
 * offscreen renderer (`headless-render.ts` `liveSnapshot` mode) so rendering never contends
 * with Desktop's active `.anchor.sqlite` write lease (`PROJECT_FOLDER_BUSY`).
 */
export async function executeNativeLiveHeadlessRender(
  input: LiveHeadlessRenderInput,
  deps: LiveNativeHeadlessRenderDeps,
): Promise<LiveHeadlessRenderResult> {
  const outputPath = validateAndPrepareLiveRenderOutputPath(input.outputPath, input.folderRoot);
  const head = await deps.readHead(input.projectId);
  if (!head || !head.bundle) {
    throw new Error(`Project "${input.projectId}" has no committed head to render.`);
  }

  const stageBase = deps.tempRoot ?? tmpdir();
  mkdirSync(stageBase, { recursive: true });
  const stageDir = mkdtempSync(join(stageBase, 'joy-live-render-'));
  const headPath = join(stageDir, 'live-head.json');
  const requestPath = join(stageDir, 'request.json');
  const resultPath = join(stageDir, 'result.json');
  const encodedPath = join(stageDir, 'encoded.mp4');

  const presetConfig = resolveLiveRenderPreset(input.profile);
  const assetsDir = resolve(join(input.folderRoot, 'assets'));
  mkdirSync(assetsDir, { recursive: true });

  const renderRequest = {
    version: 1,
    kind: 'render',
    databasePath: resolve(deps.databasePath),
    projectId: input.projectId,
    expectedRevision: head.revision,
    preset: presetConfig.preset,
    crf: presetConfig.crf,
    ...(presetConfig.videoBitrate !== undefined ? { videoBitrate: presetConfig.videoBitrate } : {}),
    ...(input.width !== undefined ? { width: input.width } : {}),
    ...(input.height !== undefined ? { height: input.height } : {}),
    ...(input.fps !== undefined ? { fps: input.fps } : {}),
    durationMode: 'active',
    liveSnapshot: {
      headPath,
      assetsDir,
    },
  };

  writeFileSync(
    headPath,
    JSON.stringify({
      projectId: input.projectId,
      revision: head.revision,
      bundle: head.bundle,
    }),
    'utf8',
  );
  writeFileSync(requestPath, JSON.stringify(renderRequest), 'utf8');

  const { command, prefixArgs } = deps.resolveElectronLaunch();
  const useWindowsLifeline = process.platform === 'win32';
  let lifeline: WindowsRenderLifelineServer | undefined;
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production' };
  delete env['ELECTRON_RUN_AS_NODE'];

  const timeoutMs = deps.timeoutMs ?? LIVE_RENDER_TIMEOUT_MS;
  let activeChild: ChildProcess | undefined;
  let childClosedPromise: Promise<void> | undefined;

  try {
    if (useWindowsLifeline) {
      lifeline = await createWindowsRenderLifeline(stageDir);
    }
    const spawnArgs = [
      ...prefixArgs,
      `${HEADLESS_RENDER_ARGUMENT}${requestPath}`,
      useWindowsLifeline ? '--joy-media-parent-socket' : '--joy-media-parent-pipe',
    ];
    await new Promise<void>((resolveChild, rejectChild) => {
      if (input.signal.aborted) {
        rejectChild(new Error('joy_render was cancelled.'));
        return;
      }
      const child = (deps.spawnProcess ?? spawn)(command, spawnArgs, {
        cwd: tmpdir(),
        env,
        windowsHide: true,
        stdio: [useWindowsLifeline ? 'ignore' : 'pipe', 'ignore', 'ignore'],
      });
      activeChild = child;
      if (lifeline !== undefined && typeof child.pid === 'number' && child.pid > 0) {
        lifeline.setChildPid(child.pid);
      }
      childClosedPromise = new Promise<void>((resolveClose) => {
        child.once('close', () => resolveClose());
        child.once('error', () => resolveClose());
      });
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.signal.removeEventListener('abort', onAbort);
        if (err) rejectChild(err);
        else resolveChild();
      };
      const onAbort = () => {
        lifeline?.disconnect();
        stopTree(child);
        finish(new Error('joy_render was cancelled.'));
      };
      const timer = setTimeout(() => {
        lifeline?.disconnect();
        stopTree(child);
        finish(new Error(`joy_render timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        (timer as { unref: () => void }).unref();
      }
      input.signal.addEventListener('abort', onAbort, { once: true });
      child.on('error', (err) => finish(err));
      child.on('close', (code) => {
        if (code !== 0) {
          let detail = `joy_render offscreen renderer exited with code ${String(code)}.`;
          if (existsSync(resultPath)) {
            try {
              const errReceipt = JSON.parse(readFileSync(resultPath, 'utf8')) as Record<
                string,
                unknown
              >;
              if (typeof errReceipt['message'] === 'string' && errReceipt['message'].length > 0) {
                detail = errReceipt['message'];
              }
            } catch {
              /* retain exit code detail */
            }
          }
          finish(new Error(detail));
          return;
        }
        finish();
      });
    });

    if (!existsSync(resultPath)) {
      throw new Error('joy_render finished without producing a render receipt.');
    }
    const receipt = JSON.parse(readFileSync(resultPath, 'utf8')) as Record<string, unknown>;
    if (receipt['kind'] !== 'encoded' || !existsSync(encodedPath)) {
      const msg =
        typeof receipt['message'] === 'string'
          ? receipt['message']
          : `joy_render failed (${String(receipt['kind'] ?? 'unknown')}).`;
      throw new Error(msg);
    }

    const tempOutPath = `${outputPath}.joy-render-${process.pid}-${Date.now()}.tmp`;
    try {
      copyFileSync(encodedPath, tempOutPath);
      renameSync(tempOutPath, outputPath);
    } catch (copyErr) {
      rmSync(tempOutPath, { force: true });
      throw copyErr;
    }

    const verification =
      receipt['verification'] && typeof receipt['verification'] === 'object'
        ? (receipt['verification'] as Record<string, unknown>)
        : {};
    const fileBytes = statSync(outputPath).size;
    return {
      outputPath,
      durationSec:
        typeof verification['durationSeconds'] === 'number'
          ? verification['durationSeconds']
          : typeof verification['durationUs'] === 'number'
            ? verification['durationUs'] / 1_000_000
            : 0,
      bytes: typeof receipt['bytes'] === 'number' ? receipt['bytes'] : fileBytes,
      width:
        typeof verification['width'] === 'number' ? verification['width'] : (input.width ?? 1080),
      height:
        typeof verification['height'] === 'number'
          ? verification['height']
          : (input.height ?? 1920),
      fps:
        typeof verification['frameRate'] === 'number'
          ? verification['frameRate']
          : (input.fps ?? 30),
    };
  } finally {
    if (activeChild && activeChild.exitCode === null && childClosedPromise) {
      lifeline?.disconnect();
      stopTree(activeChild);
      await Promise.race([
        childClosedPromise,
        new Promise<void>((resolveWait) => {
          const waitTimer = setTimeout(resolveWait, 4_000);
          if (typeof waitTimer === 'object' && waitTimer !== null && 'unref' in waitTimer) {
            (waitTimer as { unref: () => void }).unref();
          }
        }),
      ]);
    }
    if (lifeline !== undefined) {
      await lifeline.close().catch(() => undefined);
    }
    try {
      rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best-effort temp cleanup after child stop */
    }
  }
}
