import {
  classifySceneResourceUriRejection,
  isPortableSceneAssetPath,
  resolveSceneResources,
  type SceneDocumentV1,
  type SceneMissingTextureLoss,
  type SceneResourceResolutionReport,
} from '@joy-media/project-schema';
import { revokeDetachedObjectUrl } from './media-object-url.js';

/**
 * Resolves the relative resources referenced by a .gltf file to files selected
 * in the same file picker operation. A .gltf is a JSON manifest and commonly
 * has a sibling .bin or texture; treating the manifest as an isolated blob
 * makes those otherwise valid models fail to load (and can accidentally make
 * the loader request an arbitrary network URL).
 */
export interface ThreeDResourceResolver {
  readonly resolve: (url: string) => string;
  readonly revokeAll: () => void;
}

type CreateObjectUrl = (file: Blob) => string;
type RevokeObjectUrl = (url: string) => void;

export function createThreeDResourceResolver(
  files: readonly File[],
  createObjectUrl: CreateObjectUrl = (file) => URL.createObjectURL(file),
  revokeObjectUrl: RevokeObjectUrl = revokeDetachedObjectUrl,
): ThreeDResourceResolver {
  const byPath = new Map<string, File | null>();
  const byBasename = new Map<string, File | null>();
  for (const file of files) {
    const path = normalizeResourcePath(file.name);
    if (path.length > 0) {
      const existingPath = byPath.get(path);
      byPath.set(path, existingPath === undefined ? file : null);
    }
    const basename = resourceBasename(path);
    if (basename.length === 0) continue;
    const existing = byBasename.get(basename);
    byBasename.set(basename, existing === undefined ? file : null);
  }

  const urls = new Map<File, string>();
  return {
    resolve(url: string): string {
      // Embedded buffers/images and already-materialized URLs are self-contained.
      if (/^(?:data|blob):/i.test(url)) return url;
      // Only selected local resources may satisfy a GLTF dependency. This is a
      // name lookup over picker results, not a claim about filesystem containment.
      if (/^[a-z][a-z\d+.-]*:/i.test(url) || url.startsWith('/') || url.startsWith('\\')) {
        throw missingResource(url);
      }
      const normalized = normalizeResourcePath(url);
      if (normalized.split('/').some((part) => part === '..')) throw missingResource(url);
      const exact = byPath.get(normalized);
      const file =
        exact !== undefined
          ? exact
          : normalized.includes('/')
            ? undefined
            : byBasename.get(resourceBasename(normalized));
      if (file === undefined || file === null) {
        throw missingResource(url);
      }
      const existing = urls.get(file);
      if (existing !== undefined) return existing;
      // The resolver is intentionally typed around File-like objects so it is
      // straightforward to unit-test without creating browser File objects.
      const objectUrl = createObjectUrl(file);
      urls.set(file, objectUrl);
      return objectUrl;
    },
    revokeAll(): void {
      for (const url of urls.values()) revokeObjectUrl(url);
      urls.clear();
    },
  };
}

export interface ProjectSceneResourceResolver {
  readonly resolve: (url: string) => string;
  readonly resolveOrLossReport: (
    url: string,
  ) =>
    | { readonly ok: true; readonly url: string }
    | { readonly ok: false; readonly missingLoss: SceneMissingTextureLoss };
  readonly inspectResources: () => SceneResourceResolutionReport;
  readonly revokeAll: () => void;
}

/**
 * Offline project-scoped 3D resource resolver for editable SceneDocumentV1 assets.
 * Enforces canonical project-relative paths, rejects network URLs, `..` traversal,
 * and cross-project path leaks, and produces actionable missing-texture loss reports.
 */
export function createProjectSceneResourceResolver({
  scene,
  files,
  projectPrefix,
  createObjectUrl = (file) => URL.createObjectURL(file),
  revokeObjectUrl = revokeDetachedObjectUrl,
}: {
  readonly scene: SceneDocumentV1;
  readonly files: readonly File[] | ReadonlyMap<string, File>;
  readonly projectPrefix?: string;
  readonly createObjectUrl?: CreateObjectUrl;
  readonly revokeObjectUrl?: RevokeObjectUrl;
}): ProjectSceneResourceResolver {
  const byRelativePath = new Map<string, File | null>();
  const entries: Iterable<[string, File]> = Array.isArray(files)
    ? (files as readonly File[]).map((f) => [f.name, f] as [string, File])
    : (files as ReadonlyMap<string, File>).entries();

  const normalizedPrefix =
    projectPrefix !== undefined && projectPrefix.length > 0
      ? projectPrefix.replaceAll('\\', '/').replace(/\/+$/, '') + '/'
      : undefined;

  for (const [rawName, file] of entries) {
    let rel = rawName.replaceAll('\\', '/').replace(/^\.\//, '');
    if (normalizedPrefix !== undefined) {
      if (!rel.startsWith(normalizedPrefix)) continue;
      rel = rel.slice(normalizedPrefix.length);
    }
    if (!isPortableSceneAssetPath(rel)) continue;
    const existing = byRelativePath.get(rel);
    byRelativePath.set(rel, existing === undefined ? file : null);
  }

  const availableMetadata = new Map<
    string,
    { readonly bytes: number; readonly resolvedLocation: string }
  >();
  for (const [rel, file] of byRelativePath.entries()) {
    if (file !== null) {
      availableMetadata.set(rel, { bytes: file.size, resolvedLocation: rel });
    }
  }

  const objectUrls = new Map<File, string>();
  const report = resolveSceneResources(scene, availableMetadata);

  const assertStrictOfflineRelativePath = (url: string): string => {
    if (/^(?:https?|wss?|ftp|file):/i.test(url) || url.startsWith('//')) {
      throw new Error(
        `Offline 3D resource resolver refused external network or file URI "${url}".`,
      );
    }
    if (normalizedPrefix !== undefined) {
      const cleaned = url.replaceAll('\\', '/').replace(/^\.\//, '');
      if (
        cleaned.includes('/') &&
        !cleaned.startsWith(normalizedPrefix) &&
        /^[a-z0-9._-]+\//i.test(cleaned)
      ) {
        // Cross-project check when caller passes a project-prefixed reference outside current projectPrefix
        if (
          byRelativePath.get(cleaned) === undefined &&
          classifySceneResourceUriRejection(cleaned) === null
        ) {
          // Allow normal scene-relative paths like textures/a.png, refuse explicit foreign project roots
          const topDir = cleaned.split('/')[0]!;
          if (topDir.startsWith('project-') && `${topDir}/` !== normalizedPrefix) {
            throw new Error(`Cross-project 3D resource reference "${url}" refused.`);
          }
        }
      }
    }
    const rejection = classifySceneResourceUriRejection(url);
    if (rejection !== null) {
      throw new Error(`Unsafe 3D resource path "${url}" rejected (${rejection}).`);
    }
    return url;
  };

  const materializeUrl = (relPath: string): string | undefined => {
    const file = byRelativePath.get(relPath);
    if (file === undefined) return undefined;
    if (file === null) {
      throw new Error(`Ambiguous duplicate project-relative 3D resource "${relPath}".`);
    }
    const cached = objectUrls.get(file);
    if (cached !== undefined) return cached;
    const url = createObjectUrl(file);
    objectUrls.set(file, url);
    return url;
  };

  return {
    resolve(url: string): string {
      if (/^data:/i.test(url)) return url;
      const rel = assertStrictOfflineRelativePath(url);
      const materialized = materializeUrl(rel);
      if (materialized === undefined) {
        throw missingResource(rel);
      }
      return materialized;
    },
    resolveOrLossReport(url: string) {
      if (/^data:/i.test(url)) return { ok: true, url };
      const rel = assertStrictOfflineRelativePath(url);
      const materialized = materializeUrl(rel);
      if (materialized !== undefined) {
        return { ok: true, url: materialized };
      }
      const existingLoss = report.missingTextures.find(
        (entry) => entry.expectedRelativePath === rel,
      );
      const missingLoss: SceneMissingTextureLoss = existingLoss ?? {
        materialId: 'unknown',
        slot: 'texture',
        expectedRelativePath: rel,
        affectedNodeIds: [],
        fallbackApplied: 'solid-base-color',
        relinkAction: `Restore or relink texture "${rel}" inside project root for scene "${scene.id}".`,
        message: `Missing project-relative 3D resource "${rel}" in scene "${scene.id}".`,
      };
      return { ok: false, missingLoss };
    },
    inspectResources: () => report,
    revokeAll(): void {
      for (const url of objectUrls.values()) revokeObjectUrl(url);
      objectUrls.clear();
    },
  };
}

function missingResource(url: string): Error {
  return new Error(
    `3D model references missing or ambiguous resource "${url}"; select the exact file with the model`,
  );
}

export function normalizeResourcePath(value: string): string {
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // Keep the original URL so the error names the malformed resource.
  }
  const withoutQuery = decoded.split(/[?#]/, 1)[0] ?? decoded;
  const withoutOrigin = withoutQuery.replace(/^[a-z][a-z\d+.-]*:\/\/[^/]+/i, '');
  return withoutOrigin.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function resourceBasename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1).toLowerCase();
}
