import {
  rewriteProjectBundleIdentity,
  verifyCanonicalProjectIdPositions,
} from './project-bundle-identity.js';
import type { ProjectDocumentBundle } from './project-package.js';

export const FOLDER_DUPLICATE_POLICY = 'desktop-folder-duplicate-v1';
export const FOLDER_DUPLICATE_ADOPTION_MAX_BUNDLE_BYTES = 4 * 1024 * 1024 - 64 * 1024;

export interface FolderDuplicateRequest {
  readonly version: 1;
  readonly sourceProjectId: string;
  readonly sourceRevision: string;
  readonly projectId: string;
  readonly requestKey: string;
  readonly title: string;
  readonly bundleSha256: string;
}

export type FolderDuplicateOutcome =
  | {
      readonly kind: 'created';
      readonly projectId: string;
      readonly requestKey: string;
      readonly bundleSha256: string;
      readonly revision: string;
      readonly replayed: boolean;
      readonly cleanupWarning?: true;
    }
  | {
      readonly kind: 'refused' | 'pending';
      readonly projectId: string;
      readonly requestKey: string;
      readonly bundleSha256: string;
      readonly code: string;
    };

const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(v);
const digest = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
function text(v: unknown, max: number): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > max) return false;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 32 || c === 127) return false;
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = v.charCodeAt(++i);
      if (!(n >= 0xdc00 && n <= 0xdfff)) return false;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}

export function parseFolderDuplicateRequest(v: unknown): FolderDuplicateRequest | undefined {
  if (
    !record(v) ||
    Object.keys(v).sort().join(',') !==
      'bundleSha256,projectId,requestKey,sourceProjectId,sourceRevision,title,version' ||
    v.version !== 1 ||
    !id(v.sourceProjectId) ||
    !id(v.projectId) ||
    v.projectId === v.sourceProjectId ||
    !id(v.requestKey) ||
    !text(v.sourceRevision, 256) ||
    !text(v.title, 255) ||
    v.title.trim() !== v.title ||
    !digest(v.bundleSha256)
  )
    return undefined;
  return {
    version: 1,
    sourceProjectId: v.sourceProjectId,
    sourceRevision: v.sourceRevision,
    projectId: v.projectId,
    requestKey: v.requestKey,
    title: v.title,
    bundleSha256: v.bundleSha256,
  };
}

/** Identical to the native editor binding witness's lexical JSON serialization.
 * Never derive a destination from an unverified renderer-provided document. */
export function folderDuplicateCanonicalJson(value: unknown): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error('Invalid duplicate document');
  function stable(v: unknown): string {
    if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
    if (record(v))
      return (
        '{' +
        Object.keys(v)
          .sort()
          .map((k) => JSON.stringify(k) + ':' + stable(v[k]))
          .join(',') +
        '}'
      );
    return JSON.stringify(v) ?? 'null';
  }
  return stable(JSON.parse(encoded) as unknown);
}

/** Same saved-revision semantics as CLI folder duplicate. Asset IDs remain
 * project-scoped; the native destination receives its own verified originals. */
export function deriveFolderDuplicateBundle(
  source: ProjectDocumentBundle,
  request: Pick<FolderDuplicateRequest, 'sourceProjectId' | 'projectId' | 'title'>,
): ProjectDocumentBundle {
  if (
    source.timeline.id !== request.sourceProjectId ||
    source.visual.id !== request.sourceProjectId ||
    source.lookInstances.id !== request.sourceProjectId ||
    request.projectId === request.sourceProjectId
  )
    throw new Error('Duplicate source identity differs');
  const ms = Date.parse(source.visual.updatedAt);
  if (!Number.isFinite(ms)) throw new Error('Invalid saved project timestamp');
  const at = new Date(ms + 1).toISOString();
  const rewritten = rewriteProjectBundleIdentity(
    source as unknown as Record<string, unknown>,
    request.projectId,
    { newTitle: request.title, timestamp: at },
  ) as unknown as ProjectDocumentBundle;
  const verified = verifyCanonicalProjectIdPositions(rewritten, request.projectId);
  if (!verified.ok) throw new Error(verified.message);
  return rewritten;
}

export function parseFolderDuplicateOutcome(
  v: unknown,
  request: FolderDuplicateRequest,
): FolderDuplicateOutcome | undefined {
  if (
    !record(v) ||
    v.projectId !== request.projectId ||
    v.requestKey !== request.requestKey ||
    v.bundleSha256 !== request.bundleSha256
  )
    return undefined;
  const identity = {
    projectId: request.projectId,
    requestKey: request.requestKey,
    bundleSha256: request.bundleSha256,
  };
  if (
    v.kind === 'created' &&
    text(v.revision, 256) &&
    typeof v.replayed === 'boolean' &&
    (v.cleanupWarning === undefined || v.cleanupWarning === true)
  )
    return {
      kind: 'created',
      ...identity,
      revision: v.revision,
      replayed: v.replayed,
      ...(v.cleanupWarning === true ? { cleanupWarning: true } : {}),
    };
  if (
    (v.kind === 'refused' || v.kind === 'pending') &&
    typeof v.code === 'string' &&
    /^[A-Z0-9_-]{1,100}$/u.test(v.code)
  )
    return { kind: v.kind, ...identity, code: v.code };
  return undefined;
}
