import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import {
  resolveNativeProjectOriginal,
  type NativeOriginalResolution,
} from '@joy-media/project-persistence/desktop';
import {
  canonicalBindingKey,
  colorPropertyBinding,
  decodeColorLutReference,
  isColorLutReferenceAvailable,
  type ColorLutReference,
  type AssetRecordV1,
  type JoyProjectV1,
} from '@joy-media/project-schema';
import { MAX_CUBE_LUT_BYTES, parseCubeLut } from '@joy-media/renderer-pixi';
import { CommandFailure } from '../utils/project-loader.js';

export type OriginalResolver = (database: string, asset: AssetRecordV1) => NativeOriginalResolution;

export interface ColorLutPatch {
  readonly builtIn?: NonNullable<ColorLutReference['builtIn']>;
  readonly assetId?: string;
  readonly sha256?: string;
  readonly intensity?: number;
}
export const BUILTIN_LUT_IDS = [
  'none',
  'clean-contrast',
  'soft-film',
  'warm-cinema',
  'cool-fade',
  'monochrome',
] as const;
const BUILT_INS = BUILTIN_LUT_IDS;
const VALID_BUILTIN_REFS = BUILTIN_LUT_IDS.map((id) => `builtin:${id}`).join(', ');
function fail(code: string, message: string): never {
  throw new CommandFailure(code, message, 2);
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The same six Desktop built-ins or an integrity-bound existing project LUT. */
export function readColorLutPatch(value: unknown): ColorLutPatch {
  if (!record(value) || Object.keys(value).length === 0) {
    fail(
      'EDIT_COLOR_LUT_INVALID',
      `--lut must be a non-empty JSON object with builtIn (one of: ${BUILTIN_LUT_IDS.join(', ')}), reference (${VALID_BUILTIN_REFS}, or asset:<id>:<sha256>), or assetId + sha256, and optional intensity [0, 1].`,
    );
  }
  const allowedKeys = ['builtIn', 'reference', 'assetId', 'sha256', 'intensity'];
  const unknownKeys = Object.keys(value).filter((key) => !allowedKeys.includes(key));
  if (unknownKeys.length > 0) {
    fail(
      'EDIT_COLOR_LUT_INVALID',
      `Unknown --lut field(s): ${unknownKeys.join(', ')}. Accepted fields: builtIn, reference, assetId, sha256, intensity. Valid built-ins: ${VALID_BUILTIN_REFS}.`,
    );
  }
  if (
    value.intensity !== undefined &&
    (typeof value.intensity !== 'number' ||
      !Number.isFinite(value.intensity) ||
      value.intensity < 0 ||
      value.intensity > 1)
  )
    fail('EDIT_COLOR_LUT_INVALID', '--lut.intensity must be a finite number in [0, 1].');

  if (value.reference !== undefined) {
    if (
      value.builtIn !== undefined ||
      value.assetId !== undefined ||
      value.sha256 !== undefined
    ) {
      fail(
        'EDIT_COLOR_LUT_INVALID',
        '--lut.reference cannot be combined with builtIn, assetId, or sha256.',
      );
    }
    const decoded =
      typeof value.reference === 'string' ? decodeColorLutReference(value.reference) : undefined;
    if (decoded === undefined) {
      fail(
        'EDIT_COLOR_LUT_INVALID',
        `Invalid --lut.reference ${JSON.stringify(value.reference)}. Use one of: ${VALID_BUILTIN_REFS}, or asset:<id>:<sha256>.`,
      );
    }
    return {
      ...(decoded.builtIn !== undefined
        ? { builtIn: decoded.builtIn }
        : { assetId: decoded.assetId!, sha256: decoded.sha256! }),
      ...(value.intensity === undefined ? {} : { intensity: value.intensity as number }),
    };
  }
  if (value.builtIn !== undefined) {
    if (
      typeof value.builtIn !== 'string' ||
      !(BUILT_INS as readonly string[]).includes(value.builtIn)
    )
      fail(
        'EDIT_COLOR_LUT_INVALID',
        `Invalid --lut.builtIn ${JSON.stringify(value.builtIn)}. Valid built-ins: ${BUILTIN_LUT_IDS.join(', ')} (${VALID_BUILTIN_REFS}).`,
      );
    if (value.assetId !== undefined || value.sha256 !== undefined)
      fail(
        'EDIT_COLOR_LUT_INVALID',
        '--lut.builtIn cannot be combined with assetId or sha256.',
      );
  } else if (value.assetId !== undefined || value.sha256 !== undefined) {
    if (
      typeof value.assetId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(value.assetId) ||
      typeof value.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(value.sha256)
    )
      fail(
        'EDIT_COLOR_LUT_INVALID',
        'Custom --lut references require an exact assetId and lowercase 64-char sha256 (or reference: "asset:<id>:<sha256>").',
      );
  } else if (value.intensity === undefined)
    fail(
      'EDIT_COLOR_LUT_INVALID',
      `No LUT control was supplied. Use builtIn (${BUILTIN_LUT_IDS.join(', ')}), reference (${VALID_BUILTIN_REFS} or asset:<id>:<sha256>), or intensity [0, 1].`,
    );
  return value as ColorLutPatch;
}

export function mergeColorLut(
  base: ColorLutReference | undefined,
  input: ColorLutPatch,
): ColorLutReference {
  const patch = readColorLutPatch(input);
  const intensity = patch.intensity ?? base?.intensity ?? 1;
  if (patch.builtIn !== undefined) return { builtIn: patch.builtIn, intensity };
  if (patch.assetId !== undefined)
    return { assetId: patch.assetId, sha256: patch.sha256!, intensity };
  return { ...(base ?? { builtIn: 'none' }), intensity };
}

export function readColorLutKey(
  value: unknown,
  project?: JoyProjectV1,
): Omit<ColorLutReference, 'intensity'> {
  const reference = typeof value === 'string' ? decodeColorLutReference(value) : undefined;
  if (reference === undefined)
    fail('EDIT_COLOR_LUT_INVALID', 'LUT reference keys use builtin:<id> or asset:<id>:<sha256>.');
  if (project !== undefined && !isColorLutReferenceAvailable(reference, project.assets))
    fail(
      'EDIT_COLOR_LUT_UNAVAILABLE',
      'The keyed LUT is not attached to this project with that integrity hash.',
    );
  return reference;
}

export function assertColorLutReference(
  project: JoyProjectV1,
  reference: Omit<ColorLutReference, 'intensity'>,
): void {
  // Saved schema accepts overlapping identities; authoring must never silently select one.
  readColorLutPatch(reference);
  if (!isColorLutReferenceAvailable(reference, project.assets))
    fail(
      'EDIT_COLOR_LUT_UNAVAILABLE',
      'Attach this LUT to the project with the exact integrity hash first.',
    );
}

/** Recheck on prepare and before a new commit; already committed receipt replay is read-only. */
export function verifyColorLutOriginal(
  database: string,
  project: JoyProjectV1,
  reference: Omit<ColorLutReference, 'intensity'>,
  resolveOriginal: OriginalResolver = resolveNativeProjectOriginal,
): void {
  assertColorLutReference(project, reference);
  if (reference.builtIn !== undefined) return;
  const asset = project.assets[reference.assetId!];
  if (asset === undefined || asset.kind !== 'lut' || asset.sha256 !== reference.sha256)
    fail(
      'EDIT_COLOR_LUT_UNAVAILABLE',
      'The custom LUT is missing or changed in the saved project.',
    );
  const original = resolveOriginal(database, asset);
  if (original.status !== 'ready')
    fail(
      original.status === 'changed' ? 'EDIT_COLOR_LUT_CHANGED' : 'EDIT_COLOR_LUT_UNAVAILABLE',
      'The exact project LUT original is unavailable or changed; restore it before applying this grade.',
    );
  if (original.bytes > MAX_CUBE_LUT_BYTES)
    fail('EDIT_COLOR_LUT_INVALID', 'The custom LUT exceeds the shared 32 MiB limit.');
  let descriptor: number | undefined;
  try {
    descriptor = openSync(original.path, constants.O_RDONLY | constants.O_NONBLOCK);
    const before = fstatSync(descriptor);
    if (!before.isFile() || before.size !== original.bytes)
      fail('EDIT_COLOR_LUT_CHANGED', 'The LUT original changed before it could be verified.');
    const bytes = Buffer.alloc(original.bytes + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = readSync(descriptor, bytes, count, bytes.length - count, null);
      if (read === 0) break;
      count += read;
    }
    const after = fstatSync(descriptor);
    if (
      count !== original.bytes ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      createHash('sha256').update(bytes.subarray(0, count)).digest('hex') !== reference.sha256
    )
      fail('EDIT_COLOR_LUT_CHANGED', 'The LUT original changed; inspect it and prepare again.');
    parseCubeLut(bytes.subarray(0, count));
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    fail(
      'EDIT_COLOR_LUT_INVALID',
      'The custom LUT could not be read or parsed. Restore an accessible, valid 3D .cube original and prepare again.',
    );
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        fail(
          'EDIT_COLOR_LUT_INVALID',
          'The custom LUT could not be closed safely. Check the original and prepare again.',
        );
      }
    }
  }
}

/** Only references introduced or adjusted by this operation require native original checks. */
export function verifyAppearanceLutOperation(
  database: string,
  project: JoyProjectV1,
  operation: {
    readonly kind: string;
    readonly clipId?: string;
    readonly propertyId?: string;
    readonly lut?: unknown;
    readonly value?: unknown;
  },
  resolveOriginal: OriginalResolver = resolveNativeProjectOriginal,
): void {
  if (
    (operation.kind === 'color.setClipKeyframe' || operation.kind === 'color.setOutputKeyframe') &&
    operation.propertyId === 'lut.reference'
  ) {
    verifyColorLutOriginal(
      database,
      project,
      readColorLutKey(operation.value, project),
      resolveOriginal,
    );
    return;
  }
  if (
    ((operation.kind === 'color.setClipGrade' || operation.kind === 'color.setOutputGrade') &&
      operation.lut !== undefined) ||
    ((operation.kind === 'color.setClipKeyframe' || operation.kind === 'color.setOutputKeyframe') &&
      operation.propertyId === 'lut.intensity')
  ) {
    const grade =
      operation.kind === 'color.setClipGrade' || operation.kind === 'color.setClipKeyframe'
        ? project.clipColorGrades?.[operation.clipId!]
        : project.colorGrade;
    if (
      grade === undefined ||
      !('version' in grade) ||
      grade.version !== 2 ||
      grade.lut === undefined
    )
      fail('EDIT_COLOR_LUT_INVALID', 'The prepared Color grade has no exact LUT reference.');
    verifyColorLutOriginal(database, project, grade.lut, resolveOriginal);
    // Intensity affects held references too, even when the durable base is a builtin.
    if (
      operation.propertyId === 'lut.intensity' ||
      (record(operation.lut) && operation.lut.intensity !== undefined)
    ) {
      const clipScope =
        operation.kind === 'color.setClipGrade' || operation.kind === 'color.setClipKeyframe';
      const binding = colorPropertyBinding(
        clipScope ? 'clip' : 'output',
        'lut.reference',
        clipScope ? operation.clipId : undefined,
      );
      const held = project.propertyAnimations?.[canonicalBindingKey(binding)]?.value;
      if (held !== undefined) {
        if (held.kind !== 'string')
          fail('EDIT_COLOR_LUT_INVALID', 'The saved LUT reference channel must contain hold keys.');
        const checked = new Set<string>();
        for (const key of held.keys) {
          if (typeof key.value !== 'string')
            fail(
              'EDIT_COLOR_LUT_INVALID',
              'The saved LUT reference key must be a string identity.',
            );
          if (checked.has(key.value)) continue;
          checked.add(key.value);
          verifyColorLutOriginal(
            database,
            project,
            readColorLutKey(key.value, project),
            resolveOriginal,
          );
        }
      }
    }
  }
}
