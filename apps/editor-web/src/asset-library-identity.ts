import type { BrowserAsset } from './control-plane-client.js';
import { assetLibraryItemKey, type AssetLibraryItem } from './asset-library-state.js';

/** Canonical asset origin/location scopes for root-aware identity tracking. */
export type AssetIdentityScope = 'project' | 'library' | 'additional-library' | 'stock';

export type AssetIdentityAction =
  | 'selection'
  | 'preview'
  | 'add-to-timeline'
  | 'drag'
  | 'context-menu'
  | 'joycode-attach'
  | 'delete'
  | 'waveform';

export type AssetIdentityFailureReason =
  | 'snapshot-unavailable'
  | 'project-changed'
  | 'generation-changed'
  | 'root-removed'
  | 'witness-changed'
  | 'item-missing'
  | 'identity-mismatch'
  | 'witness-missing'
  | 'raw-path-disallowed'
  | 'additional-root-requires-copy';

/** Immutable root-indexed snapshot of the currently loaded asset catalog. */
export interface AssetRootCatalogSnapshot {
  readonly projectId: string;
  readonly projectGeneration: number;
  readonly catalogGeneration: number;
  readonly primaryRoot: string | undefined;
  readonly primaryWitness: string | undefined;
  /** Maps every active root path to its current witness token (if any). */
  readonly roots: ReadonlyMap<string, string | undefined>;
  /** Exact root-qualified lookup (`[root ?? null, assetId] -> item`). */
  readonly itemsByKey: ReadonlyMap<string, AssetLibraryItem>;
}

/**
 * Immutable identity binding an interactive or asynchronous asset action
 * (selection, delayed preview, Add, drag, context action, JoyCode attach, waveform lease)
 * to its exact scope, root, witness, asset ID, content claims, and catalog generation.
 */
export interface AssetIdentityToken {
  readonly scope: AssetIdentityScope;
  readonly projectId: string;
  readonly projectGeneration: number;
  readonly catalogGeneration: number;
  readonly root: string | undefined;
  readonly witness: string | undefined;
  readonly assetId: string;
  readonly itemKey: string;
  readonly displayName: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly isAdditional: boolean;
}

export type AssetIdentityValidationResult =
  | { readonly ok: true; readonly item: AssetLibraryItem }
  | {
      readonly ok: false;
      readonly reason: AssetIdentityFailureReason;
      readonly message: string;
    };

export type SecondaryActionResolution =
  | {
      readonly ok: true;
      readonly mode: 'primary' | 'verified-copy' | 'witnessed-secondary';
      readonly item: AssetLibraryItem;
      readonly witness?: string;
    }
  | {
      readonly ok: false;
      readonly reason: AssetIdentityFailureReason;
      readonly message: string;
    };

export interface AsyncAssetActionGuard {
  readonly token: AssetIdentityToken;
  readonly actionKey: string;
  isCurrent(): boolean;
  validate(): AssetIdentityValidationResult;
}

const RAW_PATH_PATTERN =
  /(?:^[a-zA-Z]:[\\/]|^\\\\|^\/(?:Users|home|var|tmp|mnt|Volumes)\b|\.\.[\\/])/;

/**
 * Rejects arbitrary raw filesystem paths in witness/operation handoffs so
 * additional-root operations only proceed through witnessed handles or verified copies.
 */
export function isSafeWitnessToken(witness: string | undefined): witness is string {
  if (typeof witness !== 'string') return false;
  const trimmed = witness.trim();
  if (trimmed.length === 0) return false;
  if (RAW_PATH_PATTERN.test(trimmed)) return false;
  if (trimmed.includes('\0') || trimmed.includes('\\') || trimmed.includes('/')) return false;
  return true;
}

export function buildAssetCatalogSnapshot(input: {
  readonly projectId: string;
  readonly projectGeneration: number;
  readonly catalogGeneration: number;
  readonly primaryRoot: string | undefined;
  readonly primaryWitness: string | undefined;
  readonly items: readonly AssetLibraryItem[];
}): AssetRootCatalogSnapshot {
  const roots = new Map<string, string | undefined>();
  if (input.primaryRoot !== undefined && input.primaryRoot.trim().length > 0) {
    roots.set(input.primaryRoot, input.primaryWitness);
  }
  const itemsByKey = new Map<string, AssetLibraryItem>();
  for (const item of input.items) {
    const key = assetLibraryItemKey(item);
    if (itemsByKey.has(key)) {
      throw new Error(`Duplicate root-qualified asset key in catalog snapshot: ${key}`);
    }
    itemsByKey.set(key, item);
    const root = item.source?.root;
    if (root !== undefined && root.trim().length > 0) {
      if (roots.has(root) && roots.get(root) !== item.source?.witness) {
        throw new Error(`Conflicting witness for library root: ${root}`);
      }
      roots.set(root, item.source?.witness);
    }
  }
  return Object.freeze({
    projectId: input.projectId,
    projectGeneration: input.projectGeneration,
    catalogGeneration: input.catalogGeneration,
    primaryRoot: input.primaryRoot,
    primaryWitness: input.primaryWitness,
    roots,
    itemsByKey,
  });
}

export function resolveAssetIdentityScope(
  item: AssetLibraryItem,
  primaryRoot: string | undefined,
  explicitScope?: AssetIdentityScope,
): AssetIdentityScope {
  if (explicitScope !== undefined) return explicitScope;
  const root = item.source?.root;
  if (root !== undefined && primaryRoot !== undefined && root !== primaryRoot) {
    return 'additional-library';
  }
  if (root !== undefined || item.source?.witness !== undefined) {
    return 'library';
  }
  return 'project';
}

export function createAssetIdentityToken(
  item: AssetLibraryItem,
  snapshot: AssetRootCatalogSnapshot,
  explicitScope?: AssetIdentityScope,
): AssetIdentityToken {
  const root = item.source?.root;
  const isAdditional =
    root !== undefined && snapshot.primaryRoot !== undefined && root !== snapshot.primaryRoot;
  const scope = resolveAssetIdentityScope(item, snapshot.primaryRoot, explicitScope);
  return Object.freeze({
    scope,
    projectId: snapshot.projectId,
    projectGeneration: snapshot.projectGeneration,
    catalogGeneration: snapshot.catalogGeneration,
    root,
    witness: item.source?.witness,
    assetId: item.asset.id,
    itemKey: assetLibraryItemKey(item),
    displayName: item.asset.displayName,
    sha256: item.asset.sha256,
    bytes: item.asset.bytes,
    isAdditional,
  });
}

/**
 * Root- and generation-qualified key for in-flight deduplication and consumer leases
 * (timeline Add, delayed preview, waveform consumers). Two roots with identical bytes
 * produce distinct keys and never collide or alias.
 */
export function assetIdentityActionKey(token: AssetIdentityToken): string {
  return JSON.stringify([
    token.scope,
    token.projectId,
    token.root ?? null,
    token.witness ?? null,
    token.assetId,
    token.catalogGeneration,
  ]);
}

/**
 * Validates that an action's captured root + asset ID + witness + generation identity
 * still resolves to the exact same item in `currentSnapshot`.
 * Never falls back to another root solely by `assetId` or identical bytes (`sha256`).
 */
export function validateAssetIdentity(
  token: AssetIdentityToken,
  currentSnapshot: AssetRootCatalogSnapshot | undefined,
  options?: {
    /**
     * When true (e.g., reconciliations across a benign refresh), allows a newer
     * `catalogGeneration` ONLY if project, root, witness, assetId, bytes, sha256,
     * and displayName all still match at the exact same root.
     */
    readonly allowGenerationAdvance?: boolean;
  },
): AssetIdentityValidationResult {
  if (currentSnapshot === undefined) {
    return {
      ok: false,
      reason: 'snapshot-unavailable',
      message: 'The asset library is unavailable. Refresh and try again.',
    };
  }
  if (
    currentSnapshot.projectId !== token.projectId ||
    currentSnapshot.projectGeneration !== token.projectGeneration
  ) {
    return {
      ok: false,
      reason: 'project-changed',
      message: 'The active project changed before this library action completed.',
    };
  }
  if (
    options?.allowGenerationAdvance !== true &&
    currentSnapshot.catalogGeneration !== token.catalogGeneration
  ) {
    return {
      ok: false,
      reason: 'generation-changed',
      message: 'The libraries changed. Refresh and try again.',
    };
  }
  if (token.root !== undefined) {
    if (!currentSnapshot.roots.has(token.root)) {
      return {
        ok: false,
        reason: 'root-removed',
        message: 'The source library root is no longer connected. Refresh and try again.',
      };
    }
    const activeWitness = currentSnapshot.roots.get(token.root);
    if (activeWitness !== token.witness) {
      return {
        ok: false,
        reason: 'witness-changed',
        message: 'The source library root changed. Refresh and try again.',
      };
    }
  }
  const currentItem = currentSnapshot.itemsByKey.get(token.itemKey);
  if (currentItem === undefined) {
    return {
      ok: false,
      reason: 'item-missing',
      message: 'This library item is no longer present in its original root.',
    };
  }
  if (
    currentItem.source?.root !== token.root ||
    currentItem.source?.witness !== token.witness ||
    currentItem.asset.id !== token.assetId ||
    currentItem.asset.sha256 !== token.sha256 ||
    currentItem.asset.bytes !== token.bytes ||
    currentItem.asset.displayName !== token.displayName
  ) {
    return {
      ok: false,
      reason: 'identity-mismatch',
      message: 'The library item changed identity. Refresh and try again.',
    };
  }
  return { ok: true, item: currentItem };
}

/**
 * Reconciles selected root-qualified keys across catalog reloads.
 * Removes any key whose root was removed, whose root witness rotated, or whose
 * identity changed — never substituting an identical-bytes item from another root.
 */
export function reconcileRootAwareSelection(
  selectedKeys: ReadonlySet<string>,
  previousSnapshot: AssetRootCatalogSnapshot | undefined,
  nextSnapshot: AssetRootCatalogSnapshot | undefined,
): ReadonlySet<string> {
  if (selectedKeys.size === 0 || previousSnapshot === undefined || nextSnapshot === undefined) {
    return new Set();
  }
  if (
    previousSnapshot.projectId !== nextSnapshot.projectId ||
    previousSnapshot.projectGeneration !== nextSnapshot.projectGeneration ||
    previousSnapshot.primaryRoot !== nextSnapshot.primaryRoot ||
    previousSnapshot.primaryWitness !== nextSnapshot.primaryWitness
  ) {
    return new Set();
  }
  const retained = new Set<string>();
  for (const key of selectedKeys) {
    const previousItem = previousSnapshot.itemsByKey.get(key);
    if (previousItem === undefined) continue;
    const token = createAssetIdentityToken(previousItem, previousSnapshot);
    const check = validateAssetIdentity(token, nextSnapshot, { allowGenerationAdvance: true });
    if (check.ok) retained.add(key);
  }
  return retained;
}

/**
 * Enforces the verified copy / witnessed secondary-source boundary for every action.
 * Additional-root writes remain restricted to verified copy flows until a specific
 * operation explicitly declares witnessed secondary-source support, and raw filesystem
 * paths are never accepted as witnesses.
 */
export function resolveRootAwareAssetAction(
  token: AssetIdentityToken,
  currentSnapshot: AssetRootCatalogSnapshot | undefined,
  action: AssetIdentityAction,
  options?: {
    /** Explicitly true only when the specific consumer accepts a witnessed secondary source. */
    readonly acceptsWitnessedSecondary?: boolean;
    /** Optional caller-supplied path override — always rejected if provided. */
    readonly rawPath?: string;
  },
): SecondaryActionResolution {
  if (options?.rawPath !== undefined) {
    return {
      ok: false,
      reason: 'raw-path-disallowed',
      message: 'Raw filesystem paths are not allowed for library actions.',
    };
  }
  const validated = validateAssetIdentity(token, currentSnapshot);
  if (!validated.ok) return validated;

  if (!token.isAdditional) {
    return {
      ok: true,
      mode: 'primary',
      item: validated.item,
      ...(token.witness === undefined ? {} : { witness: token.witness }),
    };
  }

  if (token.witness !== undefined && !isSafeWitnessToken(token.witness)) {
    return {
      ok: false,
      reason: 'raw-path-disallowed',
      message: 'Additional-library actions require an opaque witness token, never a raw path.',
    };
  }
  if (!isSafeWitnessToken(token.witness)) {
    return {
      ok: false,
      reason: 'witness-missing',
      message: 'This additional-library item is missing a verified witness. Refresh and try again.',
    };
  }

  if (action === 'add-to-timeline') {
    return {
      ok: true,
      mode: 'verified-copy',
      item: validated.item,
      witness: token.witness,
    };
  }

  if (
    (action === 'waveform' || action === 'preview') &&
    options?.acceptsWitnessedSecondary === true
  ) {
    return {
      ok: true,
      mode: 'witnessed-secondary',
      item: validated.item,
      witness: token.witness,
    };
  }

  return {
    ok: false,
    reason: 'additional-root-requires-copy',
    message:
      'Additional-library items must be copied through the verified import flow before using this action.',
  };
}

/** Creates a reusable guard for any asynchronous asset lifecycle. */
export function createAsyncAssetActionGuard(
  token: AssetIdentityToken,
  getCurrentSnapshot: () => AssetRootCatalogSnapshot | undefined,
): AsyncAssetActionGuard {
  return {
    token,
    actionKey: assetIdentityActionKey(token),
    isCurrent: () => validateAssetIdentity(token, getCurrentSnapshot()).ok,
    validate: () => validateAssetIdentity(token, getCurrentSnapshot()),
  };
}

/**
 * Unforgeable out-of-band identity registry for JoyCode attachment payloads.
 * Preserves the exact enumerable `{ assetId, kind, displayName }` shape for legacy
 * callers while allowing JoyCode/verifiers to read the verified root+generation token.
 */
const attachmentIdentities = new WeakMap<object, AssetIdentityToken>();

export interface JoyCodeAssetAttachmentPayload {
  readonly assetId: string;
  readonly kind: 'image' | 'video';
  readonly displayName: string;
}

export function createJoyCodeAssetAttachmentPayload(
  asset: Pick<BrowserAsset, 'id' | 'displayName'> & { readonly kind: 'image' | 'video' },
  token: AssetIdentityToken,
): JoyCodeAssetAttachmentPayload {
  const payload: JoyCodeAssetAttachmentPayload = {
    assetId: asset.id,
    kind: asset.kind,
    displayName: asset.displayName,
  };
  attachmentIdentities.set(payload, token);
  return payload;
}

export function readJoyCodeAssetAttachmentIdentity(
  payload: object,
): AssetIdentityToken | undefined {
  return attachmentIdentities.get(payload);
}
