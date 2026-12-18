/**
 * Unified attachment intake model for Joy Code (`6C-04`).
 *
 * Covers all four intake routes with one bounded, session-owned model:
 * - `'disk'` (file picker / OS Explorer drop)
 * - `'project-media'` (Create -> Media bin drop or picker)
 * - `'selected-clip'` (current timeline clip selection reference)
 * - `'current-frame'` (current playhead frame capture)
 *
 * Guarantees:
 * - Accepts image, video, audio, and Markdown (`image` | `video` | `audio` | `markdown`).
 * - Bounds total chip count (`MAX_COMPOSER_ATTACHMENTS`) and per-kind byte limits.
 * - Rejects missing/empty/oversized/unsupported inputs with concise diagnostics.
 * - Deduplicates identical inputs while disambiguating same-name distinct files cleanly.
 * - Marks Markdown strictly as `'untrusted-content'` (never executable/system authority).
 * - Draft ownership strictly follows `{ projectId, sessionId }`; prunes stale clip selections.
 * - Separates local reference chips from actual remote transfer payloads (consent-gated).
 */

export type UnifiedAttachmentKind = 'image' | 'video' | 'audio' | 'markdown';

export type UnifiedAttachmentSource = 'disk' | 'project-media' | 'selected-clip' | 'current-frame';

export type AttachmentTrustLevel = 'media-reference' | 'untrusted-content';

export interface UnifiedAttachmentOwner {
  readonly projectId: string;
  readonly sessionId: string;
}

export interface UnifiedAttachmentRecord {
  readonly id: string;
  readonly assetId: string;
  readonly kind: UnifiedAttachmentKind;
  readonly source: UnifiedAttachmentSource;
  readonly displayName: string;
  readonly originalName: string;
  readonly mimeType: string;
  readonly bytes: number;
  readonly durationUs?: number | undefined;
  readonly thumbnailUrl?: string | undefined;
  readonly clipId?: string | undefined;
  readonly sha256?: string | undefined;
  readonly trustLevel: AttachmentTrustLevel;
  readonly owner: UnifiedAttachmentOwner;
  /** True only when the user explicitly approved sending this item to a remote provider. */
  readonly remoteDeliveryApproved: boolean;
}

export interface UnifiedAttachmentCandidate {
  readonly assetId?: string | undefined;
  readonly source: UnifiedAttachmentSource;
  readonly name: string;
  readonly mimeType?: string | undefined;
  readonly bytes?: number | undefined;
  readonly durationUs?: number | undefined;
  readonly thumbnailUrl?: string | undefined;
  readonly clipId?: string | undefined;
  readonly sha256?: string | undefined;
  readonly kindHint?: UnifiedAttachmentKind | undefined;
  readonly missing?: boolean | undefined;
}

export interface AttachmentRejection {
  readonly name: string;
  readonly code:
    | 'MISSING_INPUT'
    | 'EMPTY_FILE'
    | 'UNSUPPORTED_TYPE'
    | 'OVERSIZED'
    | 'DUPLICATE'
    | 'LIMIT_EXCEEDED';
  readonly message: string;
}

export interface UnifiedAttachmentIntakeOutcome {
  readonly items: readonly UnifiedAttachmentRecord[];
  readonly added: readonly UnifiedAttachmentRecord[];
  readonly rejected: readonly AttachmentRejection[];
}

export const MAX_COMPOSER_ATTACHMENTS = 12 as const;

export const MAX_ATTACHMENT_BYTES_BY_KIND: Readonly<Record<UnifiedAttachmentKind, number>> =
  Object.freeze({
    image: 25 * 1024 * 1024,
    video: 500 * 1024 * 1024,
    audio: 100 * 1024 * 1024,
    markdown: 2 * 1024 * 1024,
  });

const EXTENSION_KIND_MAP: Readonly<Record<string, UnifiedAttachmentKind>> = Object.freeze({
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.webp': 'image',
  '.gif': 'image',
  '.avif': 'image',
  '.bmp': 'image',
  '.mp4': 'video',
  '.mov': 'video',
  '.webm': 'video',
  '.mkv': 'video',
  '.avi': 'video',
  '.m4v': 'video',
  '.mp3': 'audio',
  '.wav': 'audio',
  '.aac': 'audio',
  '.flac': 'audio',
  '.m4a': 'audio',
  '.ogg': 'audio',
  '.opus': 'audio',
  '.md': 'markdown',
  '.markdown': 'markdown',
});

export function isAcceptedProjectMediaKind(value: unknown): value is UnifiedAttachmentKind {
  return value === 'image' || value === 'video' || value === 'audio' || value === 'markdown';
}

export function classifyAttachmentKind(input: {
  readonly name: string;
  readonly mimeType?: string | undefined;
  readonly kindHint?: UnifiedAttachmentKind | undefined;
}): UnifiedAttachmentKind | undefined {
  if (input.kindHint !== undefined && isAcceptedProjectMediaKind(input.kindHint)) {
    return input.kindHint;
  }
  const mime = (input.mimeType ?? '').trim().toLowerCase();
  const lowerName = input.name.trim().toLowerCase();
  const extMatch = lowerName.match(/(\.[a-z0-9]+)$/u);
  const ext = extMatch?.[1];

  if (mime === 'text/markdown' || mime === 'text/x-markdown') return 'markdown';
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (ext !== undefined && ext in EXTENSION_KIND_MAP) {
    return EXTENSION_KIND_MAP[ext];
  }
  return undefined;
}

export function formatAttachmentBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

export function formatAttachmentDuration(durationUs: number | undefined): string | undefined {
  if (durationUs === undefined || !Number.isFinite(durationUs) || durationUs <= 0) {
    return undefined;
  }
  const totalSeconds = Math.max(1, Math.round(durationUs / 1_000_000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function disambiguateDisplayName(baseName: string, existingNames: ReadonlySet<string>): string {
  if (!existingNames.has(baseName)) return baseName;
  const dot = baseName.lastIndexOf('.');
  const stem = dot > 0 ? baseName.slice(0, dot) : baseName;
  const ext = dot > 0 ? baseName.slice(dot) : '';
  let suffix = 2;
  while (existingNames.has(`${stem} (${suffix})${ext}`)) {
    suffix += 1;
  }
  return `${stem} (${suffix})${ext}`;
}

function dedupeIdentityForCandidate(
  candidate: UnifiedAttachmentCandidate,
  kind: UnifiedAttachmentKind,
): string {
  if (candidate.sha256 !== undefined && candidate.sha256.length > 0) {
    return `sha256:${candidate.sha256}`;
  }
  if (candidate.assetId !== undefined && candidate.assetId.length > 0) {
    return `asset:${candidate.assetId}`;
  }
  if (candidate.clipId !== undefined && candidate.clipId.length > 0) {
    return `clip:${candidate.clipId}`;
  }
  return `file:${candidate.source}:${kind}:${candidate.name}:${candidate.bytes ?? 0}`;
}

/**
 * Ingests candidates from disk, project Media, selected clips, or current frame
 * into one bounded, session-owned attachment list (`6C-04`).
 */
export function intakeUnifiedAttachments(options: {
  readonly existing: readonly UnifiedAttachmentRecord[];
  readonly candidates: readonly UnifiedAttachmentCandidate[];
  readonly owner: UnifiedAttachmentOwner;
  readonly maxCount?: number | undefined;
}): UnifiedAttachmentIntakeOutcome {
  const maxCount = options.maxCount ?? MAX_COMPOSER_ATTACHMENTS;
  // Keep only items belonging to the active session owner.
  const next: UnifiedAttachmentRecord[] = options.existing.filter(
    (item) =>
      item.owner.projectId === options.owner.projectId &&
      item.owner.sessionId === options.owner.sessionId,
  );
  const existingKeys = new Set<string>(
    next.map((item) =>
      item.sha256 !== undefined && item.sha256.length > 0
        ? `sha256:${item.sha256}`
        : item.clipId !== undefined && item.clipId.length > 0
          ? `clip:${item.clipId}`
          : `asset:${item.assetId}`,
    ),
  );
  const existingNames = new Set<string>(next.map((item) => item.displayName));
  const added: UnifiedAttachmentRecord[] = [];
  const rejected: AttachmentRejection[] = [];

  for (const candidate of options.candidates) {
    const cleanName = candidate.name.trim() || 'Untitled attachment';
    if (candidate.missing === true) {
      rejected.push({
        name: cleanName,
        code: 'MISSING_INPUT',
        message: `${cleanName} is no longer available on disk or in this project.`,
      });
      continue;
    }

    const kind = classifyAttachmentKind({
      name: cleanName,
      mimeType: candidate.mimeType,
      kindHint: candidate.kindHint,
    });
    if (kind === undefined) {
      rejected.push({
        name: cleanName,
        code: 'UNSUPPORTED_TYPE',
        message: `${cleanName} is not a supported image, video, audio, or Markdown file.`,
      });
      continue;
    }

    const bytes = candidate.bytes ?? 0;
    if (candidate.source === 'disk' && bytes <= 0) {
      rejected.push({
        name: cleanName,
        code: 'EMPTY_FILE',
        message: `${cleanName} is empty (0 bytes) and was skipped.`,
      });
      continue;
    }
    const maxBytes = MAX_ATTACHMENT_BYTES_BY_KIND[kind];
    if (bytes > maxBytes) {
      rejected.push({
        name: cleanName,
        code: 'OVERSIZED',
        message: `${cleanName} exceeds the ${formatAttachmentBytes(maxBytes)} limit for ${kind}.`,
      });
      continue;
    }

    const identityKey = dedupeIdentityForCandidate(candidate, kind);
    if (existingKeys.has(identityKey)) {
      rejected.push({
        name: cleanName,
        code: 'DUPLICATE',
        message: `${cleanName} is already attached to this draft.`,
      });
      continue;
    }

    if (next.length >= maxCount) {
      rejected.push({
        name: cleanName,
        code: 'LIMIT_EXCEEDED',
        message: `At most ${maxCount} attachments can be added to one message.`,
      });
      continue;
    }

    const displayName = disambiguateDisplayName(cleanName, existingNames);
    const assetId =
      candidate.assetId ??
      candidate.clipId ??
      `${candidate.source}-${kind}-${next.length + 1}-${cleanName}`;
    const record: UnifiedAttachmentRecord = Object.freeze({
      id: `${options.owner.sessionId}:${identityKey}`,
      assetId,
      kind,
      source: candidate.source,
      displayName,
      originalName: cleanName,
      mimeType: candidate.mimeType ?? defaultMimeForKind(kind),
      bytes,
      ...(candidate.durationUs === undefined ? {} : { durationUs: candidate.durationUs }),
      ...(candidate.thumbnailUrl === undefined ? {} : { thumbnailUrl: candidate.thumbnailUrl }),
      ...(candidate.clipId === undefined ? {} : { clipId: candidate.clipId }),
      ...(candidate.sha256 === undefined ? {} : { sha256: candidate.sha256 }),
      trustLevel: kind === 'markdown' ? 'untrusted-content' : 'media-reference',
      owner: Object.freeze({ ...options.owner }),
      remoteDeliveryApproved: false,
    });

    existingKeys.add(identityKey);
    existingNames.add(displayName);
    next.push(record);
    added.push(record);
  }

  return Object.freeze({
    items: Object.freeze(next),
    added: Object.freeze(added),
    rejected: Object.freeze(rejected),
  });
}

function defaultMimeForKind(kind: UnifiedAttachmentKind): string {
  switch (kind) {
    case 'image':
      return 'image/png';
    case 'video':
      return 'video/mp4';
    case 'audio':
      return 'audio/mpeg';
    case 'markdown':
      return 'text/markdown';
  }
}

/**
 * Prunes stale selected-clip attachments whose clip no longer exists in the project
 * and removes any attachments that do not belong to `activeOwner` (`6C-04`).
 */
export function pruneStaleAttachments(options: {
  readonly items: readonly UnifiedAttachmentRecord[];
  readonly activeOwner: UnifiedAttachmentOwner;
  readonly validClipIds: ReadonlySet<string>;
  readonly validAssetIds?: ReadonlySet<string> | undefined;
}): {
  readonly items: readonly UnifiedAttachmentRecord[];
  readonly prunedIds: readonly string[];
} {
  const kept: UnifiedAttachmentRecord[] = [];
  const prunedIds: string[] = [];

  for (const item of options.items) {
    const ownerMatch =
      item.owner.projectId === options.activeOwner.projectId &&
      item.owner.sessionId === options.activeOwner.sessionId;
    if (!ownerMatch) {
      prunedIds.push(item.id);
      continue;
    }
    if (
      item.source === 'selected-clip' &&
      item.clipId !== undefined &&
      !options.validClipIds.has(item.clipId)
    ) {
      prunedIds.push(item.id);
      continue;
    }
    if (
      item.source === 'project-media' &&
      options.validAssetIds !== undefined &&
      !options.validAssetIds.has(item.assetId)
    ) {
      prunedIds.push(item.id);
      continue;
    }
    kept.push(item);
  }

  return Object.freeze({
    items: Object.freeze(kept),
    prunedIds: Object.freeze(prunedIds),
  });
}

/**
 * Distinguishes local chip references from actual remote delivery payloads (`6C-04`).
 * Unapproved remote transfers are NEVER sent; Markdown is always flagged untrusted.
 */
export function resolveAttachmentDeliveryPlan(options: {
  readonly items: readonly UnifiedAttachmentRecord[];
  readonly activeOwner: UnifiedAttachmentOwner;
  readonly remoteProvider: boolean;
  readonly remoteConsentApproved: boolean;
}): {
  readonly localReferences: readonly UnifiedAttachmentRecord[];
  readonly remoteDeliverables: readonly UnifiedAttachmentRecord[];
  readonly blockedForConsent: readonly UnifiedAttachmentRecord[];
} {
  const owned = options.items.filter(
    (item) =>
      item.owner.projectId === options.activeOwner.projectId &&
      item.owner.sessionId === options.activeOwner.sessionId,
  );
  if (!options.remoteProvider) {
    return Object.freeze({
      localReferences: Object.freeze(owned),
      remoteDeliverables: Object.freeze([]),
      blockedForConsent: Object.freeze([]),
    });
  }
  const remoteDeliverables: UnifiedAttachmentRecord[] = [];
  const blockedForConsent: UnifiedAttachmentRecord[] = [];
  for (const item of owned) {
    if (options.remoteConsentApproved || item.remoteDeliveryApproved) {
      remoteDeliverables.push(item);
    } else {
      blockedForConsent.push(item);
    }
  }
  return Object.freeze({
    localReferences: Object.freeze(owned),
    remoteDeliverables: Object.freeze(remoteDeliverables),
    blockedForConsent: Object.freeze(blockedForConsent),
  });
}
