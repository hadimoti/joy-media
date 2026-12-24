// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssetRecordV1 } from '@joy-media/project-schema';
import { MissingMediaSection } from './MissingMediaSection.js';
import * as folderPreview from './folder-media-preview.js';
import type { MissingMediaEntry } from './missing-media.js';
import type { MissingMediaHost } from './missing-media-host.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function entriesOf(count: number): MissingMediaEntry[] {
  return Array.from({ length: count }, (_, index) => {
    const record: AssetRecordV1 = {
      id: `asset-${index}`,
      kind: 'video',
      displayName: `clip-${index}.mp4`,
      sha256: 'a'.repeat(64),
      bytes: 1024,
      descriptor: { mimeType: 'video/mp4' },
    };
    return { assetId: `asset-${index}`, record };
  });
}

/** Only `list` is exercised here; the relink and match calls belong to the desktop specs. */
function hostWith(entries: readonly MissingMediaEntry[]): MissingMediaHost {
  return {
    list: async () => entries,
  } as unknown as MissingMediaHost;
}

interface SectionProps {
  readonly projectId?: string;
  readonly revision?: string;
  readonly reviewRequested?: boolean;
  readonly reviewTargetAssetId?: string;
  readonly onReviewRequestHandled?: () => void;
}

function section(host: MissingMediaHost, props: SectionProps) {
  return (
    <MissingMediaSection
      host={host}
      projectId={props.projectId ?? 'project-a'}
      revision={props.revision ?? 'r1'}
      reviewRequested={props.reviewRequested}
      reviewTargetAssetId={props.reviewTargetAssetId}
      onReviewRequestHandled={props.onReviewRequestHandled}
    />
  );
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

async function mount(host: MissingMediaHost, props: SectionProps = {}): Promise<HTMLDivElement> {
  const mounted = document.createElement('div');
  document.body.appendChild(mounted);
  const nextRoot = createRoot(mounted);
  root = nextRoot;
  container = mounted;
  await act(async () => {
    nextRoot.render(section(host, props));
  });
  await act(async () => undefined);
  return mounted;
}

/** Re-renders the mounted section with new props, as the editor does after an edit or a request. */
async function rerender(host: MissingMediaHost, props: SectionProps): Promise<void> {
  const current = root;
  await act(async () => {
    current?.render(section(host, props));
  });
  await act(async () => undefined);
}

async function unmount(): Promise<void> {
  const current = root;
  await act(async () => current?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
}

function buttonNamed(scope: ParentNode, label: string): HTMLButtonElement | undefined {
  return Array.from(scope.querySelectorAll('button')).find(
    (button) => (button.getAttribute('aria-label') ?? button.textContent?.trim()) === label,
  );
}

async function chooseFiles(files: readonly File[]): Promise<void> {
  const input = document.querySelector<HTMLInputElement>(
    'input[aria-label="Match files to missing media"]',
  );
  if (input === null) throw new Error('Match files input was not rendered');
  Object.defineProperty(input, 'files', { configurable: true, value: files });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

const HIDE_LABEL = 'Hide missing media for this session';

afterEach(async () => {
  await unmount();
  vi.restoreAllMocks();
});

describe('MissingMediaSection banner', () => {
  it('shows one slim banner with the count and a Review button', async () => {
    const mounted = await mount(hostWith(entriesOf(3)));
    const banner = mounted.querySelector('.missing-media-banner');
    expect(banner?.textContent).toContain('3 files are missing from this project');
    expect(
      Array.from(banner?.querySelectorAll('button') ?? []).map(
        (button) => button.getAttribute('aria-label') ?? button.textContent?.trim(),
      ),
    ).toEqual(['Review', HIDE_LABEL]);
  });

  it('uses the singular for one missing file and shows nothing when none are missing', async () => {
    const one = await mount(hostWith(entriesOf(1)));
    expect(one.querySelector('.missing-media-banner')?.textContent).toContain(
      '1 file is missing from this project',
    );
    await unmount();

    const none = await mount(hostWith([]));
    expect(none.querySelector('section.missing-media')).toBeNull();
  });

  it('hides for the session when its close control is pressed, and stays hidden on remount', async () => {
    const host = hostWith(entriesOf(2));
    const first = await mount(host);
    const close = buttonNamed(first, HIDE_LABEL);
    expect(close).toBeDefined();
    await act(async () => close?.click());
    expect(first.querySelector('.missing-media-banner')).toBeNull();
    await unmount();

    const remounted = await mount(host);
    expect(remounted.querySelector('section.missing-media')).toBeNull();
    await unmount();

    const otherSession = await mount(hostWith(entriesOf(2)));
    expect(otherSession.querySelector('.missing-media-banner')).not.toBeNull();
  });

  it('brings a hidden banner back when the missing set changes', async () => {
    let entries = entriesOf(2);
    const host = { list: async () => entries } as unknown as MissingMediaHost;
    const mounted = await mount(host);
    await act(async () => buttonNamed(mounted, HIDE_LABEL)?.click());
    expect(mounted.querySelector('.missing-media-banner')).toBeNull();

    entries = entriesOf(3);
    await rerender(host, { revision: 'r2' });
    expect(mounted.querySelector('.missing-media-banner')?.textContent).toContain(
      '3 files are missing from this project',
    );
  });

  it('brings a hidden banner back when another project is open, even with the same missing set', async () => {
    const host = hostWith(entriesOf(2));
    const mounted = await mount(host, { projectId: 'project-a' });
    await act(async () => buttonNamed(mounted, HIDE_LABEL)?.click());
    expect(mounted.querySelector('.missing-media-banner')).toBeNull();

    await rerender(host, { projectId: 'project-b', revision: 'r2' });
    expect(mounted.querySelector('.missing-media-banner')).not.toBeNull();
  });
});

describe('MissingMediaSection review dialog', () => {
  it('does not offer a shared stored file for an unresolved imported identity', async () => {
    const id = 'unresolved-import-fixture';
    const record = {
      id,
      kind: 'image',
      displayName: 'Missing',
      originalIdentity: { state: 'unresolved-import' },
    } as AssetRecordV1;
    const mounted = await mount(
      hostWith([{ assetId: id, record, state: 'unverified', reason: 'unresolved-import' }]),
    );
    await act(async () => buttonNamed(mounted, 'Review')?.click());
    const dialog = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Missing media"]',
    )!;
    expect(buttonNamed(dialog, 'Use stored file')).toBeUndefined();
    expect(dialog.textContent).toContain('imported original cannot be verified');
    expect(
      dialog.querySelector('input[aria-label="Use a different file for Missing"]'),
    ).not.toBeNull();
  });
  it('explains an unavailable folder preview without claiming a stored file exists', async () => {
    const entry: MissingMediaEntry = {
      ...entriesOf(1)[0]!,
      state: 'unverified',
      reason: 'folder-unavailable',
    };
    const mounted = await mount(hostWith([entry]));
    await act(async () => buttonNamed(mounted, 'Review')?.click());
    const dialog = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Missing media"]',
    )!;
    expect(dialog.textContent).toContain(
      'The saved folder original is missing, could not be verified, or exceeds the supported limits (32 MiB preview, 16 MiB exact restore).',
    );
    expect(dialog.textContent).not.toContain('A stored file exists');
    expect(dialog.textContent).toContain('Folder recovery is not available in this preview route.');
    expect(dialog.querySelector('input[aria-label^="Relink "]')).toBeNull();
    expect(dialog.querySelector('input[aria-label^="Use a different file"]')).toBeNull();
    expect(buttonNamed(dialog, 'Use stored file')).toBeUndefined();
  });

  it('exposes a working replacement file picker on folder-backed desktop projects when a saved folder original is unavailable (BUG-P11-JC-19)', async () => {
    vi.spyOn(folderPreview, 'supportsFolderStreamImport').mockReturnValue(true);
    const entry: MissingMediaEntry = {
      ...entriesOf(1)[0]!,
      state: 'unverified',
      reason: 'folder-unavailable',
      folderRecoveryUnavailable: true,
    };
    const useDifferentFile = vi.fn<MissingMediaHost['useDifferentFile']>(async () => ({
      ok: true as const,
      replacementId: 'folder-import-' + 'a'.repeat(32),
      clipCount: 1,
      repointed: ['Timeline clip 1'],
      leftUnchanged: [],
    }));
    const mounted = await mount({
      ...hostWith([entry]),
      useDifferentFile,
      isEntryCurrent: () => true,
    });
    await act(async () => buttonNamed(mounted, 'Review')?.click());
    const dialog = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Missing media"]',
    )!;
    expect(dialog.textContent).not.toContain(
      'Folder recovery is not available in this preview route.',
    );
    const picker = dialog.querySelector<HTMLInputElement>(
      'input[type="file"][aria-label="Choose replacement file for clip-0.mp4"]',
    );
    expect(picker).not.toBeNull();
    const file = new File(['video-bytes'], 'v123-hero-3d.mp4', { type: 'video/mp4' });
    Object.defineProperty(picker!, 'files', { configurable: true, value: [file] });
    await act(async () => picker!.dispatchEvent(new Event('change', { bubbles: true })));
    expect(useDifferentFile).toHaveBeenCalledTimes(1);
    expect(useDifferentFile.mock.calls[0]?.[0]).toEqual(entry);
    expect(useDifferentFile.mock.calls[0]?.[1]).toBe(file);
  });

  it('offers only exact original restore for a restorable saved folder row', async () => {
    const entry: MissingMediaEntry = {
      ...entriesOf(1)[0]!,
      state: 'unverified',
      reason: 'folder-unavailable',
      folderRecoveryUnavailable: true,
      folderExactRestoreRevision: 'r1',
    };
    const mounted = await mount(hostWith([entry]));
    await act(async () => buttonNamed(mounted, 'Review')?.click());
    const dialog = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Missing media"]',
    )!;
    expect(dialog.textContent).toContain('Restore exact original');
    expect(dialog.querySelector('input[aria-label^="Relink "]')).not.toBeNull();
    expect(dialog.querySelector('input[aria-label^="Use a different file"]')).toBeNull();
    expect(buttonNamed(dialog, 'Use stored file')).toBeUndefined();
  });

  it('shows a refused exact-folder restore warning without exposing legacy replacement actions', async () => {
    const entry: MissingMediaEntry = {
      ...entriesOf(1)[0]!,
      state: 'unverified',
      reason: 'folder-unavailable',
      folderRecoveryUnavailable: true,
      folderExactRestoreRevision: 'r1',
    };
    const relink = vi.fn(async () => ({ ok: false as const, reason: 'hash-mismatch' as const }));
    const mounted = await mount({ ...hostWith([entry]), relink, isEntryCurrent: () => true });
    await act(async () => buttonNamed(mounted, 'Review')?.click());
    const dialog = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Missing media"]',
    )!;
    const input = dialog.querySelector<HTMLInputElement>('input[aria-label^="Relink "]')!;
    const file = new File(['wrong'], 'wrong.wav', { type: 'audio/wav' });
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
    expect(relink).toHaveBeenCalledWith(entry, file);
    expect(dialog.textContent).toContain('The chosen file does not match the original checksum.');
    expect(dialog.querySelector('input[aria-label^="Use a different file"]')).toBeNull();
    expect(buttonNamed(dialog, 'Use stored file')).toBeUndefined();
  });

  it('does not offer batch or cache recovery for a catalog-unchecked folder row', async () => {
    const entries = entriesOf(2).map((entry) => ({
      ...entry,
      state: 'unverified' as const,
      reason: 'catalog-unchecked' as const,
      folderRecoveryUnavailable: true as const,
    }));
    const mounted = await mount(hostWith(entries));
    await act(async () => buttonNamed(mounted, 'Review')?.click());
    const dialog = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Missing media"]',
    )!;
    expect(dialog.textContent).toContain('catalog did not answer');
    expect(dialog.querySelector('input[aria-label^="Relink "]')).toBeNull();
    expect(dialog.querySelector('input[aria-label="Match files to missing media"]')).toBeNull();
    expect(dialog.querySelector('input[aria-label^="Use a different file"]')).toBeNull();
  });

  it('lists one tidy row per file and has exactly one gold button', async () => {
    const mounted = await mount(hostWith(entriesOf(12)));
    const review = buttonNamed(mounted, 'Review');
    expect(review).toBeDefined();
    await act(async () => review?.click());

    const dialog = document.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Missing media"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog?.querySelectorAll('.missing-media-row')).toHaveLength(12);
    expect(dialog?.querySelector('[data-missing-asset-id="asset-0"]')?.textContent).toContain(
      'clip-0.mp4',
    );

    const gold = Array.from(document.querySelectorAll('.asset-import-btn'));
    expect(gold).toHaveLength(1);
    expect(gold[0]?.textContent).toContain('Match files');

    const relinks = Array.from(dialog?.querySelectorAll('.missing-media-relink') ?? []);
    expect(relinks).toHaveLength(12);
    expect(relinks.every((label) => label.textContent?.trim() === 'Relink')).toBe(true);
    expect(dialog?.querySelector('input[aria-label="Relink clip-3.mp4"]')).not.toBeNull();
  });

  it('closes on Escape', async () => {
    const mounted = await mount(hostWith(entriesOf(2)));
    await act(async () => buttonNamed(mounted, 'Review')?.click());
    expect(document.querySelector('[role="dialog"][aria-label="Missing media"]')).not.toBeNull();

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(document.querySelector('[role="dialog"][aria-label="Missing media"]')).toBeNull();
    expect(mounted.querySelector('.missing-media-banner')).not.toBeNull();
  });

  it('relinks with the current entry returned by matching, even when React state is stale', async () => {
    const staleEntries = entriesOf(2);
    const currentEntries = entriesOf(2).map((entry) => ({
      ...entry,
      record: { ...entry.record, displayName: `current-${entry.record.displayName}` },
    }));
    const file = new File(['clip'], 'current.mp4', { type: 'video/mp4' });
    const host = {
      list: async () => staleEntries,
      matchFiles: async () => ({
        matches: [
          {
            assetId: currentEntries[0]!.assetId,
            entry: currentEntries[0]!,
            file,
            fileName: file.name,
          },
        ],
        unmatchedFileNames: [],
        unresolvedAssetIds: [currentEntries[1]!.assetId],
      }),
      relink: vi.fn(async () => ({ ok: true as const })),
    } as unknown as MissingMediaHost;
    const mounted = await mount(host);
    await act(async () => buttonNamed(mounted, 'Review')?.click());

    await chooseFiles([file]);

    expect(host.relink).toHaveBeenCalledWith(currentEntries[0], file);
  });

  it.each(['stale-kept', 'folder-restore-unconfirmed'] as const)(
    'retains the single-file %s outcome when refresh removes its folder row',
    async (reason) => {
      const entry: MissingMediaEntry = {
        ...entriesOf(1)[0]!,
        state: 'unverified',
        reason: 'folder-unavailable',
        folderRecoveryUnavailable: true,
        folderExactRestoreRevision: 'r1',
      };
      const list = vi
        .fn<MissingMediaHost['list']>()
        .mockResolvedValueOnce([entry])
        .mockResolvedValue([]);
      const relink = vi.fn(async () => ({ ok: false as const, reason }));
      const mounted = await mount({
        ...hostWith([entry]),
        list,
        relink,
        isEntryCurrent: () => true,
      });
      await act(async () => buttonNamed(mounted, 'Review')?.click());
      const input = document.querySelector<HTMLInputElement>('input[aria-label^="Relink "]')!;
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: [new File(['original'], 'clip.mp4')],
      });
      await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
      expect(relink).toHaveBeenCalledTimes(1);
      expect(list).toHaveBeenCalledTimes(2);
      expect(document.querySelector('input[aria-label^="Relink "]')).toBeNull();
      const text = document.body.textContent!;
      expect(text).toContain(
        reason === 'stale-kept'
          ? 'The file was stored, but the project changed'
          : 'Folder restoration could not be confirmed.',
      );
      expect(text).not.toContain('The original is unchanged.');
    },
  );

  it('enables batch controls for a large match absent from the displayed entries and retains earlier confirmed restores on cancel', async () => {
    vi.spyOn(folderPreview, 'supportsFolderStreamRecovery').mockReturnValue(true);
    const displayed = entriesOf(2);
    const files = [new File(['large'], 'fresh.wav'), new File(['small'], 'small.wav')];
    Object.defineProperty(files[0]!, 'size', { value: 17 * 1024 * 1024 });
    const actual = displayed.map((entry, index): MissingMediaEntry => ({
      ...entry,
      assetId: 'fresh-' + index,
      record: { ...entry.record, id: 'fresh-' + index, bytes: files[index]!.size },
      reason: 'folder-unavailable',
      folderExactRestoreRevision: 'r1',
      folderRecoveryUnavailable: true,
    }));
    let resolveSmall!: (value: { ok: false; reason: 'cancelled' }) => void;
    const pendingSmall = new Promise<{ ok: false; reason: 'cancelled' }>((resolve) => {
      resolveSmall = resolve;
    });
    const relink = vi.fn<MissingMediaHost['relink']>(async (entry, _file, controls) => {
      expect(controls?.signal).toBeDefined();
      if (entry.assetId === actual[0]!.assetId) {
        controls?.onProgress?.('uploading', 4 * 1024 * 1024, files[0]!.size);
        return { ok: true, cleanupWarning: true };
      }
      controls?.signal?.addEventListener(
        'abort',
        () => resolveSmall({ ok: false, reason: 'cancelled' }),
        { once: true },
      );
      return pendingSmall;
    });
    const matchFiles = vi.fn<MissingMediaHost['matchFiles']>(async (_files, signal) => {
      expect(signal).toBeDefined();
      return {
        matches: actual.map((entry, index) => ({
          entry,
          assetId: entry.assetId,
          file: files[index]!,
          fileName: files[index]!.name,
        })),
        unmatchedFileNames: [],
        unresolvedAssetIds: [],
      };
    });
    const host = { ...hostWith(displayed), matchFiles, relink };
    const mounted = await mount(host);
    await act(async () => buttonNamed(mounted, 'Review')?.click());
    await chooseFiles(files);
    expect(relink).toHaveBeenCalledTimes(2);
    const cancel = buttonNamed(document, 'Cancel restore');
    expect(cancel).toBeDefined();
    await act(async () => cancel?.click());
    const text = document.body.textContent!;
    expect(text).toContain('Relinked 1 of 2 matched file(s).');
    expect(text).toContain('Batch recovery cancelled. Confirmed originals are retained.');
    expect(text).toContain(
      'Temporary upload cleanup could not be confirmed for 1 restored file(s).',
    );
    expect(text).not.toContain('not relinked because the project changed');
  });
  it('reports cancellation even when the last selected match has a confirmed receipt', async () => {
    vi.spyOn(folderPreview, 'supportsFolderStreamRecovery').mockReturnValue(true);
    const displayed = entriesOf(2),
      file = new File(['large'], 'large.wav');
    Object.defineProperty(file, 'size', { value: 17 * 1024 * 1024 });
    let complete!: (value: { ok: true }) => void;
    const pending = new Promise<{ ok: true }>((resolve) => {
      complete = resolve;
    });
    const relink = vi.fn<MissingMediaHost['relink']>(async (_entry, _file, controls) => {
      controls?.signal?.addEventListener('abort', () => complete({ ok: true }), { once: true });
      return pending;
    });
    const host = {
      ...hostWith(displayed),
      matchFiles: async () => ({
        matches: [
          { entry: displayed[0]!, assetId: displayed[0]!.assetId, file, fileName: file.name },
        ],
        unmatchedFileNames: [],
        unresolvedAssetIds: [],
      }),
      relink,
    };
    const mounted = await mount(host);
    await act(async () => buttonNamed(mounted, 'Review')?.click());
    await chooseFiles([file]);
    await act(async () => buttonNamed(document, 'Cancel restore')?.click());
    expect(document.body.textContent).toContain('Relinked 1 of 1 matched file(s).');
    expect(document.body.textContent).toContain(
      'Batch recovery cancelled. Confirmed originals are retained.',
    );
  });
  it('reports batch unconfirmed and kept outcomes after rows disappear on refresh', async () => {
    const entries: MissingMediaEntry[] = entriesOf(3).map((entry) => ({
      ...entry,
      state: 'unverified',
      reason: 'folder-unavailable',
      folderRecoveryUnavailable: true,
      folderExactRestoreRevision: 'r1',
    }));
    const files = entries.map((entry) => new File(['original'], entry.record.displayName));
    const list = vi
      .fn<MissingMediaHost['list']>()
      .mockResolvedValueOnce(entries)
      .mockResolvedValue([]);
    const host = {
      list,
      matchFiles: async () => ({
        matches: entries.map((entry, index) => ({
          assetId: entry.assetId,
          entry,
          file: files[index]!,
          fileName: files[index]!.name,
        })),
        unmatchedFileNames: [],
        unresolvedAssetIds: [],
      }),
      relink: vi.fn(async (entry: MissingMediaEntry) =>
        entry.assetId === entries[0]!.assetId
          ? { ok: false as const, reason: 'folder-restore-unconfirmed' as const }
          : entry.assetId === entries[1]!.assetId
            ? { ok: false as const, reason: 'stale-kept' as const }
            : { ok: true as const },
      ),
    } as unknown as MissingMediaHost;
    const mounted = await mount(host);
    await act(async () => buttonNamed(mounted, 'Review')?.click());
    await chooseFiles(files);
    expect(host.relink).toHaveBeenCalledTimes(3);
    expect(list).toHaveBeenCalledTimes(2);
    const text = document.body.textContent!;
    expect(text).toContain('Relinked 1 of 3 matched file(s).');
    expect(text).toContain('1 stored and kept, but the project changed');
    expect(text).toContain(
      '1 folder restoration(s) could not be confirmed. Refresh the missing-media list and retry the same original if needed.',
    );
  });

  it('continues a batch when one matched file becomes unreadable during relink', async () => {
    const entries = entriesOf(2);
    const first = new File(['first'], 'locked.mp4', { type: 'video/mp4' });
    const second = new File(['second'], 'readable.mp4', { type: 'video/mp4' });
    const host = {
      list: async () => entries,
      matchFiles: async () => ({
        matches: [
          {
            assetId: entries[0]!.assetId,
            entry: entries[0]!,
            file: first,
            fileName: first.name,
          },
          {
            assetId: entries[1]!.assetId,
            entry: entries[1]!,
            file: second,
            fileName: second.name,
          },
        ],
        unmatchedFileNames: [],
        unresolvedAssetIds: [],
      }),
      relink: vi.fn(async (entry: MissingMediaEntry) => {
        if (entry.assetId === entries[0]!.assetId)
          throw new DOMException('The file cannot be read', 'NotReadableError');
        return { ok: true as const };
      }),
    } as unknown as MissingMediaHost;
    const mounted = await mount(host);
    await act(async () => buttonNamed(mounted, 'Review')?.click());

    await chooseFiles([first, second]);

    expect(host.relink).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('Relinked 1 of 2 matched file(s).');
    expect(document.body.textContent).toContain('No missing media matches: locked.mp4.');
  });

  it('says why a different file of another kind was not used instead of doing nothing', async () => {
    const entries = entriesOf(1);
    const picture = new File(['picture'], 'picture.jpg', { type: 'image/jpeg' });
    const host = {
      list: async () => entries,
      relink: vi.fn(async () => ({ ok: false as const, reason: 'size-mismatch' as const })),
      useDifferentFile: vi.fn(async () => {
        throw new Error('selected asset type image/jpeg does not match video media');
      }),
    } as unknown as MissingMediaHost;
    const mounted = await mount(host);
    await act(async () => buttonNamed(mounted, 'Review')?.click());

    const pick = async (label: string): Promise<void> => {
      const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
      if (input === null) throw new Error(`${label} input was not rendered`);
      Object.defineProperty(input, 'files', { configurable: true, value: [picture] });
      await act(async () => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };
    await pick('Relink clip-0.mp4');
    await pick('Use a different file for clip-0.mp4');

    expect(host.useDifferentFile).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('picture.jpg was not used.');
    expect(document.body.textContent).toContain('does not match video media');
    expect(document.body.textContent).toContain('The original is unchanged.');
  });

  it('returns focus to the Review button on close, and Escape does not reach other listeners', async () => {
    const mounted = await mount(hostWith(entriesOf(2)));
    const review = buttonNamed(mounted, 'Review');
    expect(review).toBeDefined();
    review?.focus();
    await act(async () => review?.click());

    const elsewhere = vi.fn();
    window.addEventListener('keydown', elsewhere);
    try {
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      });
      expect(document.querySelector('[role="dialog"][aria-label="Missing media"]')).toBeNull();
      expect(document.activeElement).toBe(review);
      expect(elsewhere).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', elsewhere);
    }
  });

  it('the export Relink opens the Review dialog and shows the banner again when it was hidden', async () => {
    const host = hostWith(entriesOf(2));
    const mounted = await mount(host);
    await act(async () => buttonNamed(mounted, HIDE_LABEL)?.click());
    expect(mounted.querySelector('.missing-media-banner')).toBeNull();

    const handled = vi.fn();
    await rerender(host, { reviewRequested: true, onReviewRequestHandled: handled });

    expect(handled).toHaveBeenCalledTimes(1);
    expect(mounted.querySelector('.missing-media-banner')).not.toBeNull();
    expect(document.querySelector('[role="dialog"][aria-label="Missing media"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-missing-asset-id]')).toHaveLength(2);
  });
});

it('focuses the requested missing asset when the timeline asks to relink it', async () => {
  const host = hostWith(entriesOf(2));
  const requested = { reviewTargetAssetId: 'asset-1' };
  const mounted = document.createElement('div');
  document.body.appendChild(mounted);
  container = mounted;
  root = createRoot(mounted);
  await act(async () => {
    root?.render(
      <MissingMediaSection
        host={host}
        projectId="project-a"
        revision="r1"
        reviewRequested
        {...requested}
      />,
    );
  });
  await act(async () => undefined);
  const target = document.querySelector<HTMLInputElement>('input[aria-label="Relink clip-1.mp4"]');
  expect(target).not.toBeNull();
  expect(document.activeElement).toBe(target);
});

it('does not show an old project result after switching projects while its media scan is pending', async () => {
  let finishOld!: (entries: readonly MissingMediaEntry[]) => void;
  const oldHost = {
    list: () =>
      new Promise<readonly MissingMediaEntry[]>((resolve) => {
        finishOld = resolve;
      }),
  } as unknown as MissingMediaHost;
  const newEntries = entriesOf(1).map((entry) => ({
    ...entry,
    assetId: 'new-asset',
    record: { ...entry.record, displayName: 'new.mp4' },
  }));
  const newHost = hostWith(newEntries);
  await mount(oldHost);
  await rerender(newHost, { projectId: 'project-b' });
  await act(async () => buttonNamed(document, 'Review')?.click());
  await act(async () => {
    finishOld(entriesOf(2));
  });
  const dialog = document.querySelector('[role="dialog"][aria-label="Missing media"]');
  expect(dialog?.textContent).toContain('new.mp4');
  expect(dialog?.textContent).not.toContain('clip-1.mp4');
});

it('retargets a later request and leaves generic Review untargeted', async () => {
  const host = hostWith(entriesOf(2));
  await mount(host, { reviewRequested: true, reviewTargetAssetId: 'asset-0' });
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Relink clip-0.mp4');
  await rerender(host, { reviewRequested: false });
  await rerender(host, { reviewRequested: true, reviewTargetAssetId: 'asset-1' });
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Relink clip-1.mp4');
  await rerender(host, { reviewRequested: false });
  await act(async () => buttonNamed(document, 'Close missing media')?.click());
  await act(async () => buttonNamed(document, 'Review')?.click());
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Missing media');
});
