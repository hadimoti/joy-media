import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import {
  applyDefaultSceneStaging,
  buildBuiltinMitPresetGeometryScene,
  exportSceneDocumentToGlb,
  importGlbToSceneDocument,
  isBuiltinMitScenePresetId,
  preflightGlbIntake,
  sha256Hex,
  type BuiltinMitScenePresetId,
  type GlbIntakePreflightResult,
  type SceneDocumentV1,
} from '@joy-media/project-schema';
import {
  discoverGeometrySidecar,
  type GeometryNetworkIsolation,
  type GeometrySidecarDiscoveryResult,
  type GeometrySidecarErrorCode,
  type GeometrySidecarTier,
} from './discovery.js';
import {
  runScultaSupervised,
  type RunScultaSupervisedResult,
  type ScultaTerminationRecord,
} from './local-runner.js';

export interface ScultaSidecarDiagnostics {
  readonly argv: readonly string[];
  readonly elapsedMs: number;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly scratchCleaned: boolean;
  readonly termination: ScultaTerminationRecord | null;
  readonly preflight: GlbIntakePreflightResult | null;
}

export interface GeneratePropOptions {
  readonly sourceText?: string | undefined;
  readonly outPath?: string | undefined;
  readonly presetFallback?: string | undefined;
  readonly explicitBin?: string | undefined;
  readonly sceneId?: string | undefined;
  readonly remainingBudgetMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly projectRoots?: readonly (string | undefined)[] | undefined;
  readonly managedPolicyPath?: string | undefined;
  readonly allowTempDirForUnitTest?: boolean | undefined;
}

export interface GeneratePropSuccessResult {
  readonly ok: true;
  readonly mode: 'generated' | 'preset-fallback';
  readonly outputPath: string | null;
  readonly sha256: string;
  readonly bytes: number;
  readonly glbBytes: Uint8Array;
  readonly sceneDocument: SceneDocumentV1;
  readonly nodeCount: number;
  readonly meshCount: number;
  readonly materialCount: number;
  readonly substitutedPreset: BuiltinMitScenePresetId | null;
  readonly fallbackReason: string | null;
  readonly fallbackReasonCode: GeometrySidecarErrorCode | null;
  readonly probesAttempted: number;
  readonly probeCached: boolean;
  readonly capabilityTier: GeometrySidecarTier;
  readonly networkIsolation: GeometryNetworkIsolation;
  readonly sidecarVersion: string | null;
  readonly sidecarBinarySha256: string | null;
  readonly diagnostics: ScultaSidecarDiagnostics;
}

export interface GeneratePropFailureResult {
  readonly ok: false;
  readonly errorCode: GeometrySidecarErrorCode;
  readonly error: string;
  readonly substitutedPreset: null;
  readonly probesAttempted: number;
  readonly probeCached: boolean;
  readonly capabilityTier: GeometrySidecarTier;
  readonly networkIsolation: GeometryNetworkIsolation;
  readonly diagnostics: ScultaSidecarDiagnostics;
}

export type GeneratePropResult = GeneratePropSuccessResult | GeneratePropFailureResult;

function emptyDiagnostics(
  preflight: GlbIntakePreflightResult | null = null,
): ScultaSidecarDiagnostics {
  return {
    argv: [],
    elapsedMs: 0,
    exitCode: null,
    timedOut: false,
    aborted: false,
    stdout: '',
    stderr: '',
    scratchCleaned: true,
    termination: null,
    preflight,
  };
}

function diagnosticsFromRun(
  run: RunScultaSupervisedResult,
  preflight: GlbIntakePreflightResult | null = null,
): ScultaSidecarDiagnostics {
  return {
    argv: run.argv,
    elapsedMs: run.elapsedMs,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    aborted: run.aborted,
    stdout: run.stdout,
    stderr: run.stderr,
    scratchCleaned: run.scratchCleaned,
    termination: run.termination,
    preflight,
  };
}

export function detectStrictDiagnosticViolation(stdout: string, stderr: string): string | null {
  for (const rawStream of [stdout, stderr]) {
    if (!rawStream) {
      continue;
    }
    const trimmed = rawStream.trim();
    if (trimmed.length === 0) {
      continue;
    }

    const lines = trimmed.split(/\r?\n/);
    for (const line of lines) {
      const candidate = line.trim();
      if (!candidate.startsWith('{') || !candidate.endsWith('}')) {
        continue;
      }
      try {
        const parsed = JSON.parse(candidate) as Record<string, unknown>;
        if (parsed['strict'] === false || parsed['ok'] === false) {
          return 'sculta structured diagnostics reported strict/ok=false.';
        }
        if (typeof parsed['failedSolids'] === 'number' && parsed['failedSolids'] > 0) {
          return `sculta structured diagnostics reported ${parsed['failedSolids']} failed solids.`;
        }
        if (Array.isArray(parsed['failedSolids']) && parsed['failedSolids'].length > 0) {
          return `sculta structured diagnostics reported ${parsed['failedSolids'].length} failed solids.`;
        }
        if (Array.isArray(parsed['errors']) && parsed['errors'].length > 0) {
          return `sculta structured diagnostics reported ${parsed['errors'].length} strict error(s).`;
        }
        if (Array.isArray(parsed['strictViolations']) && parsed['strictViolations'].length > 0) {
          return `sculta structured diagnostics reported ${parsed['strictViolations'].length} strict violation(s).`;
        }
        if (Array.isArray(parsed['warnings']) && parsed['warnings'].length > 0) {
          return `sculta structured diagnostics reported ${parsed['warnings'].length} warning(s) under --strict.`;
        }
      } catch {
        // Not JSON; inspect text diagnostics below.
      }
    }

    if (
      /\b(failed solids?|strict (?:mode )?(?:error|fail(?:ed|ure)?|violation|rejected|warning)|non-manifold|self-intersect(?:ing|ion)|degenerate (?:mesh|solid))\b/i.test(
        trimmed,
      )
    ) {
      return `sculta diagnostic output violated --strict checks: ${trimmed.slice(0, 240)}`;
    }
  }
  return null;
}

export function buildBuiltinMitPresetGlb(
  presetId: BuiltinMitScenePresetId,
  options: { readonly sceneId?: string | undefined } = {},
): {
  readonly glbBytes: Uint8Array;
  readonly sha256: string;
  readonly sceneDocument: SceneDocumentV1;
  readonly preflight: GlbIntakePreflightResult;
} {
  const base = buildBuiltinMitPresetGeometryScene(
    presetId,
    options.sceneId === undefined ? {} : { sceneId: options.sceneId },
  );
  const staged = applyDefaultSceneStaging(base, { camera: 'fit', lighting: 'three-point' });
  const glbBytes = exportSceneDocumentToGlb(staged);
  const sha256 = sha256Hex(glbBytes);
  const preflight = preflightGlbIntake(
    glbBytes,
    options.sceneId === undefined ? {} : { sceneId: options.sceneId },
  );
  const imported = importGlbToSceneDocument(
    glbBytes,
    options.sceneId === undefined ? {} : { sceneId: options.sceneId },
  );
  return {
    glbBytes,
    sha256,
    sceneDocument: imported.scene,
    preflight,
  };
}

export function writeVerifiedGlbAtomically(outPath: string, glbBytes: Uint8Array): string {
  if (outPath.trim().length === 0 || outPath.includes('\0')) {
    throw new Error('Invalid output .glb path.');
  }
  const resolved = resolve(outPath);
  const dir = dirname(resolved);

  // Reject symlinks on target directory & existing target file before creating temp sibling.
  mkdirSync(dir, { recursive: true });
  const dirStat = lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Output directory "${dir}" must not be a symlink.`);
  }
  if (existsSync(resolved)) {
    const targetStat = lstatSync(resolved);
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
      throw new Error(`Output path "${resolved}" must be a regular non-symlink file.`);
    }
  }

  const tempPath = resolve(
    dir,
    `.${basename(resolved)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, 'wx', 0o644);
    let offset = 0;
    while (offset < glbBytes.byteLength) {
      const written = writeSync(fd, glbBytes, offset, glbBytes.byteLength - offset);
      if (written <= 0) {
        throw new Error('Failed to write full GLB output.');
      }
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, resolved);
    return resolved;
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw error;
  }
}

function resolveFallbackOrFailure(
  presetFallback: BuiltinMitScenePresetId | undefined,
  errorCode: GeometrySidecarErrorCode,
  errorMessage: string,
  discovery: GeometrySidecarDiscoveryResult,
  diagnostics: ScultaSidecarDiagnostics,
  outPath: string | undefined,
  sceneId: string | undefined,
): GeneratePropResult {
  if (presetFallback === undefined) {
    return {
      ok: false,
      errorCode,
      error: errorMessage,
      substitutedPreset: null,
      probesAttempted: discovery.probesAttempted,
      probeCached: discovery.probeCached,
      capabilityTier: discovery.tier,
      networkIsolation: discovery.networkIsolation,
      diagnostics,
    };
  }

  const fallback = buildBuiltinMitPresetGlb(presetFallback, { sceneId });
  const writtenPath =
    outPath !== undefined ? writeVerifiedGlbAtomically(outPath, fallback.glbBytes) : null;
  return {
    ok: true,
    mode: 'preset-fallback',
    outputPath: writtenPath,
    sha256: fallback.sha256,
    bytes: fallback.glbBytes.byteLength,
    glbBytes: fallback.glbBytes,
    sceneDocument: fallback.sceneDocument,
    nodeCount: Object.keys(fallback.sceneDocument.nodes).length,
    meshCount: Object.keys(fallback.sceneDocument.meshes ?? {}).length,
    materialCount: Object.keys(fallback.sceneDocument.materials ?? {}).length,
    substitutedPreset: presetFallback,
    fallbackReason: errorMessage,
    fallbackReasonCode: errorCode,
    probesAttempted: discovery.probesAttempted,
    probeCached: discovery.probeCached,
    capabilityTier: discovery.tier,
    networkIsolation: discovery.networkIsolation,
    sidecarVersion: discovery.version,
    sidecarBinarySha256: discovery.sha256,
    diagnostics: {
      ...diagnostics,
      preflight: fallback.preflight,
    },
  };
}

export async function generatePropWithScultaOrFallback(
  options: GeneratePropOptions,
): Promise<GeneratePropResult> {
  let validatedPreset: BuiltinMitScenePresetId | undefined;
  if (options.presetFallback !== undefined) {
    if (!isBuiltinMitScenePresetId(options.presetFallback)) {
      throw new RangeError(`Unknown built-in MIT preset fallback "${options.presetFallback}".`);
    }
    validatedPreset = options.presetFallback;
  }

  const discovery = await discoverGeometrySidecar({
    ...(options.explicitBin === undefined ? {} : { explicitBin: options.explicitBin }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.projectRoots === undefined ? {} : { projectRoots: options.projectRoots }),
    ...(options.managedPolicyPath === undefined
      ? {}
      : { managedPolicyPath: options.managedPolicyPath }),
    ...(options.allowTempDirForUnitTest === undefined
      ? {}
      : { allowTempDirForUnitTest: options.allowTempDirForUnitTest }),
  });

  if (options.sourceText === undefined) {
    return resolveFallbackOrFailure(
      validatedPreset,
      discovery.available
        ? 'SIDECAR_INVALID_OUTPUT'
        : (discovery.reasonCode ?? 'SIDECAR_UNAVAILABLE'),
      options.presetFallback !== undefined
        ? 'No sculta source provided; substituted built-in MIT preset.'
        : 'No sculta source provided.',
      discovery,
      emptyDiagnostics(),
      options.outPath,
      options.sceneId,
    );
  }

  if (!discovery.available || discovery.canonicalPath === null) {
    return resolveFallbackOrFailure(
      validatedPreset,
      discovery.reasonCode ?? 'SIDECAR_UNAVAILABLE',
      discovery.reason,
      discovery,
      emptyDiagnostics(),
      options.outPath,
      options.sceneId,
    );
  }

  const run = await runScultaSupervised({
    canonicalBinPath: discovery.canonicalPath,
    sourceText: options.sourceText,
    ...(options.remainingBudgetMs === undefined
      ? {}
      : { remainingBudgetMs: options.remainingBudgetMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.env === undefined ? {} : { env: options.env }),
  });

  if (!run.ok || run.glbBytes === null || run.outputSha256 === null) {
    return resolveFallbackOrFailure(
      validatedPreset,
      run.errorCode ?? 'SIDECAR_EXEC_FAILED',
      run.error ?? 'sculta sidecar failed without output.',
      discovery,
      diagnosticsFromRun(run),
      options.outPath,
      options.sceneId,
    );
  }

  const strictViolation = detectStrictDiagnosticViolation(run.stdout, run.stderr);
  if (strictViolation !== null) {
    return resolveFallbackOrFailure(
      validatedPreset,
      'SIDECAR_NON_STRICT',
      strictViolation,
      discovery,
      diagnosticsFromRun(run),
      options.outPath,
      options.sceneId,
    );
  }

  let preflight: GlbIntakePreflightResult;
  let importedScene: SceneDocumentV1;
  try {
    const importOpts = options.sceneId === undefined ? {} : { sceneId: options.sceneId };
    preflight = preflightGlbIntake(run.glbBytes, importOpts);
    importedScene = importGlbToSceneDocument(run.glbBytes, importOpts).scene;
  } catch (error) {
    return resolveFallbackOrFailure(
      validatedPreset,
      'SIDECAR_PREFLIGHT_FAILED',
      `sculta GLB failed S1 intake preflight/import: ${error instanceof Error ? error.message : String(error)}`,
      discovery,
      diagnosticsFromRun(run),
      options.outPath,
      options.sceneId,
    );
  }

  const writtenPath =
    options.outPath !== undefined
      ? writeVerifiedGlbAtomically(options.outPath, run.glbBytes)
      : null;

  return {
    ok: true,
    mode: 'generated',
    outputPath: writtenPath,
    sha256: run.outputSha256,
    bytes: run.glbBytes.byteLength,
    glbBytes: run.glbBytes,
    sceneDocument: importedScene,
    nodeCount: Object.keys(importedScene.nodes).length,
    meshCount: Object.keys(importedScene.meshes ?? {}).length,
    materialCount: Object.keys(importedScene.materials ?? {}).length,
    substitutedPreset: null,
    fallbackReason: null,
    fallbackReasonCode: null,
    probesAttempted: discovery.probesAttempted,
    probeCached: discovery.probeCached,
    capabilityTier: discovery.tier,
    networkIsolation: discovery.networkIsolation,
    sidecarVersion: discovery.version,
    sidecarBinarySha256: discovery.sha256,
    diagnostics: diagnosticsFromRun(run, preflight),
  };
}
