import { sha256OfBlob } from './blob-sha256.js';
import type { EditorSession } from './editor-session.js';
import {
  folderMediaPreview,
  importFolderMedia,
  inspectFolderMediaImport,
} from './folder-media-preview.js';
import type { ConfirmedLibraryFolderPublication } from './owned-library-import.js';
import { addThreeDRenderLayer, type ThreeDRenderLayerInsertion } from './three-d-render-layer.js';

interface FolderRenderTarget {
  readonly projectId: string;
  readonly confirmedRevision: string | undefined;
  readonly blob: Blob;
  readonly current: () => boolean;
  readonly record: (publication: ConfirmedLibraryFolderPublication, attached: boolean) => boolean;
  readonly uncertain: (error: Error) => void;
}

/** Resolve the authoritative store before inserting the layer. The native import
 * receipt owns the original independently of subsequent editor save or undo. */
export async function addProjectThreeDRenderLayer({
  folder,
  beforeDispatch,
  ...input
}: Omit<Parameters<typeof addThreeDRenderLayer>[0], 'session' | 'beforeDispatch'> & {
  readonly session: EditorSession;
  readonly folder?: FolderRenderTarget;
  readonly beforeDispatch: (assetId: string) => void;
}): Promise<
  ThreeDRenderLayerInsertion & {
    readonly cleanupWarning: boolean;
    readonly receiptPersistenceWarning: boolean;
  }
> {
  const { session, asset } = input;
  const legacy = async () => ({
    ...(await addThreeDRenderLayer({
      ...input,
      beforeDispatch: () => beforeDispatch(asset.assetId),
    })),
    cleanupWarning: false,
    receiptPersistenceWarning: false,
  });
  if (!folder) return legacy();

  const { projectId, blob, confirmedRevision } = folder;
  const editorRevision = session.projectRevisionId;
  const current = () => folder.current() && session.projectRevisionId === editorRevision;
  const check = () => {
    if (!current()) throw new Error('The project changed while adding the 3D render.');
  };
  check();
  const disposition = await inspectFolderMediaImport(projectId);
  check();
  if (disposition.kind === 'unbound') return legacy();
  if (disposition.kind !== 'ready' || disposition.revision !== confirmedRevision)
    throw new Error(
      'The saved project changed or is unavailable. Reopen it before adding the 3D render.',
    );
  if (
    asset.mimeType !== 'image/png' ||
    blob.type !== 'image/png' ||
    blob.size !== asset.bytes ||
    blob.size < 1 ||
    blob.size > 32 * 1024 * 1024
  ) {
    throw new Error('The 3D render must be a PNG no larger than 32 MiB.');
  }
  // Keep the ID disjoint from the reserved stock proposal prefix.
  const id = 'folder-import-3' + crypto.randomUUID().replaceAll('-', '').slice(1);
  let publication: ConfirmedLibraryFolderPublication | undefined;
  let receiptPersistenceWarning = false;
  try {
    const insertion = await addThreeDRenderLayer({
      ...input,
      asset: { ...asset, assetId: id },
      persist: async () => {
        const sha256 = await sha256OfBlob(blob);
        check();
        const original = {
          id,
          projectId,
          kind: 'image' as const,
          displayName: asset.displayName,
          sha256,
          bytes: blob.size,
          descriptor: { mimeType: asset.mimeType },
          createdAt: Date.now(),
          cloudBacked: false,
        };
        const outcome = await importFolderMedia(
          projectId,
          confirmedRevision,
          {
            id,
            kind: original.kind,
            displayName: original.displayName,
            sha256,
            bytes: blob.size,
            mimeType: asset.mimeType,
          },
          blob,
          current,
        );
        if (outcome === 'unconfirmed') {
          const error = new Error(
            `Folder publication unconfirmed for ${id}; reconcile before retrying`,
          );
          folder.uncertain(error);
          throw error;
        }
        if (outcome !== 'restored' && outcome !== 'restored-cleanup-pending')
          throw new Error('The project could not verify the 3D render. No layer was added.');
        publication = {
          kind: 'confirmed',
          projectId,
          revision: confirmedRevision,
          asset: original,
          ...(outcome === 'restored-cleanup-pending' ? { cleanupWarning: true } : {}),
        };
        if (!folder.record(publication, false)) {
          receiptPersistenceWarning = true;
          throw new Error('Publication receipt persistence needs reconciliation.');
        }
        check();
        const proof = await folderMediaPreview(
          projectId,
          original,
          [{ sha256, bytes: original.bytes }],
          'probe',
        );
        if (proof.kind !== 'available') throw new Error('The saved 3D render could not be read.');
        check();
        return { sha256 };
      },
      beforeDispatch: () => {
        check();
        beforeDispatch(id);
      },
    });
    receiptPersistenceWarning = publication !== undefined && !folder.record(publication, true);
    return {
      ...insertion,
      cleanupWarning: publication?.cleanupWarning === true,
      receiptPersistenceWarning,
    };
  } catch (reason) {
    if (!publication) throw reason;
    // The verified original may be shared or a save may already be in progress.
    // Leave the native receipt intact and keep the unattached ledger entry.
    throw new Error(
      `Verified 3D render ${id} retained. ${receiptPersistenceWarning ? 'Publication receipt persistence needs reconciliation. ' : ''}Check project recovery before retrying.${publication.cleanupWarning ? ' Staging cleanup pending.' : ''}`,
      { cause: reason },
    );
  }
}
