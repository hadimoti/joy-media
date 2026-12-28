import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CheckIcon,
  CloseIcon,
  FilmIcon,
  FolderIcon,
  ImageIcon,
  RefreshIcon,
  SpeakerOnIcon,
  WarningIcon,
} from './icons.js';
import {
  canExactRelink,
  canDifferentFile,
  canFolderStreamReplace,
  requiresFolderRecovery,
  type MissingMediaEntry,
} from './missing-media.js';
import { RELINK_REFUSAL_MESSAGES } from './media-relink.js';
import type {
  MissingMediaHost,
  UseDifferentFileOutcome,
  UseDifferentFileRefusal,
} from './missing-media-host.js';
import { SHIPPED_SAMPLES } from './shipped-samples.js';
import { isUnresolvedImportedOriginal } from './media-identity.js';
import {
  MAX_RESTORE_BYTES,
  supportsFolderStreamRecovery,
  supportsFolderStreamReplacement,
  supportsFolderStreamingPreview,
  folderReplacementLimit,
} from './folder-media-preview.js';

/** Why a row is listed, when it is more than a file that is not stored here. */
const STATE_TEXT: Readonly<Record<NonNullable<MissingMediaEntry['state']>, string>> = {
  unverified: 'A stored file exists but cannot be verified as this media; it is kept unused.',
  undeclared: 'The project has no record of this file, so no stored file is trusted for it.',
  copying: 'The sample copy is still in progress.',
};

/** Why a row the records alone would show is listed: the catalog was not read in time. */
const CATALOG_UNCHECKED_TEXT =
  'The media catalog did not answer in time, so this media could not be verified.';

/**
 * Banners hidden with their close control, keyed by the project and the missing set they were hidden
 * for. Hiding lasts for the editor session: a remount with the same set stays hidden. The banner comes
 * back as soon as the set changes, including when another project's missing set is shown.
 */
const hiddenForMissingSet = new WeakMap<MissingMediaHost, string>();

function missingSetKey(projectId: string, entries: readonly MissingMediaEntry[]): string {
  return JSON.stringify([projectId, entries.map((entry) => entry.assetId).sort()]);
}

function missingKindIcon(kind: MissingMediaEntry['record']['kind']) {
  if (kind === 'video') return <FilmIcon />;
  if (kind === 'image') return <ImageIcon />;
  if (kind === 'audio') return <SpeakerOnIcon />;
  return <FolderIcon />;
}

function missingCountText(count: number): string {
  return `${count} ${count === 1 ? 'file is' : 'files are'} missing from this project`;
}

/**
 * Missing media in the Assets panel: one slim banner above the media list, and a
 * Review dialog with one row per file. A file that does not match the recorded
 * checksum is refused, with an explicit "Use different file" option that never
 * replaces the original.
 */
export function MissingMediaSection({
  host,
  projectId,
  revision,
  onChanged,
  reviewRequested = false,
  reviewTargetAssetId,
  onReviewRequestHandled,
}: {
  readonly host: MissingMediaHost;
  /** The open project, so a banner hidden for another project's missing set is not reused. */
  readonly projectId: string;
  /** Changes whenever the project changes, so the list reloads after edits and undo. */
  readonly revision: string;
  /** Lets the editor resync the timeline and menus after a project edit. */
  readonly onChanged?: (() => void) | undefined;
  /** Set by the export dialog's Relink: shows the banner and opens the Review dialog. */
  readonly reviewRequested?: boolean | undefined;
  readonly reviewTargetAssetId?: string | undefined;
  /** Called once a request is taken, so the editor can raise the next one. */
  readonly onReviewRequestHandled?: (() => void) | undefined;
}) {
  const [entries, setEntries] = useState<readonly MissingMediaEntry[]>([]);
  const [hiddenKey, setHiddenKey] = useState(() => hiddenForMissingSet.get(host));
  const [warnings, setWarnings] = useState<Readonly<Record<string, string>>>({});
  const [message, setMessage] = useState<string | undefined>(undefined);
  const [streamingRestore, setStreamingRestore] = useState<
    'verifying' | 'uploading' | 'finalizing' | undefined
  >();
  const [streamingReplacement, setStreamingReplacement] = useState(false);
  const restoreController = useRef<AbortController | undefined>(undefined);
  useEffect(
    () => () => {
      restoreController.current?.abort();
      restoreController.current = undefined;
    },
    [projectId, host],
  );
  const [reviewOpen, setReviewOpen] = useState(false);
  const [targetAssetId, setTargetAssetId] = useState<string | undefined>();
  const projectRef = useRef({ projectId, host });
  const scopeRef = useRef({ projectId, host });
  scopeRef.current = { projectId, host };
  const reloadSequenceRef = useRef(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const reviewButtonRef = useRef<HTMLButtonElement | null>(null);

  const reload = useCallback(async () => {
    const sequence = ++reloadSequenceRef.current;
    const next = await host.list();
    if (
      scopeRef.current.projectId !== projectId ||
      scopeRef.current.host !== host ||
      sequence !== reloadSequenceRef.current
    )
      return;
    // A hidden banner returns when the missing set changes, and when another project is open.
    const stored = hiddenForMissingSet.get(host);
    if (stored !== undefined && stored !== missingSetKey(projectId, next)) {
      hiddenForMissingSet.delete(host);
    }
    setHiddenKey(hiddenForMissingSet.get(host));
    setEntries(next);
  }, [host, projectId]);

  useEffect(() => {
    void reload();
  }, [reload, revision]);

  useEffect(() => {
    if (!reviewRequested) return;
    // The export's Relink must reach the rows even when this banner was hidden.
    hiddenForMissingSet.delete(host);
    setHiddenKey(undefined);
    setTargetAssetId(reviewTargetAssetId);
    setReviewOpen(true);
    onReviewRequestHandled?.();
  }, [host, reviewRequested, reviewTargetAssetId, onReviewRequestHandled]);

  useEffect(() => {
    if (!reviewOpen) return;
    const returnFocusTo = reviewButtonRef.current;
    dialogRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      // Captured on window, as the app's other dialogs do, so Escape stops here.
      event.preventDefault();
      event.stopPropagation();
      setReviewOpen(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      // However the dialog closed, focus goes back to the Review button in the banner.
      if (returnFocusTo?.isConnected) returnFocusTo.focus();
    };
  }, [reviewOpen]);

  useEffect(() => {
    if (!reviewOpen || targetAssetId === undefined) return;
    const rows = dialogRef.current?.querySelectorAll<HTMLElement>('[data-missing-asset-id]') ?? [];
    const row = Array.from(rows).find((item) => item.dataset.missingAssetId === targetAssetId);
    row?.querySelector<HTMLInputElement>('input[type="file"]')?.focus();
  }, [reviewOpen, targetAssetId, entries]);

  useEffect(() => {
    if (projectRef.current.projectId === projectId && projectRef.current.host === host) return;
    projectRef.current = { projectId, host };
    setTargetAssetId(undefined);
    setReviewOpen(false);
    setStreamingRestore(undefined);
    setStreamingReplacement(false);
  }, [projectId, host]);

  const relinkOne = async (entry: MissingMediaEntry, file: File | undefined) => {
    if (file === undefined || !canExactRelink(entry)) return; // No unsupported recovery.
    if (restoreController.current !== undefined) return;
    const large =
      requiresFolderRecovery(entry) &&
      supportsFolderStreamRecovery() &&
      file.size > MAX_RESTORE_BYTES;
    const controller = large ? new AbortController() : undefined;
    if (controller !== undefined) {
      restoreController.current = controller;
      setStreamingRestore('verifying');
      setMessage('Verifying original ' + entry.record.displayName + '...');
    }
    let verdict;
    try {
      verdict =
        controller === undefined
          ? await host.relink(entry, file)
          : await host.relink(entry, file, {
              signal: controller.signal,
              onProgress: (phase, written, total) => {
                if (
                  restoreController.current !== controller ||
                  scopeRef.current.projectId !== projectId ||
                  scopeRef.current.host !== host
                )
                  return;
                setStreamingRestore(phase);
                setMessage(
                  phase === 'finalizing'
                    ? 'Verifying and publishing the restored original...'
                    : 'Uploading ' +
                        entry.record.displayName +
                        ': ' +
                        Math.floor((written / total) * 100) +
                        '%',
                );
              },
            });
    } catch {
      verdict = {
        ok: false as const,
        reason: large ? ('folder-restore-unconfirmed' as const) : ('read-failed' as const),
      };
    } finally {
      if (controller !== undefined && restoreController.current === controller) {
        restoreController.current = undefined;
        setStreamingRestore(undefined);
      }
    }
    if (scopeRef.current.projectId !== projectId || scopeRef.current.host !== host) return;
    if (verdict.ok) {
      setWarnings((previous) => omit(previous, entry.assetId));
      setMessage(
        (requiresFolderRecovery(entry)
          ? `Restored original ${entry.record.displayName}.`
          : `Relinked ${entry.record.displayName}.`) +
          (verdict.cleanupWarning === true
            ? ' Temporary upload cleanup could not be confirmed.'
            : ''),
      );
      await reload();
      if (scopeRef.current.projectId === projectId && scopeRef.current.host === host) onChanged?.();
      return;
    }
    const keptOrUnconfirmed =
      verdict.reason === 'stale-kept' || verdict.reason === 'folder-restore-unconfirmed';
    const warning = keptOrUnconfirmed
      ? RELINK_REFUSAL_MESSAGES[verdict.reason]
      : `${RELINK_REFUSAL_MESSAGES[verdict.reason]} The original is unchanged.`;
    setWarnings((previous) => ({ ...previous, [entry.assetId]: warning }));
    // A refresh may remove a restored row. Retain the outcome in the status line.
    if (keptOrUnconfirmed || large) setMessage(warning);
    // A row that no longer matches the project is listed again from the current documents.
    if (
      verdict.reason === 'stale-entry' ||
      verdict.reason === 'stale' ||
      verdict.reason === 'stale-kept' ||
      verdict.reason === 'folder-restore-unconfirmed'
    )
      await reload();
  };

  const override = async (
    entry: MissingMediaEntry,
    name: string,
    run: () => Promise<UseDifferentFileOutcome>,
  ) => {
    if (!canDifferentFile(entry) || restoreController.current !== undefined) return;
    let outcome: UseDifferentFileOutcome;
    try {
      outcome = await run();
    } catch (error) {
      // A file of another kind (a picture for a missing video) or an unreadable file is refused with a reason,
      // never silently.
      const reason = error instanceof Error && error.message !== '' ? ` ${error.message}.` : '';
      setMessage(`${name} was not used.${reason} The original is unchanged.`);
      return;
    }
    if (!outcome.ok) {
      setMessage(refusalText(name, outcome.reason, outcome.uses));
      return;
    }
    setWarnings((previous) => omit(previous, entry.assetId));
    setMessage(
      recoveredText(name, outcome.repointed, outcome.leftUnchanged) +
        (outcome.cleanupWarning === true
          ? ' Temporary upload cleanup could not be confirmed.'
          : ''),
    );
    await reload();
    onChanged?.();
  };

  const overrideWithFile = async (entry: MissingMediaEntry, file: File | undefined) => {
    if (file === undefined || !canDifferentFile(entry) || restoreController.current !== undefined)
      return;
    const large =
      requiresFolderRecovery(entry) &&
      (canFolderStreamReplace(entry) ||
        (supportsFolderStreamReplacement() &&
          (file.size > MAX_RESTORE_BYTES ||
            (typeof entry.record.bytes === 'number' && entry.record.bytes > MAX_RESTORE_BYTES))));
    if (!large) {
      await override(entry, file.name || 'The chosen file', () =>
        host.useDifferentFile(entry, file),
      );
      return;
    }
    const controller = new AbortController();
    const current = () =>
      scopeRef.current.projectId === projectId && scopeRef.current.host === host;
    restoreController.current = controller;
    setStreamingReplacement(true);
    setStreamingRestore('verifying');
    setMessage('Verifying replacement ' + file.name + '...');
    try {
      const outcome = await host.useDifferentFile(entry, file, {
        signal: controller.signal,
        onProgress: (phase, written, total) => {
          if (restoreController.current !== controller || !current()) return;
          setStreamingRestore(phase);
          setMessage(
            phase === 'finalizing'
              ? 'Verifying and publishing the replacement...'
              : 'Uploading ' + file.name + ': ' + Math.floor((written / total) * 100) + '%',
          );
        },
      });
      if (!current()) return;
      if (!outcome.ok) {
        setMessage(
          refusalText(file.name, outcome.reason, outcome.uses) +
            (outcome.cleanupWarning === true
              ? ' Temporary upload cleanup could not be confirmed.'
              : ''),
        );
        return;
      }
      setWarnings((previous) => omit(previous, entry.assetId));
      setMessage(
        recoveredText(file.name, outcome.repointed, outcome.leftUnchanged) +
          (outcome.cleanupWarning === true
            ? ' Temporary upload cleanup could not be confirmed.'
            : ''),
      );
      await reload();
      if (current()) onChanged?.();
    } catch {
      if (current())
        setMessage(
          'Replacement could not be confirmed. Refresh the missing-media list and retry if needed.',
        );
    } finally {
      if (restoreController.current === controller) {
        restoreController.current = undefined;
        setStreamingRestore(undefined);
        setStreamingReplacement(false);
      }
    }
  };

  const matchMany = async (files: readonly File[]) => {
    if (files.length === 0 || restoreController.current !== undefined) return;
    // Matching refreshes the host list; displayed entries cannot bound the selected files' route.
    const large =
      supportsFolderStreamRecovery() && files.some((file) => file.size > MAX_RESTORE_BYTES);
    const controller = large ? new AbortController() : undefined;
    const current = () =>
      scopeRef.current.projectId === projectId && scopeRef.current.host === host;
    if (controller !== undefined) {
      restoreController.current = controller;
      setStreamingRestore('verifying');
      setMessage('Matching selected originals...');
    }
    let relinked = 0,
      outdated = 0,
      kept = 0,
      unconfirmed = 0,
      cleanupWarnings = 0,
      cancelled = false,
      total = 0;
    const unmatchedFileNames: string[] = [];
    try {
      const candidates = files.map((file) => ({ file, fileName: file.name }));
      const result =
        controller === undefined
          ? await host.matchFiles(candidates)
          : await host.matchFiles(candidates, controller.signal);
      total = result.matches.length;
      unmatchedFileNames.push(...result.unmatchedFileNames);
      for (const match of result.matches) {
        if (!current() || controller?.signal.aborted) {
          cancelled = true;
          break;
        }
        if (!canExactRelink(match.entry)) continue;
        try {
          if (controller !== undefined) {
            setStreamingRestore('verifying');
            setMessage('Verifying original ' + match.fileName + '...');
          }
          const verdict =
            controller === undefined
              ? await host.relink(match.entry, match.file)
              : await host.relink(match.entry, match.file, {
                  signal: controller.signal,
                  onProgress: (phase, written, totalBytes) => {
                    if (restoreController.current !== controller || !current()) return;
                    setStreamingRestore(phase);
                    setMessage(
                      phase === 'finalizing'
                        ? 'Verifying and publishing the restored original...'
                        : 'Uploading ' +
                            match.fileName +
                            ': ' +
                            Math.floor((written / totalBytes) * 100) +
                            '%',
                    );
                  },
                });
          if (verdict.ok) {
            relinked++;
            if (verdict.cleanupWarning === true) cleanupWarnings++;
          } else if (verdict.reason === 'stale-kept') kept++;
          else if (verdict.reason === 'folder-restore-unconfirmed') unconfirmed++;
          else if (verdict.reason === 'cancelled') {
            cancelled = true;
            break;
          } else if (verdict.reason === 'stale-entry' || verdict.reason === 'stale') outdated++;
          if (controller?.signal.aborted) {
            cancelled = true;
            break;
          }
        } catch {
          if (controller?.signal.aborted) {
            cancelled = true;
            break;
          }
          unmatchedFileNames.push(match.fileName);
        }
      }
    } catch {
      if (controller?.signal.aborted) cancelled = true;
      else if (current()) setMessage('Selected originals could not be matched.');
      if (!cancelled) return;
    } finally {
      if (controller !== undefined && restoreController.current === controller) {
        restoreController.current = undefined;
        setStreamingRestore(undefined);
      }
    }
    if (!current()) return;
    const parts = [`Relinked ${relinked} of ${total} matched file(s).`];
    if (cancelled) parts.push('Batch recovery cancelled. Confirmed originals are retained.');
    if (outdated > 0)
      parts.push(
        `${outdated} not relinked because the project changed while matching; check those again.`,
      );
    if (kept > 0)
      parts.push(
        `${kept} stored and kept, but the project changed while restoring; check those again.`,
      );
    if (unconfirmed > 0)
      parts.push(
        `${unconfirmed} folder restoration(s) could not be confirmed. Refresh the missing-media list and retry the same original if needed.`,
      );
    if (cleanupWarnings > 0)
      parts.push(
        `Temporary upload cleanup could not be confirmed for ${cleanupWarnings} restored file(s).`,
      );
    if (unmatchedFileNames.length > 0)
      parts.push(`No missing media matches: ${unmatchedFileNames.join(', ')}.`);
    setMessage(parts.join(' '));
    await reload();
    if (relinked > 0 && current()) onChanged?.();
  };

  const showBanner = entries.length > 0 && hiddenKey !== missingSetKey(projectId, entries);
  // While the dialog is open its own status line is shown; the banner shows the
  // status only when the dialog is closed.
  const showStatus = message !== undefined && !reviewOpen;
  const banner =
    showBanner || showStatus ? (
      <section className="missing-media" aria-label="Missing media">
        {showBanner && (
          <div className="missing-media-banner">
            <span className="missing-media-banner-icon" aria-hidden="true">
              <WarningIcon />
            </span>
            <span className="missing-media-banner-text">{missingCountText(entries.length)}</span>
            <button
              ref={reviewButtonRef}
              type="button"
              className="missing-media-relink is-subtle-accent"
              onClick={() => {
                setTargetAssetId(undefined);
                setReviewOpen(true);
              }}
            >
              Review
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="Hide missing media for this session"
              title="Hide for this session"
              onClick={() => {
                const key = missingSetKey(projectId, entries);
                hiddenForMissingSet.set(host, key);
                setHiddenKey(key);
              }}
            >
              <CloseIcon />
            </button>
          </div>
        )}
        {showStatus && (
          <p className="asset-library-empty missing-media-status" role="status">
            {message}
          </p>
        )}
      </section>
    ) : null;

  const dialog = reviewOpen
    ? createPortal(
        <div
          className="missing-media-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setReviewOpen(false);
          }}
        >
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="Missing media"
            tabIndex={-1}
            className="missing-media-dialog"
          >
            <div className="missing-media-dialog-head">
              <div className="missing-media-dialog-title-wrap">
                <span className="missing-media-dialog-badge" aria-hidden="true">
                  <WarningIcon />
                </span>
                <div className="missing-media-dialog-title-copy">
                  <span className="missing-media-title">Missing media ({entries.length})</span>
                  <span className="missing-media-subtitle">
                    Locate original files or choose a replacement.
                  </span>
                </div>
              </div>
              <div className="missing-media-dialog-actions">
                {entries.filter(canExactRelink).length > 1 && (
                  <label className="asset-import-btn missing-media-match-btn">
                    <FolderIcon />
                    <span>Match files…</span>
                    <input
                      type="file"
                      multiple
                      className="sr-only"
                      aria-label="Match files to missing media"
                      onChange={(event) => {
                        const files = Array.from(event.currentTarget.files ?? []);
                        event.currentTarget.value = '';
                        void matchMany(files);
                      }}
                    />
                  </label>
                )}
                <button
                  type="button"
                  className="icon-button missing-media-close-btn"
                  aria-label="Close missing media"
                  title="Close"
                  onClick={() => setReviewOpen(false)}
                >
                  <CloseIcon />
                </button>
              </div>
            </div>
            {message !== undefined && (
              <p className="asset-library-empty missing-media-status" role="status">
                {message}
              </p>
            )}
            {streamingRestore !== undefined && streamingRestore !== 'finalizing' && (
              <button
                type="button"
                className="missing-media-relink"
                onClick={() => restoreController.current?.abort()}
              >
                {streamingReplacement ? 'Cancel replacement' : 'Cancel restore'}
              </button>
            )}
            {entries.length === 0 ? (
              <div className="missing-media-empty">
                <span className="missing-media-empty-icon" aria-hidden="true">
                  <CheckIcon />
                </span>
                <p className="asset-library-empty">Nothing is missing from this project.</p>
              </div>
            ) : (
              <ul className="missing-media-list" aria-label="Missing files">
                {entries.map((entry) => (
                  <li
                    key={entry.assetId}
                    className="missing-media-row"
                    data-missing-asset-id={entry.assetId}
                  >
                    <div className="missing-media-row-line">
                      <span className="missing-media-kind-icon" aria-hidden="true">
                        {missingKindIcon(entry.record.kind)}
                      </span>
                      <span className="missing-media-name" title={entry.record.displayName}>
                        {entry.record.displayName}
                      </span>
                      <span className="missing-media-kind">{entry.record.kind}</span>
                      {entry.state !== undefined && (
                        <span className="missing-media-state" data-missing-state={entry.state}>
                          {entry.reason === 'unresolved-import'
                            ? 'The imported original cannot be verified; choose a different file to replace it.'
                            : entry.reason === 'catalog-unchecked'
                              ? CATALOG_UNCHECKED_TEXT
                              : entry.reason === 'folder-unavailable'
                                ? entry.folderExactRestoreRevision !== undefined
                                  ? canDifferentFile(entry)
                                    ? 'The saved original is missing. Restore it or choose a different file as a separate project-owned asset (up to ' +
                                      (supportsFolderStreamReplacement() ? '5 GiB' : '16 MiB') +
                                      ').'
                                    : 'The saved original is missing. Select the exact original file to restore it; different-file replacement is not available.'
                                  : canFolderStreamReplace(entry)
                                    ? 'The original file is not stored in this project folder. Choose a file to relink or replace it.'
                                    : supportsFolderStreamRecovery()
                                      ? 'The saved folder original is missing, could not be verified, or exceeds the supported limits (5 GiB streamed preview and exact restore).'
                                      : supportsFolderStreamingPreview()
                                        ? 'The saved folder original is missing, could not be verified, or exceeds the supported limits (5 GiB streamed preview, 16 MiB exact restore).'
                                        : 'The saved folder original is missing, could not be verified, or exceeds the supported limits (32 MiB preview, 16 MiB exact restore).'
                                : STATE_TEXT[entry.state]}
                        </span>
                      )}
                      {entry.kindConflicts !== undefined && (
                        <span className="missing-media-state" data-missing-kind-conflicts="">
                          {`Cannot be recovered as ${entry.record.kind}: ${entry.kindConflicts.join(', ')} need another kind.`}
                        </span>
                      )}
                      {entry.unsupportedUses !== undefined && (
                        <span className="missing-media-state" data-missing-unsupported-uses="">
                          {`Recovery will not re-point: ${entry.unsupportedUses.join(', ')} (they keep naming the original).`}
                        </span>
                      )}
                      {!canExactRelink(entry) ? (
                        canFolderStreamReplace(entry) ? (
                          <label className="missing-media-relink is-subtle-accent">
                            <FolderIcon />
                            <span>Choose file…</span>
                            <input
                              type="file"
                              className="sr-only"
                              aria-label={`Choose replacement file for ${entry.record.displayName}`}
                              onClick={(event) => {
                                if (host.isEntryCurrent(entry)) return;
                                event.preventDefault();
                                setMessage(refusalText(entry.record.displayName, 'stale-entry'));
                                void reload();
                              }}
                              onChange={(event) => {
                                const file = event.currentTarget.files?.[0];
                                event.currentTarget.value = '';
                                void overrideWithFile(entry, file);
                              }}
                            />
                          </label>
                        ) : (
                          <span className="missing-media-state">
                            Folder recovery is not available in this preview route.
                          </span>
                        )
                      ) : (
                        <label className="missing-media-relink is-subtle-accent">
                          <FolderIcon />
                          <span>
                            {requiresFolderRecovery(entry) ? 'Restore exact original' : 'Relink'}
                          </span>
                          <input
                            type="file"
                            className="sr-only"
                            aria-label={`Relink ${entry.record.displayName}`}
                            onClick={(event) => {
                              // A row listed before the project changed opens no picker.
                              if (host.isEntryCurrent(entry)) return;
                              event.preventDefault();
                              setWarnings((previous) => ({
                                ...previous,
                                [entry.assetId]: RELINK_REFUSAL_MESSAGES['stale-entry'],
                              }));
                              void reload();
                            }}
                            onChange={(event) => {
                              const file = event.currentTarget.files?.[0];
                              event.currentTarget.value = '';
                              void relinkOne(entry, file);
                            }}
                          />
                        </label>
                      )}
                    </div>
                    {(warnings[entry.assetId] !== undefined ||
                      (canDifferentFile(entry) &&
                        !canFolderStreamReplace(entry) &&
                        (entry.state === 'unverified' || entry.state === 'undeclared'))) && (
                      <div className="missing-media-warning" role="alert">
                        {warnings[entry.assetId] !== undefined && (
                          <span className="missing-media-warning-text">
                            <WarningIcon />
                            <span>{warnings[entry.assetId]}</span>
                          </span>
                        )}
                        <div className="missing-media-warning-actions">
                          {!requiresFolderRecovery(entry) && SHIPPED_SAMPLES.has(entry.assetId) && (
                            <button
                              type="button"
                              className="missing-media-relink"
                              onClick={() =>
                                void override(entry, 'The shipped sample', () =>
                                  host.useShippedSample(entry),
                                )
                              }
                            >
                              <RefreshIcon />
                              <span>Use shipped sample</span>
                            </button>
                          )}
                          {!requiresFolderRecovery(entry) &&
                            entry.state === 'unverified' &&
                            entry.reason !== 'folder-unavailable' &&
                            !isUnresolvedImportedOriginal(entry.assetId, entry.record) && (
                              <button
                                type="button"
                                className="missing-media-relink"
                                onClick={() =>
                                  void override(entry, 'The stored file', () =>
                                    host.useCachedFile(entry),
                                  )
                                }
                              >
                                <CheckIcon />
                                <span>Use stored file</span>
                              </button>
                            )}
                          {canDifferentFile(entry) && (
                            <label className="missing-media-relink">
                              <FolderIcon />
                              <span>Use different file</span>
                              <input
                                type="file"
                                className="sr-only"
                                aria-label={`Use a different file for ${entry.record.displayName}`}
                                onClick={(event) => {
                                  // A row listed before the project changed opens no picker.
                                  if (host.isEntryCurrent(entry)) return;
                                  event.preventDefault();
                                  setMessage(refusalText(entry.record.displayName, 'stale-entry'));
                                  void reload();
                                }}
                                onChange={(event) => {
                                  const file = event.currentTarget.files?.[0];
                                  event.currentTarget.value = '';
                                  void overrideWithFile(entry, file);
                                }}
                              />
                            </label>
                          )}
                        </div>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>,
        document.body,
      )
    : null;

  if (banner === null && dialog === null) return null;
  return (
    <>
      {banner}
      {dialog}
    </>
  );
}

/** The message for a recovery that changed nothing, by its reason. */
function refusalText(
  name: string,
  reason: UseDifferentFileRefusal,
  uses: readonly string[] = [],
): string {
  switch (reason) {
    case 'cancelled':
      return name + ' was not used. Replacement cancelled before publication.';
    case 'folder-replacement-too-large':
      return (
        'This folder replacement route supports files up to ' +
        (folderReplacementLimit() > MAX_RESTORE_BYTES ? '5 GiB' : '16 MiB') +
        '. No edit was applied.'
      );
    case 'folder-replacement-same-original':
      return 'This is the exact original. Choose Restore exact original instead.';
    case 'folder-replacement-unconfirmed':
      return 'The folder import receipt could not be confirmed. No replacement edit was applied; imported bytes may have been retained.';
    case 'folder-replacement-kept':
      return 'The replacement was imported into the project, but the edit could not be applied. The original and imported bytes were kept.';
    case 'folder-recovery-unavailable':
      return 'Restoring a saved folder original is not supported by this preview route. Nothing was changed.';
    case 'empty-file':
      return 'The chosen file is empty and was not used.';
    case 'no-file':
      return `${name} is not available and was not used.`;
    case 'unresolved-import':
      return 'This imported original is unverified. Choose a different file instead.';
    case 'unsupported-only':
      return 'This media is used only by features that cannot be repointed here. Nothing was changed.';
    case 'legacy-audio-source':
      return `${name} was not used: this media is an audio source in the project's older audio settings, which recovery cannot change. Nothing was changed.`;
    case 'intrinsic-text-conflict':
      return `${name} was not used: this media ID is also used by a text title. Nothing was changed.`;
    case 'kind-conflict':
      return `${name} was not used: ${uses.join(', ')} cannot show media of this kind. Nothing was changed.`;
    case 'authored-speed-source':
      return 'A speed curve uses this original. Restore the exact original or remove the curve before choosing a different file.';
    case 'source-boundary':
      return `The existing edit needs a source range that ${name} could not verify. Nothing was changed.`;
    case 'stale-entry':
      return `${name} was not used: this row is out of date (the project changed after it was listed). Nothing was changed; review the list again.`;
    case 'stale':
      return `${name} was not used: the project changed while the file was being prepared. Nothing was changed; try again.`;
    case 'no-shared-lock':
      return `${name} was not used: this browser cannot lock its media storage across windows, so nothing was stored. Nothing was changed.`;
    case 'cache-occupied':
      return `${name} was not used: a different file is already stored under the new media id and was kept. Nothing was changed; try again.`;
    case 'read-failed':
      return `${name} could not be read and was not used. Nothing was changed.`;
    case 'write-failed':
      return `${name} could not be stored and was not used. Nothing was changed.`;
  }
}

/** The message for a recovery that applied: exactly what moved and what still names the original. */
function recoveredText(
  name: string,
  repointed: readonly string[],
  leftUnchanged: readonly string[],
): string {
  const kept = leftUnchanged.filter((label) => !label.startsWith('asset-record:'));
  return [
    `${name} is now a separate asset. Re-pointed (${repointed.length}): ${repointed.join(', ') || 'none'}.`,
    kept.length === 0
      ? 'The original record is unchanged.'
      : `Still naming the original, not re-pointed: ${kept.join(', ')}. The original record is unchanged.`,
    'Undo reverses this.',
  ].join(' ');
}

function omit(record: Readonly<Record<string, string>>, key: string): Record<string, string> {
  const next = { ...record };
  delete next[key];
  return next;
}
