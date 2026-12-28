import type { BrowserKeyValueStore, ProjectDocumentBundle } from '@joy-media/project-persistence';
import type { ProjectCatalogEntry } from './project-catalog.js';
import { isProjectHeadBundle, isProjectHeadProjectId } from './project-head-client.js';
import type {
  ProjectHeadDetailedOutcome,
  ProjectHeadDispatchGuard,
  ProjectHeadReceiptConfirmation,
  ProjectHeadReplayPreflight,
  ProjectHeadReadResult,
  ProjectHeadSaveResult,
  ProjectHeadWriteRequest,
  ProjectHeadReceipt,
} from './project-head-client.js';

export const PROJECT_HEAD_BINDING_KEY_PREFIX = 'joy-media.project-head-binding.v1:';
const MAX_BINDING_MARKER_BYTES = 1024;
const MAX_NORMALIZED_BUNDLE_BYTES = 32 * 1024 * 1024;

export interface ProjectHeadLifecycleClient {
  get(projectId: string): Promise<ProjectHeadReadResult>;
  saveDetailed(
    input: {
      readonly projectId: string;
      readonly expectedRevision: string | null;
      readonly bundle: ProjectDocumentBundle;
      readonly policyDigest: string;
      readonly operationDigest: string;
    },
    shouldDispatch?: ProjectHeadDispatchGuard,
    confirmReceipt?: ProjectHeadReceiptConfirmation,
  ): Promise<ProjectHeadDetailedOutcome>;
  resumePendingWithRequest(
    projectId: string,
    shouldDispatch?: ProjectHeadDispatchGuard,
    confirmReceipt?: ProjectHeadReceiptConfirmation,
    beforeReplay?: ProjectHeadReplayPreflight,
  ): Promise<ProjectHeadDetailedOutcome>;
}

export type ProjectHeadLifecycleOpenResult =
  | {
      readonly kind: 'bound';
      readonly projectId: string;
      readonly revision: string;
      readonly bundle: ProjectDocumentBundle;
      readonly localState: 'matched' | 'unavailable';
    }
  | { readonly kind: 'promoted'; readonly projectId: string; readonly revision: string }
  | {
      readonly kind: 'local-draft';
      readonly projectId: string;
      readonly baseRevision: string;
      readonly headRevision: string;
      readonly localBundle: ProjectDocumentBundle;
    }
  | {
      readonly kind: 'native-newer';
      readonly projectId: string;
      readonly previousRevision: string;
      readonly headRevision: string;
      readonly headBundle: ProjectDocumentBundle;
      readonly localBundle: ProjectDocumentBundle;
    }
  | {
      readonly kind: 'conflict';
      readonly projectId: string;
      readonly headRevision: string;
      readonly headBundle: ProjectDocumentBundle;
      readonly localBundle?: ProjectDocumentBundle;
    }
  | {
      readonly kind: 'legacy-recovery';
      readonly projectId: string;
      readonly reason:
        'local-unavailable' | 'head-missing-with-witness' | 'legacy-authority-unconfirmed';
    }
  | { readonly kind: 'pending'; readonly projectId: string; readonly result: ProjectHeadSaveResult }
  | {
      readonly kind: 'error';
      readonly projectId: string;
      readonly reason: 'unsupported-project-id' | 'head-read' | 'invalid-head' | 'marker-storage';
    }
  | { readonly kind: 'cancelled'; readonly projectId: string };

export type ProjectHeadLifecycleSaveResult =
  | { readonly kind: 'saved'; readonly revision: string }
  | { readonly kind: 'stale'; readonly currentRevision: string | null }
  | { readonly kind: 'request-conflict' }
  | { readonly kind: 'trashed' }
  | { readonly kind: 'pending'; readonly reason: ProjectHeadSaveResult['kind'] }
  | { readonly kind: 'blocked'; readonly reason: 'not-open' | 'conflict' | 'writer-changed' }
  | { readonly kind: 'error'; readonly reason: 'invalid-bundle' | 'marker-storage' }
  | { readonly kind: 'cancelled' };

export interface ProjectHeadLifecycleOptions {
  readonly client: ProjectHeadLifecycleClient;
  readonly storage: BrowserKeyValueStore;
  readonly policyDigest: string;
  readonly operationDigest: string;
  readonly hashBundle?: (bundle: ProjectDocumentBundle) => Promise<string>;
  readonly canPromoteLegacy?: (
    entry: ProjectCatalogEntry,
    bundle: ProjectDocumentBundle,
  ) => boolean | Promise<boolean>;
}

interface ProjectHeadWitness {
  readonly version: 1;
  readonly projectId: string;
  readonly revision: string;
  readonly bundleSha256: string;
}

type ProjectHeadWitnessRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'valid'; readonly witness: ProjectHeadWitness };

interface ActiveBinding {
  readonly entry: ProjectCatalogEntry;
  readonly generation: number;
  mode: 'opening' | 'bound' | 'local-draft' | 'conflict' | 'recovery';
  baseRevision?: string;
  confirmedSha256?: string;
  confirmedAssets?: ProjectDocumentBundle['visual']['assets'];
}

/** Pure lifecycle coordinator; it never writes Browser project logs or owns renderer UI. */
export class ProjectHeadLifecycle {
  #generation = 0;
  #active: ActiveBinding | undefined;
  readonly #hashBundle: (bundle: ProjectDocumentBundle) => Promise<string>;

  constructor(private readonly options: ProjectHeadLifecycleOptions) {
    this.#hashBundle = options.hashBundle ?? sha256ProjectBundle;
  }

  confirmedAssets(revision: string): ProjectDocumentBundle['visual']['assets'] | undefined {
    const active = this.#active;
    if (active?.baseRevision === revision) return active.confirmedAssets;
    return undefined;
  }

  async open(
    entry: ProjectCatalogEntry,
    readLocalBundle: () =>
      ProjectDocumentBundle | undefined | Promise<ProjectDocumentBundle | undefined>,
    isWriterCurrent: () => boolean = () => true,
  ): Promise<ProjectHeadLifecycleOpenResult> {
    const generation = ++this.#generation;
    const projectId = entry.id;
    this.#active = { entry, generation, mode: 'opening' };
    if (!isProjectHeadProjectId(projectId)) {
      return { kind: 'error', projectId, reason: 'unsupported-project-id' };
    }
    if (!this.#writerIsCurrent(generation, isWriterCurrent))
      return this.#cancelled(projectId, generation);

    // Settle any exact prior write before consulting current native authority.
    let pending: ProjectHeadDetailedOutcome;
    let replayBlockReason:
      | 'head-read'
      | 'invalid-head'
      | 'marker-storage'
      | 'head-missing-with-witness'
      | 'legacy-authority-unconfirmed'
      | undefined;
    const replayPreflight: ProjectHeadReplayPreflight = async (request) => {
      if (!this.#requestIsInScope(entry, request, generation, isWriterCurrent)) {
        replayBlockReason = 'invalid-head';
        return false;
      }
      if (request.expectedRevision !== null) return true;
      let current: ProjectHeadReadResult;
      try {
        current = await this.options.client.get(projectId);
      } catch {
        replayBlockReason = 'head-read';
        return false;
      }
      if (!this.#writerIsCurrent(generation, isWriterCurrent)) return false;
      if (current.kind === 'found') {
        if (
          current.projectId !== projectId ||
          !isProjectHeadBundle(current.bundle) ||
          !bundleMatchesCatalog(entry, current.bundle) ||
          !isRevision(current.revision)
        ) {
          replayBlockReason = 'invalid-head';
          return false;
        }
        return true;
      }
      if (current.kind === 'error') {
        replayBlockReason = 'head-read';
        return false;
      }
      let marker: ProjectHeadWitnessRead;
      try {
        marker = this.#readWitness(projectId);
      } catch {
        replayBlockReason = 'marker-storage';
        return false;
      }
      if (marker.kind !== 'absent') {
        replayBlockReason = 'head-missing-with-witness';
        return false;
      }
      let allowed = false;
      try {
        allowed =
          this.options.canPromoteLegacy !== undefined &&
          (await this.options.canPromoteLegacy(entry, request.bundle));
      } catch {
        allowed = false;
      }
      if (!this.#writerIsCurrent(generation, isWriterCurrent)) return false;
      if (!allowed) {
        replayBlockReason = 'legacy-authority-unconfirmed';
        return false;
      }
      return this.#writerIsCurrent(generation, isWriterCurrent);
    };
    try {
      pending = await this.options.client.resumePendingWithRequest(
        projectId,
        (request) => this.#requestIsInScope(entry, request, generation, isWriterCurrent),
        async (request, receipt) => {
          if (!this.#receiptMatchesRequest(projectId, request, receipt)) return false;
          const digest = await this.#hashBundle(request.bundle);
          if (
            !isSha256(digest) ||
            !this.#requestIsInScope(entry, request, generation, isWriterCurrent)
          )
            return false;
          this.#writeWitness({
            version: 1,
            projectId,
            revision: receipt.resultingRevision,
            bundleSha256: digest,
          });
          return true;
        },
        replayPreflight,
      );
    } catch {
      return { kind: 'error', projectId, reason: 'head-read' };
    }
    if (!this.#writerIsCurrent(generation, isWriterCurrent))
      return this.#cancelled(projectId, generation);
    if (pending.result.kind !== 'nothing-pending') {
      if (pending.result.kind === 'cancelled' && replayBlockReason !== undefined) {
        this.#active.mode = 'recovery';
        if (
          replayBlockReason === 'head-missing-with-witness' ||
          replayBlockReason === 'legacy-authority-unconfirmed'
        )
          return { kind: 'legacy-recovery', projectId, reason: replayBlockReason };
        return { kind: 'error', projectId, reason: replayBlockReason };
      }
      if (pending.result.kind === 'stale' && pending.request !== undefined) {
        if (
          !isProjectHeadBundle(pending.request.bundle) ||
          !bundleMatchesCatalog(entry, pending.request.bundle)
        ) {
          this.#active.mode = 'conflict';
          return { kind: 'error', projectId, reason: 'invalid-head' };
        }
        let current: ProjectHeadReadResult;
        try {
          current = await this.options.client.get(projectId);
        } catch {
          this.#active.mode = 'recovery';
          return { kind: 'pending', projectId, result: pending.result };
        }
        if (!this.#writerIsCurrent(generation, isWriterCurrent))
          return this.#cancelled(projectId, generation);
        if (
          current.kind !== 'found' ||
          !isProjectHeadBundle(current.bundle) ||
          !bundleMatchesCatalog(entry, current.bundle)
        ) {
          this.#active.mode = 'recovery';
          return { kind: 'pending', projectId, result: pending.result };
        }
        let currentLocalBundle: ProjectDocumentBundle | undefined;
        try {
          const local = await readLocalBundle();
          if (
            local !== undefined &&
            isProjectHeadBundle(local) &&
            bundleMatchesCatalog(entry, local)
          )
            currentLocalBundle = normalizeBundle(local);
        } catch {
          currentLocalBundle = undefined;
        }
        if (!this.#writerIsCurrent(generation, isWriterCurrent))
          return this.#cancelled(projectId, generation);
        this.#active.mode = 'conflict';
        this.#active.baseRevision = current.revision;
        return {
          kind: 'conflict',
          projectId,
          headRevision: current.revision,
          headBundle: current.bundle,
          localBundle: currentLocalBundle ?? pending.request.bundle,
        };
      }
      if (pending.result.kind !== 'saved' || pending.request === undefined) {
        this.#active.mode = 'recovery';
        return { kind: 'pending', projectId, result: pending.result };
      }
      if (!bundleMatchesCatalog(entry, pending.request.bundle)) {
        this.#active.mode = 'conflict';
        return { kind: 'error', projectId, reason: 'invalid-head' };
      }
      let replayHash: string;
      try {
        replayHash = await this.#hashBundle(pending.request.bundle);
      } catch {
        this.#active.mode = 'recovery';
        return { kind: 'error', projectId, reason: 'invalid-head' };
      }
      if (!isSha256(replayHash)) {
        this.#active.mode = 'recovery';
        return { kind: 'error', projectId, reason: 'invalid-head' };
      }
      const receipt = pending.result.receipt;
      if (
        receipt.projectId !== projectId ||
        receipt.baseRevision !== pending.request.expectedRevision ||
        !isRevision(receipt.resultingRevision)
      ) {
        this.#active.mode = 'recovery';
        return { kind: 'error', projectId, reason: 'invalid-head' };
      }
      if (!this.#writerIsCurrent(generation, isWriterCurrent))
        return this.#cancelled(projectId, generation);
      try {
        this.#writeWitness({
          version: 1,
          projectId,
          revision: receipt.resultingRevision,
          bundleSha256: replayHash,
        });
      } catch {
        this.#active.mode = 'recovery';
        return { kind: 'error', projectId, reason: 'marker-storage' };
      }
      this.#active.mode = 'bound';
      this.#active.baseRevision = receipt.resultingRevision;
      this.#active.confirmedSha256 = replayHash;
      this.#active.confirmedAssets = pending.request.bundle.visual.assets;
    }

    let head: ProjectHeadReadResult;
    try {
      head = await this.options.client.get(projectId);
    } catch {
      return { kind: 'error', projectId, reason: 'head-read' };
    }
    if (!this.#writerIsCurrent(generation, isWriterCurrent))
      return this.#cancelled(projectId, generation);
    if (head.kind === 'error') return { kind: 'error', projectId, reason: 'head-read' };

    let localBundle: ProjectDocumentBundle | undefined;
    try {
      const candidate = await readLocalBundle();
      if (
        candidate !== undefined &&
        isProjectHeadBundle(candidate) &&
        bundleMatchesCatalog(entry, candidate)
      ) {
        localBundle = normalizeBundle(candidate);
      }
    } catch {
      localBundle = undefined;
    }
    if (!this.#writerIsCurrent(generation, isWriterCurrent))
      return this.#cancelled(projectId, generation);

    let witness: ProjectHeadWitness | undefined;
    let witnessState: 'absent' | 'valid' | 'invalid';
    try {
      const read = this.#readWitness(projectId);
      witness = read.kind === 'valid' ? read.witness : undefined;
      witnessState = read.kind;
    } catch {
      return { kind: 'error', projectId, reason: 'marker-storage' };
    }

    if (head.kind === 'missing') {
      if (witnessState !== 'absent') {
        this.#active.mode = 'recovery';
        return { kind: 'legacy-recovery', projectId, reason: 'head-missing-with-witness' };
      }
      if (localBundle === undefined) {
        this.#active.mode = 'recovery';
        return { kind: 'legacy-recovery', projectId, reason: 'local-unavailable' };
      }
      return this.#promoteMissing(entry, localBundle, generation, isWriterCurrent);
    }

    if (!isProjectHeadBundle(head.bundle) || !bundleMatchesCatalog(entry, head.bundle)) {
      this.#active.mode = 'conflict';
      return { kind: 'error', projectId, reason: 'invalid-head' };
    }
    let headHash: string;
    try {
      headHash = await this.#hashBundle(head.bundle);
    } catch {
      return { kind: 'error', projectId, reason: 'invalid-head' };
    }
    if (!isSha256(headHash)) return { kind: 'error', projectId, reason: 'invalid-head' };
    if (
      witnessState === 'valid' &&
      witness?.revision === head.revision &&
      witness.bundleSha256 !== headHash
    ) {
      this.#active.mode = 'conflict';
      return {
        kind: 'conflict',
        projectId,
        headRevision: head.revision,
        headBundle: head.bundle,
        ...(localBundle === undefined ? {} : { localBundle }),
      };
    }
    let localHash: string | undefined;
    if (localBundle !== undefined) {
      try {
        localHash = await this.#hashBundle(localBundle);
      } catch {
        localBundle = undefined;
      }
      if (localHash !== undefined && !isSha256(localHash)) localBundle = undefined;
    }
    if (!this.#writerIsCurrent(generation, isWriterCurrent))
      return this.#cancelled(projectId, generation);

    if (localBundle === undefined || localHash === undefined || localHash === headHash) {
      try {
        this.#writeWitness({
          version: 1,
          projectId,
          revision: head.revision,
          bundleSha256: headHash,
        });
      } catch {
        return { kind: 'error', projectId, reason: 'marker-storage' };
      }
      this.#active.mode = 'bound';
      this.#active.baseRevision = head.revision;
      this.#active.confirmedSha256 = headHash;
      this.#active.confirmedAssets = head.bundle.visual.assets;
      return {
        kind: 'bound',
        projectId,
        revision: head.revision,
        bundle: head.bundle,
        localState: localBundle === undefined ? 'unavailable' : 'matched',
      };
    }

    if (
      witnessState === 'valid' &&
      witness?.revision === head.revision &&
      witness.bundleSha256 === headHash
    ) {
      this.#active.mode = 'local-draft';
      this.#active.baseRevision = head.revision;
      this.#active.confirmedSha256 = headHash;
      this.#active.confirmedAssets = head.bundle.visual.assets;
      return {
        kind: 'local-draft',
        projectId,
        baseRevision: head.revision,
        headRevision: head.revision,
        localBundle,
      };
    }

    if (
      witnessState === 'valid' &&
      witness !== undefined &&
      witness.revision !== head.revision &&
      localBundle !== undefined &&
      localHash === witness.bundleSha256
    ) {
      this.#active.mode = 'recovery';
      return {
        kind: 'native-newer',
        projectId,
        previousRevision: witness.revision,
        headRevision: head.revision,
        headBundle: head.bundle,
        localBundle,
      };
    }

    this.#active.mode = 'conflict';
    return {
      kind: 'conflict',
      projectId,
      headRevision: head.revision,
      headBundle: head.bundle,
      localBundle,
    };
  }

  async save(
    bundle: ProjectDocumentBundle,
    isWriterCurrent: () => boolean,
  ): Promise<ProjectHeadLifecycleSaveResult> {
    const active = this.#active;
    if (active === undefined || active.mode === 'opening' || active.mode === 'recovery') {
      return { kind: 'blocked', reason: 'not-open' };
    }
    if (active.mode === 'conflict') return { kind: 'blocked', reason: 'conflict' };
    if (!this.#writerIsCurrent(active.generation, isWriterCurrent)) {
      return { kind: 'blocked', reason: 'writer-changed' };
    }
    const frozenBundle =
      isProjectHeadBundle(bundle) && bundleMatchesCatalog(active.entry, bundle)
        ? normalizeBundle(bundle)
        : undefined;
    if (frozenBundle === undefined) return { kind: 'error', reason: 'invalid-bundle' };
    let digest: string;
    try {
      digest = await this.#hashBundle(frozenBundle);
    } catch {
      return { kind: 'error', reason: 'invalid-bundle' };
    }
    if (!isSha256(digest)) return { kind: 'error', reason: 'invalid-bundle' };
    if (!this.#writerIsCurrent(active.generation, isWriterCurrent)) return { kind: 'cancelled' };

    const expectedRevision = active.baseRevision ?? null;
    if (active.baseRevision !== undefined && digest === active.confirmedSha256) {
      return { kind: 'saved', revision: active.baseRevision };
    }
    let outcome: ProjectHeadDetailedOutcome;
    const isRequestAllowed = (request: ProjectHeadWriteRequest): boolean =>
      this.#writerIsCurrent(active.generation, isWriterCurrent) &&
      this.#requestMatchesSave(active.entry, request, expectedRevision, frozenBundle);
    const confirmReceipt = (
      request: ProjectHeadWriteRequest,
      receipt: ProjectHeadReceipt,
    ): boolean => {
      if (
        !isRequestAllowed(request) ||
        !this.#receiptMatchesRequest(active.entry.id, request, receipt)
      )
        return false;
      this.#writeWitness({
        version: 1,
        projectId: active.entry.id,
        revision: receipt.resultingRevision,
        bundleSha256: digest,
      });
      return true;
    };
    try {
      outcome = await this.options.client.saveDetailed(
        {
          projectId: active.entry.id,
          expectedRevision,
          bundle: frozenBundle,
          policyDigest: this.options.policyDigest,
          operationDigest: this.options.operationDigest,
        },
        isRequestAllowed,
        confirmReceipt,
      );
    } catch {
      active.mode = 'recovery';
      return { kind: 'pending', reason: 'local-error' };
    }
    if (!this.#isActive(active) || !this.#writerIsCurrent(active.generation, isWriterCurrent)) {
      return { kind: 'cancelled' };
    }
    if (outcome.result.kind === 'cancelled') return { kind: 'cancelled' };
    if (outcome.result.kind === 'stale') {
      active.mode = 'conflict';
      return outcome.result;
    }
    if (outcome.result.kind === 'request-conflict') {
      active.mode = 'conflict';
      return outcome.result;
    }
    if (outcome.result.kind === 'trashed') {
      active.mode = 'recovery';
      return outcome.result;
    }
    if (outcome.result.kind !== 'saved') {
      active.mode = 'recovery';
      return { kind: 'pending', reason: outcome.result.kind };
    }
    if (
      outcome.request === undefined ||
      outcome.request.projectId !== active.entry.id ||
      outcome.request.expectedRevision !== expectedRevision ||
      !bundleMatchesCatalog(active.entry, outcome.request.bundle) ||
      canonicalJson(outcome.request.bundle) !== canonicalJson(frozenBundle) ||
      outcome.result.receipt.projectId !== active.entry.id ||
      outcome.result.receipt.baseRevision !== expectedRevision ||
      !isRevision(outcome.result.receipt.resultingRevision)
    ) {
      active.mode = 'recovery';
      return { kind: 'error', reason: 'invalid-bundle' };
    }

    try {
      this.#writeWitness({
        version: 1,
        projectId: active.entry.id,
        revision: outcome.result.receipt.resultingRevision,
        bundleSha256: digest,
      });
    } catch {
      active.mode = 'recovery';
      return { kind: 'error', reason: 'marker-storage' };
    }
    active.mode = 'bound';
    active.baseRevision = outcome.result.receipt.resultingRevision;
    active.confirmedSha256 = digest;
    active.confirmedAssets = frozenBundle.visual.assets;
    return { kind: 'saved', revision: outcome.result.receipt.resultingRevision };
  }

  /** Detect a changed native head without advancing the witness or touching the draft. */
  async hasExternalRevision(isWriterCurrent: () => boolean): Promise<boolean> {
    const active = this.#active;
    if (
      active === undefined ||
      (active.mode !== 'bound' && active.mode !== 'local-draft') ||
      !this.#writerIsCurrent(active.generation, isWriterCurrent)
    )
      return false;
    const head = await this.options.client.get(active.entry.id);
    if (!this.#isActive(active) || !this.#writerIsCurrent(active.generation, isWriterCurrent))
      return false;
    if (head.kind === 'error') throw new Error('Could not read project head');
    if (head.kind !== 'found') return true;
    if (
      head.projectId !== active.entry.id ||
      !isRevision(head.revision) ||
      !isProjectHeadBundle(head.bundle) ||
      !bundleMatchesCatalog(active.entry, head.bundle)
    )
      throw new Error('Invalid project head');
    return head.revision !== active.baseRevision;
  }

  /** A saved-project action may start only while the live editor matches its confirmed base. */
  async matchesConfirmedDraft(
    revision: string,
    readDraft: () => ProjectDocumentBundle | undefined,
    isWriterCurrent: () => boolean,
  ): Promise<boolean> {
    const active = this.#active;
    if (
      active === undefined ||
      (active.mode !== 'bound' && active.mode !== 'local-draft') ||
      active.baseRevision !== revision ||
      !this.#writerIsCurrent(active.generation, isWriterCurrent)
    )
      return false;
    try {
      const candidate = readDraft();
      if (!isProjectHeadBundle(candidate) || !bundleMatchesCatalog(active.entry, candidate))
        return false;
      const bundle = normalizeBundle(candidate);
      if (bundle === undefined) return false;
      const hash = await this.#hashBundle(bundle);
      return (
        this.#writerIsCurrent(active.generation, isWriterCurrent) &&
        active.baseRevision === revision &&
        hash === active.confirmedSha256 &&
        canonicalJson(bundle) === canonicalJson(readDraft())
      );
    } catch {
      return false;
    }
  }

  /** Compare the proposed projection with the current native head without binding it. */
  async verifyProjectedHead(
    bundle: ProjectDocumentBundle,
    revision: string,
    isWriterCurrent: () => boolean,
  ): Promise<boolean> {
    const active = this.#active;
    if (
      active === undefined ||
      (active.mode !== 'bound' && active.mode !== 'local-draft') ||
      !isRevision(revision) ||
      !isProjectHeadBundle(bundle) ||
      !bundleMatchesCatalog(active.entry, bundle) ||
      !this.#writerIsCurrent(active.generation, isWriterCurrent)
    )
      return false;
    try {
      const head = await this.options.client.get(active.entry.id);
      return (
        this.#isActive(active) &&
        this.#writerIsCurrent(active.generation, isWriterCurrent) &&
        head.kind === 'found' &&
        head.projectId === active.entry.id &&
        head.revision === revision &&
        isProjectHeadBundle(head.bundle) &&
        bundleMatchesCatalog(active.entry, head.bundle) &&
        canonicalJson(head.bundle) === canonicalJson(bundle)
      );
    } catch {
      return false;
    }
  }

  /** Bind an already committed native edit to its exact Browser projection. */
  async confirmProjectedHead(
    bundle: ProjectDocumentBundle,
    revision: string,
    isWriterCurrent: () => boolean,
  ): Promise<boolean> {
    const active = this.#active;
    if (
      active === undefined ||
      (active.mode !== 'bound' && active.mode !== 'local-draft') ||
      !isRevision(revision) ||
      !isProjectHeadBundle(bundle) ||
      !bundleMatchesCatalog(active.entry, bundle) ||
      !this.#writerIsCurrent(active.generation, isWriterCurrent)
    )
      return false;
    try {
      const head = await this.options.client.get(active.entry.id);
      if (
        head.kind !== 'found' ||
        head.projectId !== active.entry.id ||
        head.revision !== revision ||
        !bundleMatchesCatalog(active.entry, head.bundle) ||
        canonicalJson(head.bundle) !== canonicalJson(bundle) ||
        !this.#writerIsCurrent(active.generation, isWriterCurrent)
      )
        return false;
      const digest = await this.#hashBundle(head.bundle);
      if (!isSha256(digest) || !this.#writerIsCurrent(active.generation, isWriterCurrent))
        return false;
      // Hashing can yield while another writer advances the native head. Do
      // not publish a witness for the now-stale revision in that window.
      const latest = await this.options.client.get(active.entry.id);
      if (
        !this.#isActive(active) ||
        !this.#writerIsCurrent(active.generation, isWriterCurrent) ||
        latest.kind !== 'found' ||
        latest.projectId !== active.entry.id ||
        latest.revision !== revision ||
        !isProjectHeadBundle(latest.bundle) ||
        !bundleMatchesCatalog(active.entry, latest.bundle) ||
        canonicalJson(latest.bundle) !== canonicalJson(bundle)
      )
        return false;
      this.#writeWitness({
        version: 1,
        projectId: active.entry.id,
        revision,
        bundleSha256: digest,
      });
      active.mode = 'bound';
      active.baseRevision = revision;
      active.confirmedSha256 = digest;
      active.confirmedAssets = bundle.visual.assets;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Read and bind the latest committed native head in-place without closing or
   * remounting the open editor session (`S1-ui`).
   */
  async refreshLatestHead(
    isWriterCurrent: () => boolean,
    canCommit?: () => boolean,
  ): Promise<
    | {
        readonly kind: 'updated' | 'unchanged';
        readonly revision: string;
        readonly bundle: ProjectDocumentBundle;
      }
    | { readonly kind: 'blocked-local-work' }
    | { readonly kind: 'unavailable' }
  > {
    const active = this.#active;
    if (
      active === undefined ||
      (active.mode !== 'bound' && active.mode !== 'local-draft') ||
      !this.#writerIsCurrent(active.generation, isWriterCurrent)
    )
      return { kind: 'unavailable' };
    try {
      const head = await this.options.client.get(active.entry.id);
      if (
        !this.#isActive(active) ||
        !this.#writerIsCurrent(active.generation, isWriterCurrent) ||
        head.kind !== 'found' ||
        head.projectId !== active.entry.id ||
        !isRevision(head.revision) ||
        !isProjectHeadBundle(head.bundle) ||
        !bundleMatchesCatalog(active.entry, head.bundle)
      )
        return { kind: 'unavailable' };
      if (head.revision === active.baseRevision) {
        return { kind: 'unchanged', revision: head.revision, bundle: head.bundle };
      }
      const normalized = normalizeBundle(head.bundle);
      if (normalized === undefined) return { kind: 'unavailable' };
      const digest = await this.#hashBundle(normalized);
      if (
        !isSha256(digest) ||
        !this.#isActive(active) ||
        !this.#writerIsCurrent(active.generation, isWriterCurrent)
      )
        return { kind: 'unavailable' };
      if (canCommit !== undefined && !canCommit()) {
        return { kind: 'blocked-local-work' };
      }
      this.#writeWitness({
        version: 1,
        projectId: active.entry.id,
        revision: head.revision,
        bundleSha256: digest,
      });
      active.mode = 'bound';
      active.baseRevision = head.revision;
      active.confirmedSha256 = digest;
      active.confirmedAssets = normalized.visual.assets;
      return { kind: 'updated', revision: head.revision, bundle: normalized };
    } catch {
      return { kind: 'unavailable' };
    }
  }

  cancel(): void {
    this.#generation += 1;
    this.#active = undefined;
  }

  async #promoteMissing(
    entry: ProjectCatalogEntry,
    bundle: ProjectDocumentBundle,
    generation: number,
    isWriterCurrent: () => boolean,
  ): Promise<ProjectHeadLifecycleOpenResult> {
    const projectId = entry.id;
    if (!this.#writerIsCurrent(generation, isWriterCurrent))
      return this.#cancelled(projectId, generation);
    if (this.options.canPromoteLegacy !== undefined) {
      let allowed: boolean;
      try {
        allowed = await this.options.canPromoteLegacy(entry, bundle);
      } catch {
        allowed = false;
      }
      if (!this.#writerIsCurrent(generation, isWriterCurrent))
        return this.#cancelled(projectId, generation);
      if (!allowed) {
        this.#active!.mode = 'recovery';
        return { kind: 'legacy-recovery', projectId, reason: 'legacy-authority-unconfirmed' };
      }
    }
    let digest: string;
    try {
      digest = await this.#hashBundle(bundle);
    } catch {
      return { kind: 'error', projectId, reason: 'invalid-head' };
    }
    if (!isSha256(digest)) return { kind: 'error', projectId, reason: 'invalid-head' };
    if (!this.#writerIsCurrent(generation, isWriterCurrent))
      return this.#cancelled(projectId, generation);
    let outcome: ProjectHeadDetailedOutcome;
    const isRequestAllowed = (request: ProjectHeadWriteRequest): boolean =>
      this.#writerIsCurrent(generation, isWriterCurrent) &&
      this.#requestMatchesSave(entry, request, null, bundle);
    const confirmReceipt = (
      request: ProjectHeadWriteRequest,
      receipt: ProjectHeadReceipt,
    ): boolean => {
      if (!isRequestAllowed(request) || !this.#receiptMatchesRequest(projectId, request, receipt))
        return false;
      this.#writeWitness({
        version: 1,
        projectId,
        revision: receipt.resultingRevision,
        bundleSha256: digest,
      });
      return true;
    };
    try {
      outcome = await this.options.client.saveDetailed(
        {
          projectId,
          expectedRevision: null,
          bundle,
          policyDigest: this.options.policyDigest,
          operationDigest: this.options.operationDigest,
        },
        isRequestAllowed,
        confirmReceipt,
      );
    } catch {
      this.#active!.mode = 'recovery';
      return { kind: 'error', projectId, reason: 'invalid-head' };
    }
    if (!this.#writerIsCurrent(generation, isWriterCurrent))
      return this.#cancelled(projectId, generation);
    if (outcome.result.kind !== 'saved') {
      this.#active!.mode = 'recovery';
      return { kind: 'pending', projectId, result: outcome.result };
    }
    if (
      outcome.request === undefined ||
      outcome.request.projectId !== projectId ||
      outcome.request.expectedRevision !== null ||
      canonicalJson(outcome.request.bundle) !== canonicalJson(bundle) ||
      !bundleMatchesCatalog(entry, outcome.request.bundle) ||
      outcome.result.receipt.projectId !== projectId ||
      outcome.result.receipt.baseRevision !== null ||
      !isRevision(outcome.result.receipt.resultingRevision)
    )
      return { kind: 'error', projectId, reason: 'invalid-head' };
    try {
      this.#writeWitness({
        version: 1,
        projectId,
        revision: outcome.result.receipt.resultingRevision,
        bundleSha256: digest,
      });
    } catch {
      this.#active!.mode = 'recovery';
      return { kind: 'error', projectId, reason: 'marker-storage' };
    }
    this.#active!.mode = 'bound';
    this.#active!.baseRevision = outcome.result.receipt.resultingRevision;
    this.#active!.confirmedSha256 = digest;
    this.#active!.confirmedAssets = bundle.visual.assets;
    return { kind: 'promoted', projectId, revision: outcome.result.receipt.resultingRevision };
  }

  #readWitness(projectId: string): ProjectHeadWitnessRead {
    const raw = this.options.storage.getItem(`${PROJECT_HEAD_BINDING_KEY_PREFIX}${projectId}`);
    if (raw === null) return { kind: 'absent' };
    if (new TextEncoder().encode(raw).byteLength > MAX_BINDING_MARKER_BYTES)
      return { kind: 'invalid' };
    try {
      const value: unknown = JSON.parse(raw);
      if (
        !isRecord(value) ||
        value.version !== 1 ||
        value.projectId !== projectId ||
        !isRevision(value.revision) ||
        !isSha256(value.bundleSha256)
      )
        return { kind: 'invalid' };
      return {
        kind: 'valid',
        witness: {
          version: 1,
          projectId,
          revision: value.revision,
          bundleSha256: value.bundleSha256,
        },
      };
    } catch {
      return { kind: 'invalid' };
    }
  }

  #requestIsInScope(
    entry: ProjectCatalogEntry,
    request: ProjectHeadWriteRequest,
    generation: number,
    isWriterCurrent: () => boolean,
  ): boolean {
    return (
      this.#writerIsCurrent(generation, isWriterCurrent) &&
      request.projectId === entry.id &&
      request.policyDigest === this.options.policyDigest &&
      request.operationDigest === this.options.operationDigest &&
      isProjectHeadBundle(request.bundle) &&
      bundleMatchesCatalog(entry, request.bundle)
    );
  }

  #requestMatchesSave(
    entry: ProjectCatalogEntry,
    request: ProjectHeadWriteRequest,
    expectedRevision: string | null,
    bundle: ProjectDocumentBundle,
  ): boolean {
    return (
      request.projectId === entry.id &&
      request.expectedRevision === expectedRevision &&
      request.policyDigest === this.options.policyDigest &&
      request.operationDigest === this.options.operationDigest &&
      bundleMatchesCatalog(entry, request.bundle) &&
      canonicalJson(request.bundle) === canonicalJson(bundle)
    );
  }

  #receiptMatchesRequest(
    projectId: string,
    request: ProjectHeadWriteRequest,
    receipt: ProjectHeadReceipt,
  ): boolean {
    return (
      request.projectId === projectId &&
      receipt.projectId === projectId &&
      receipt.baseRevision === request.expectedRevision &&
      isRevision(receipt.resultingRevision)
    );
  }

  #writeWitness(witness: ProjectHeadWitness): void {
    const serialized = JSON.stringify(witness);
    if (new TextEncoder().encode(serialized).byteLength > MAX_BINDING_MARKER_BYTES) {
      throw new Error('Project head witness exceeds its size limit');
    }
    this.options.storage.setItem(
      `${PROJECT_HEAD_BINDING_KEY_PREFIX}${witness.projectId}`,
      serialized,
    );
  }

  #writerIsCurrent(generation: number, isWriterCurrent: () => boolean): boolean {
    if (this.#generation !== generation || this.#active?.generation !== generation) return false;
    try {
      return isWriterCurrent();
    } catch {
      return false;
    }
  }

  #isActive(active: ActiveBinding): boolean {
    return this.#active === active && this.#generation === active.generation;
  }

  #cancelled(projectId: string, generation: number): ProjectHeadLifecycleOpenResult {
    if (this.#generation === generation) this.#active = undefined;
    return { kind: 'cancelled', projectId };
  }
}

function normalizeBundle(bundle: ProjectDocumentBundle): ProjectDocumentBundle | undefined {
  try {
    const serialized = JSON.stringify(bundle);
    if (new TextEncoder().encode(serialized).byteLength > MAX_NORMALIZED_BUNDLE_BYTES) {
      return undefined;
    }
    return JSON.parse(serialized) as ProjectDocumentBundle;
  } catch {
    return undefined;
  }
}

function bundleMatchesCatalog(entry: ProjectCatalogEntry, bundle: ProjectDocumentBundle): boolean {
  return (
    bundle.timeline.id === entry.timelineProjectId &&
    bundle.visual.id === entry.visualProjectId &&
    bundle.lookInstances.id === entry.timelineProjectId
  );
}

async function sha256ProjectBundle(bundle: ProjectDocumentBundle): Promise<string> {
  if (typeof crypto === 'undefined' || crypto.subtle === undefined) {
    throw new Error('SHA-256 is unavailable');
  }
  const bytes = new TextEncoder().encode(canonicalJson(bundle));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function canonicalJson(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error('Project bundle is not JSON serializable.');
  return stableJson(JSON.parse(serialized) as unknown);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  if (isRecord(value)) {
    const fields = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`);
    return `{${fields.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function isRevision(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    isWellFormedUnicode(value)
  );
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
