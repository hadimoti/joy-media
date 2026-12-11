import { folderError, type FolderResult } from './project-folder-contract.js';
import type { ProjectDocumentBundle } from './project-package.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rewriteCompositionsProjectId(compositions: unknown, newProjectId: string): unknown {
  if (!isPlainObject(compositions)) return compositions;
  const next: Record<string, unknown> = {};
  for (const [compId, compVal] of Object.entries(compositions)) {
    if (isPlainObject(compVal) && 'projectId' in compVal && compVal['projectId'] !== undefined) {
      next[compId] = { ...compVal, projectId: newProjectId };
    } else {
      next[compId] = compVal;
    }
  }
  return next;
}

function rewriteDocSection(
  doc: Record<string, unknown>,
  newProjectId: string,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...doc,
    id: newProjectId,
    ...('projectId' in doc && doc['projectId'] !== undefined ? { projectId: newProjectId } : {}),
    ...('compositions' in doc
      ? { compositions: rewriteCompositionsProjectId(doc['compositions'], newProjectId) }
      : {}),
    ...(extra ?? {}),
  };
  return next;
}

function rewriteAssetsMap(assets: unknown, newProjectId: string): unknown {
  if (!isPlainObject(assets)) return assets;
  const next: Record<string, unknown> = {};
  for (const [assetKey, assetVal] of Object.entries(assets)) {
    if (isPlainObject(assetVal) && 'projectId' in assetVal && assetVal['projectId'] !== undefined) {
      next[assetKey] = { ...assetVal, projectId: newProjectId };
    } else {
      next[assetKey] = assetVal;
    }
  }
  return next;
}

function rewriteCaptionDocumentsMap(captionDocuments: unknown, newProjectId: string): unknown {
  if (!isPlainObject(captionDocuments)) return captionDocuments;
  const next: Record<string, unknown> = {};
  for (const [docKey, docVal] of Object.entries(captionDocuments)) {
    if (!isPlainObject(docVal)) {
      next[docKey] = docVal;
      continue;
    }
    const updatedDoc: Record<string, unknown> = {
      ...docVal,
      ...('projectId' in docVal && docVal['projectId'] !== undefined
        ? { projectId: newProjectId }
        : {}),
    };
    if (isPlainObject(docVal['transcriptSource'])) {
      const ts = { ...docVal['transcriptSource'] };
      for (const field of [
        'projectId',
        'editorProjectId',
        'timelineProjectId',
        'visualProjectId',
        'controlPlaneProjectId',
      ] as const) {
        if (field in ts && ts[field] !== undefined) {
          ts[field] = newProjectId;
        }
      }
      updatedDoc['transcriptSource'] = ts;
    }
    next[docKey] = updatedDoc;
  }
  return next;
}

function rewriteGraphSection(graph: unknown, newProjectId: string): unknown {
  if (!isPlainObject(graph)) return graph;
  const next: Record<string, unknown> = {
    ...graph,
    ...('projectId' in graph && graph['projectId'] !== undefined
      ? { projectId: newProjectId }
      : {}),
  };
  for (const listKey of ['nodes', 'edges', 'groups'] as const) {
    const items = graph[listKey];
    if (Array.isArray(items)) {
      next[listKey] = items.map((item) =>
        isPlainObject(item) && 'projectId' in item && item['projectId'] !== undefined
          ? { ...item, projectId: newProjectId }
          : item,
      );
    }
  }
  return next;
}

function rewriteProvenanceHolder(value: unknown, newProjectId: string): unknown {
  if (!isPlainObject(value)) return value;
  const next: Record<string, unknown> = {
    ...value,
    ...('projectId' in value && value['projectId'] !== undefined
      ? { projectId: newProjectId }
      : {}),
  };
  if (isPlainObject(value['provenance'])) {
    const prov = value['provenance'];
    next['provenance'] = {
      ...prov,
      ...('projectId' in prov && prov['projectId'] !== undefined
        ? { projectId: newProjectId }
        : {}),
    };
  }
  return next;
}

function rewriteArtifactsSection(artifacts: unknown, newProjectId: string): unknown {
  if (!isPlainObject(artifacts)) return artifacts;
  const next: Record<string, unknown> = {
    ...artifacts,
    ...('projectId' in artifacts && artifacts['projectId'] !== undefined
      ? { projectId: newProjectId }
      : {}),
  };
  if (isPlainObject(artifacts['artifacts'])) {
    const mapNext: Record<string, unknown> = {};
    for (const [artKey, artVal] of Object.entries(artifacts['artifacts'])) {
      mapNext[artKey] = rewriteProvenanceHolder(artVal, newProjectId);
    }
    next['artifacts'] = mapNext;
  }
  if (isPlainObject(artifacts['versions'])) {
    const verNext: Record<string, unknown> = {};
    for (const [artKey, listVal] of Object.entries(artifacts['versions'])) {
      verNext[artKey] = Array.isArray(listVal)
        ? listVal.map((item) => rewriteProvenanceHolder(item, newProjectId))
        : listVal;
    }
    next['versions'] = verNext;
  }
  return next;
}

export function checkProjectIdField(
  value: unknown,
  expectedProjectId: string,
  pathLabel: string,
): FolderResult<true> {
  if (!isPlainObject(value)) return { ok: true, value: true };
  if (
    'projectId' in value &&
    value['projectId'] !== undefined &&
    value['projectId'] !== expectedProjectId
  ) {
    return folderError('wrong-project', `${pathLabel}.projectId conflicts with canonical UUID.`);
  }
  return { ok: true, value: true };
}

/**
 * Verifies every schema-owned project UUID slot inside a `ProjectDocumentBundle` agrees with `projectId`.
 */
export function verifyCanonicalProjectIdPositions(
  bundle: ProjectDocumentBundle,
  projectId: string,
): FolderResult<true> {
  const bundleRecord = bundle as unknown as Record<string, unknown>;
  if (
    'projectId' in bundleRecord &&
    bundleRecord['projectId'] !== undefined &&
    bundleRecord['projectId'] !== projectId
  ) {
    return folderError(
      'wrong-project',
      'Bundle top-level projectId position disagrees with canonical UUID.',
    );
  }
  const checkDocRecord = (doc: unknown, label: string): FolderResult<true> => {
    if (!isPlainObject(doc)) return folderError('damaged', `${label} must be an object.`);
    if (doc['id'] !== projectId) {
      return folderError(
        'wrong-project',
        `${label}.id does not match canonical project UUID "${projectId}".`,
      );
    }
    const docIdCheck = checkProjectIdField(doc, projectId, label);
    if (!docIdCheck.ok) return docIdCheck;
    if (isPlainObject(doc['compositions'])) {
      for (const [compId, compValue] of Object.entries(doc['compositions'])) {
        const compCheck = checkProjectIdField(
          compValue,
          projectId,
          `${label}.compositions["${compId}"]`,
        );
        if (!compCheck.ok) return compCheck;
      }
    }
    return { ok: true, value: true };
  };

  const tCheck = checkDocRecord(bundle.timeline, 'timeline');
  if (!tCheck.ok) return tCheck;
  const vCheck = checkDocRecord(bundle.visual, 'visual');
  if (!vCheck.ok) return vCheck;
  const lCheck = checkDocRecord(bundle.lookInstances, 'lookInstances');
  if (!lCheck.ok) return lCheck;

  const visualRecord = bundle.visual as unknown as Record<string, unknown>;
  const assets = visualRecord['assets'];
  if (isPlainObject(assets)) {
    for (const [assetKey, assetVal] of Object.entries(assets)) {
      if (!isPlainObject(assetVal) || assetVal['id'] !== assetKey) {
        return folderError('damaged', `Visual asset "${assetKey}" ID mismatch.`);
      }
      const assetCheck = checkProjectIdField(assetVal, projectId, `Visual asset "${assetKey}"`);
      if (!assetCheck.ok) return assetCheck;
    }
  }

  const captionDocs = visualRecord['captionDocuments'];
  if (isPlainObject(captionDocs)) {
    for (const [docKey, docVal] of Object.entries(captionDocs)) {
      const capCheck = checkProjectIdField(
        docVal,
        projectId,
        `visual.captionDocuments["${docKey}"]`,
      );
      if (!capCheck.ok) return capCheck;
      if (isPlainObject(docVal) && isPlainObject(docVal['transcriptSource'])) {
        const ts = docVal['transcriptSource'];
        for (const field of [
          'projectId',
          'editorProjectId',
          'timelineProjectId',
          'visualProjectId',
          'controlPlaneProjectId',
        ] as const) {
          if (field in ts && ts[field] !== undefined && ts[field] !== projectId) {
            return folderError(
              'wrong-project',
              `visual.captionDocuments["${docKey}"].transcriptSource.${field} conflicts with canonical UUID.`,
            );
          }
        }
      }
    }
  }

  if (isPlainObject(bundleRecord['graph'])) {
    const graphObj = bundleRecord['graph'];
    const graphCheck = checkProjectIdField(graphObj, projectId, 'graph');
    if (!graphCheck.ok) return graphCheck;
    for (const listKey of ['nodes', 'edges', 'groups'] as const) {
      const items = graphObj[listKey];
      if (Array.isArray(items)) {
        for (let idx = 0; idx < items.length; idx += 1) {
          const itemCheck = checkProjectIdField(items[idx], projectId, `graph.${listKey}[${idx}]`);
          if (!itemCheck.ok) return itemCheck;
        }
      }
    }
  }

  if (isPlainObject(bundleRecord['artifacts'])) {
    const store = bundleRecord['artifacts'];
    const storeCheck = checkProjectIdField(store, projectId, 'artifacts');
    if (!storeCheck.ok) return storeCheck;
    if (isPlainObject(store['artifacts'])) {
      for (const [artKey, artVal] of Object.entries(store['artifacts'])) {
        const artCheck = checkProjectIdField(artVal, projectId, `artifacts.artifacts["${artKey}"]`);
        if (!artCheck.ok) return artCheck;
        if (isPlainObject(artVal)) {
          const provCheck = checkProjectIdField(
            artVal['provenance'],
            projectId,
            `artifacts.artifacts["${artKey}"].provenance`,
          );
          if (!provCheck.ok) return provCheck;
        }
      }
    }
    if (isPlainObject(store['versions'])) {
      for (const [artKey, listVal] of Object.entries(store['versions'])) {
        if (Array.isArray(listVal)) {
          for (let idx = 0; idx < listVal.length; idx += 1) {
            const verVal = listVal[idx];
            const verCheck = checkProjectIdField(
              verVal,
              projectId,
              `artifacts.versions["${artKey}"][${idx}]`,
            );
            if (!verCheck.ok) return verCheck;
            if (isPlainObject(verVal)) {
              const provCheck = checkProjectIdField(
                verVal['provenance'],
                projectId,
                `artifacts.versions["${artKey}"][${idx}].provenance`,
              );
              if (!provCheck.ok) return provCheck;
            }
          }
        }
      }
    }
  }

  return { ok: true, value: true };
}

export interface RewriteBundleIdentityOptions {
  readonly newTitle?: string;
  readonly timestamp?: string;
}

/**
 * Rewrites every schema-owned project UUID slot in a project bundle while preserving all
 * unknown JSON extension fields and keeping asset IDs intact.
 */
export function rewriteProjectBundleIdentity(
  bundle: Record<string, unknown>,
  newProjectId: string,
  options: RewriteBundleIdentityOptions = {},
): Record<string, unknown> {
  const result: Record<string, unknown> = {
    ...bundle,
    ...('projectId' in bundle && bundle['projectId'] !== undefined
      ? { projectId: newProjectId }
      : {}),
  };

  if (isPlainObject(result['timeline'])) {
    result['timeline'] = rewriteDocSection(result['timeline'], newProjectId);
  }
  if (isPlainObject(result['visual'])) {
    const visualExtra: Record<string, unknown> = {};
    if (options.newTitle !== undefined) visualExtra['title'] = options.newTitle;
    if (options.timestamp !== undefined) {
      visualExtra['createdAt'] = options.timestamp;
      visualExtra['updatedAt'] = options.timestamp;
    }
    if ('assets' in result['visual']) {
      visualExtra['assets'] = rewriteAssetsMap(result['visual']['assets'], newProjectId);
    }
    if ('captionDocuments' in result['visual']) {
      visualExtra['captionDocuments'] = rewriteCaptionDocumentsMap(
        result['visual']['captionDocuments'],
        newProjectId,
      );
    }
    result['visual'] = rewriteDocSection(result['visual'], newProjectId, visualExtra);
  }
  if (isPlainObject(result['lookInstances'])) {
    result['lookInstances'] = rewriteDocSection(result['lookInstances'], newProjectId);
  }
  if ('graph' in result) {
    result['graph'] = rewriteGraphSection(result['graph'], newProjectId);
  }
  if ('artifacts' in result) {
    result['artifacts'] = rewriteArtifactsSection(result['artifacts'], newProjectId);
  }

  return result;
}

/** Rewrites nested schema-owned project UUID positions inside standalone `project_documents` payloads. */
export function rewriteProjectDocumentRowIdentity(
  documentObj: Record<string, unknown>,
  lookInstancesObj: Record<string, unknown> | null,
  newProjectId: string,
  options: RewriteBundleIdentityOptions = {},
): {
  readonly document: Record<string, unknown>;
  readonly lookInstances: Record<string, unknown> | null;
} {
  let updatedDoc: Record<string, unknown>;
  if (
    isPlainObject(documentObj['timeline']) &&
    isPlainObject(documentObj['visual']) &&
    isPlainObject(documentObj['lookInstances'])
  ) {
    updatedDoc = rewriteProjectBundleIdentity(documentObj, newProjectId, options);
  } else {
    const extra: Record<string, unknown> = {};
    if (options.newTitle !== undefined) extra['title'] = options.newTitle;
    if (options.timestamp !== undefined) {
      extra['updatedAt'] = options.timestamp;
      if ('createdAt' in documentObj && documentObj['createdAt'] !== undefined) {
        extra['createdAt'] = options.timestamp;
      }
    }
    if ('assets' in documentObj) {
      extra['assets'] = rewriteAssetsMap(documentObj['assets'], newProjectId);
    }
    if ('captionDocuments' in documentObj) {
      extra['captionDocuments'] = rewriteCaptionDocumentsMap(
        documentObj['captionDocuments'],
        newProjectId,
      );
    }
    if ('graph' in documentObj) {
      extra['graph'] = rewriteGraphSection(documentObj['graph'], newProjectId);
    }
    if ('artifacts' in documentObj) {
      extra['artifacts'] = rewriteArtifactsSection(documentObj['artifacts'], newProjectId);
    }
    updatedDoc = rewriteDocSection(documentObj, newProjectId, extra);
    if ('timeline' in updatedDoc && isPlainObject(updatedDoc['timeline'])) {
      updatedDoc['timeline'] = rewriteDocSection(updatedDoc['timeline'], newProjectId);
    }
    if ('visual' in updatedDoc && isPlainObject(updatedDoc['visual'])) {
      const vExtra: Record<string, unknown> = {};
      if (options.newTitle !== undefined) vExtra['title'] = options.newTitle;
      if (options.timestamp !== undefined) {
        vExtra['updatedAt'] = options.timestamp;
      }
      if ('assets' in updatedDoc['visual']) {
        vExtra['assets'] = rewriteAssetsMap(updatedDoc['visual']['assets'], newProjectId);
      }
      if ('captionDocuments' in updatedDoc['visual']) {
        vExtra['captionDocuments'] = rewriteCaptionDocumentsMap(
          updatedDoc['visual']['captionDocuments'],
          newProjectId,
        );
      }
      updatedDoc['visual'] = rewriteDocSection(updatedDoc['visual'], newProjectId, vExtra);
    }
    if ('lookInstances' in updatedDoc && isPlainObject(updatedDoc['lookInstances'])) {
      updatedDoc['lookInstances'] = rewriteDocSection(updatedDoc['lookInstances'], newProjectId);
    }
  }

  const updatedLook =
    lookInstancesObj === null ? null : rewriteDocSection(lookInstancesObj, newProjectId);
  return { document: updatedDoc, lookInstances: updatedLook };
}
