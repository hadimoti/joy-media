import type { JoyProjectV1 } from '@joy-media/project-schema';
import type { BrowserAsset, BrowserControlPlaneClient } from './control-plane-client.js';
import type { OpfsOriginalAssetCache } from './opfs-original-asset-cache.js';
import { isDesktopHost, resolveDesktopAssetUrl } from './desktop-client.js';
import { MediaUnavailableError } from './media-unavailable-error.js';
import { folderMediaPreview } from './folder-media-preview.js';
import { potentialSharpShowcase, sharpShowcasePreview } from './showcase-sharp-preview.js';
import {
  catalogIntegrityClaim,
  integrityClaims,
  isUnresolvedImportedOriginal,
  provenByClaims,
  shippedSampleFor,
  type IntegrityClaim,
} from './media-identity.js';
import {
  clearMediaSource,
  revokeDetachedObjectUrl,
  type MediaObjectUrlConsumer,
} from './media-object-url.js';

export interface ProjectMediaSource {
  readonly url: string;
  readonly mimeType: string;
  readonly source: 'opfs' | 'cloud' | 'reference' | 'desktop';
}

/**
 * A host-only original/proxy byte handle for local observation. It deliberately
 * exposes neither an object URL nor a storage location, so it cannot be handed
 * to a model as a fetch target.
 */
export interface ProjectMediaObservationSource {
  readonly blob: Blob;
  readonly mimeType: string;
  readonly source: 'opfs' | 'cloud';
}

export interface ProjectMediaResolverOptions {
  readonly projectId: string;
  /** Local opened editor identity, distinct from the opaque control-plane binding. */
  readonly editorProjectId?: string;
  /** Project-scoped API calls wait until the authenticated owner is known. */
  readonly controlPlaneReady?: boolean;
  readonly project?: JoyProjectV1;
  readonly client: Pick<BrowserControlPlaneClient, 'assets'>;
  readonly originalCache: Pick<OpfsOriginalAssetCache, 'get'>;
}

function mediaMimeType(asset: BrowserAsset | undefined, blob: Blob): string {
  const blobType = blob.type.trim().toLowerCase();
  const expectedPrefix = asset === undefined ? undefined : `${asset.kind}/`;
  if (expectedPrefix !== undefined && blobType.startsWith(expectedPrefix)) return blobType;
  return asset?.descriptor.mimeType || blobType || 'application/octet-stream';
}

/**
 * Resolves project media without exposing storage locations to creative data.
 * OPFS is preferred for offline-first playback; an owner-authorized API read is
 * the durable fallback. A cached file is used only when a record states its checksum and size and
 * no record contradicts them; a shipped sample file only when the project's own record names it
 * by checksum and size. An id alone never selects bytes.
 */
export class ProjectMediaResolver {
  readonly #options: ProjectMediaResolverOptions;
  readonly #sources = new Map<string, ProjectMediaSource>();
  readonly #previewSources = new Map<string, ProjectMediaSource>();
  readonly #previewReleases = new Map<string, () => void>();
  readonly #previewPending = new Map<string, Promise<ProjectMediaSource>>();
  readonly #streamReleases = new Map<string, () => void>();
  readonly #observationSources = new Map<string, ProjectMediaObservationSource>();
  readonly #pending = new Map<string, Promise<ProjectMediaSource>>();
  #epoch = 0;

  constructor(options: ProjectMediaResolverOptions) {
    this.#options = options;
  }

  /** A separate lifetime with the same resolver policy and a caller-owned project snapshot. */
  forkForProject(
    project: JoyProjectV1,
    originalCache: ProjectMediaResolverOptions['originalCache'] = this.#options.originalCache,
  ): ProjectMediaResolver {
    return new ProjectMediaResolver({ ...this.#options, project, originalCache });
  }

  /** Monitor-only sample upgrade; ordinary and export resolution use their own cache. */
  resolvePreview(assetId: string): Promise<ProjectMediaSource> {
    const project = this.#options.project;
    const own = project?.assets[assetId];
    if (!potentialSharpShowcase(this.#options.editorProjectId, project, own)) return this.resolve(assetId);
    const existing = this.#previewSources.get(assetId);
    if (existing !== undefined) return Promise.resolve(existing);
    const pending = this.#previewPending.get(assetId);
    if (pending !== undefined) return pending;
    const epoch = this.#epoch;
    const request = this.#resolvePreview(assetId, epoch).finally(() => {
      if (this.#previewPending.get(assetId) === request) this.#previewPending.delete(assetId);
      this.#assertEpoch(epoch);
    });
    this.#previewPending.set(assetId, request);
    return request;
  }

  async #resolvePreview(assetId: string, epoch: number): Promise<ProjectMediaSource> {
    const project = this.#options.project!;
    const own = project.assets[assetId]!;
    const descriptor = await this.#descriptor(assetId);
    this.#assertEpoch(epoch);
    this.#assertResolvedIdentity(assetId);
    const claims = integrityClaims(own, descriptor);
    const sharp = sharpShowcasePreview(this.#options.editorProjectId, project, own, claims);
    if (!sharp) return this.resolve(assetId);
    const folder = await folderMediaPreview(project.id, own, claims, 'read');
    if (folder.kind === 'stream') {
      return this.#rememberPreview(assetId, { url: folder.url, mimeType: folder.mimeType, source: 'desktop' }, epoch, folder.release);
    }
    this.#assertEpoch(epoch);
    this.#assertResolvedIdentity(assetId);
    if (folder.kind === 'ready') {
      return this.#rememberPreview(assetId, { url: URL.createObjectURL(folder.blob), mimeType: folder.blob.type, source: 'desktop' }, epoch);
    }
    if (folder.kind !== 'unbound' && folder.kind !== 'not-declared')
      throw new MediaUnavailableError('The saved folder original is unavailable for local preview.');
    return this.#rememberPreview(assetId, { url: sharp.url, mimeType: sharp.mimeType, source: 'reference' }, epoch);
  }

  #rememberPreview(assetId: string, source: ProjectMediaSource, epoch: number, release?: () => void): ProjectMediaSource {
    const dispose = () => {
      if (release) release();
      else if (source.url.startsWith('blob:')) revokeDetachedObjectUrl(source.url);
    };
    try { this.#assertEpoch(epoch); this.#assertResolvedIdentity(assetId); }
    catch (error) { dispose(); throw error; }
    const existing = this.#previewSources.get(assetId);
    if (existing !== undefined) { dispose(); return existing; }
    this.#previewSources.set(assetId, source);
    if (release) this.#previewReleases.set(source.url, release);
    return source;
  }

  async resolve(assetId: string): Promise<ProjectMediaSource> {
    this.#assertResolvedIdentity(assetId);
    const existing = this.#sources.get(assetId);
    if (existing !== undefined) return existing;
    const pending = this.#pending.get(assetId);
    if (pending !== undefined) return pending;
    const epoch = this.#epoch;
    const request = this.#resolve(assetId, epoch).finally(() => {
      // An older request must not remove a new epoch's in-flight lookup.
      if (this.#pending.get(assetId) === request) this.#pending.delete(assetId);
      this.#assertEpoch(epoch);
    });
    this.#pending.set(assetId, request);
    return request;
  }

  /**
   * Resolves owner-authorized bytes for the local observation Worker. This is
   * intentionally unavailable for reference URL fallbacks: a reference clip
   * must be represented as reference-origin evidence by an explicit adapter,
   * never silently relabelled as a user's original.
   */
  async resolveObservationSource(assetId: string): Promise<ProjectMediaObservationSource> {
    this.#assertResolvedIdentity(assetId);
    const existing = this.#observationSources.get(assetId);
    if (existing !== undefined) return existing;
    await this.resolve(assetId);
    this.#assertResolvedIdentity(assetId);
    const resolved = this.#observationSources.get(assetId);
    if (resolved !== undefined) return resolved;
    throw new Error('This media is not available as trusted local observation bytes.');
  }

  ownsUrl(url: string | null | undefined): boolean {
    if (url === null || url === undefined || url === '') return false;
    for (const source of this.#previewSources.values()) {
      if (source.url === url || (source.url.startsWith('/') && url.endsWith(source.url))) return true;
    }
    for (const source of this.#sources.values()) {
      if (source.url === url) return true;
      if (source.url.startsWith('/') && url.endsWith(source.url)) return true;
    }
    return false;
  }

  ownsConsumer(
    element: MediaObjectUrlConsumer | null | undefined,
  ): element is MediaObjectUrlConsumer {
    if (element === null || element === undefined) return false;
    const src = element.getAttribute('src');
    if (this.ownsUrl(src)) return true;
    if ('src' in element && typeof element.src === 'string' && this.ownsUrl(element.src)) {
      return true;
    }
    if (typeof HTMLVideoElement !== 'undefined' && element instanceof HTMLVideoElement) {
      const poster = element.getAttribute('poster');
      if (this.ownsUrl(poster)) return true;
      if (typeof element.poster === 'string' && this.ownsUrl(element.poster)) return true;
    }
    return false;
  }

  detachConsumerIfOwned(element: MediaObjectUrlConsumer | null | undefined): boolean {
    if (this.ownsConsumer(element)) {
      clearMediaSource(element);
      return true;
    }
    return false;
  }

  clear(beforeRevoke?: () => void): void {
    this.#epoch += 1;
    beforeRevoke?.();
    for (const source of this.#sources.values()) {
      const release = this.#streamReleases.get(source.url);
      if (release !== undefined) release();
      else if (source.url.startsWith('blob:')) revokeDetachedObjectUrl(source.url);
    }
    this.#streamReleases.clear();
    this.#sources.clear();
    for (const source of this.#previewSources.values()) {
      const release = this.#previewReleases.get(source.url);
      if (release) release();
      else if (source.url.startsWith('blob:')) revokeDetachedObjectUrl(source.url);
    }
    this.#previewSources.clear();
    this.#previewReleases.clear();
    this.#previewPending.clear();
    this.#observationSources.clear();
    this.#pending.clear();
  }

  async #resolve(assetId: string, epoch: number): Promise<ProjectMediaSource> {
    const descriptor = await this.#descriptor(assetId);
    this.#assertEpoch(epoch);
    this.#assertResolvedIdentity(assetId);
    const own = this.#options.project?.assets[assetId];
    const claims = integrityClaims(own, descriptor);
    const project = this.#options.project;
    if (own !== undefined && project !== undefined && typeof project.id === 'string') {
      const folder = await folderMediaPreview(project.id, own, claims, 'read');
      if (folder.kind === 'stream')
        return this.#remember(assetId, { url: folder.url, mimeType: folder.mimeType, source: 'desktop' }, epoch, folder.release);
      this.#assertEpoch(epoch);
      this.#assertResolvedIdentity(assetId);
      if (folder.kind === 'ready')
        return this.#remember(assetId, { url: URL.createObjectURL(folder.blob),
          mimeType: folder.blob.type, source: 'desktop' }, epoch);
      if (folder.kind !== 'unbound' && folder.kind !== 'not-declared')
        throw new MediaUnavailableError('The saved folder original is unavailable for local preview.');
    }
    const local = await this.#options.originalCache.get(assetId);
    this.#assertEpoch(epoch);
    this.#assertResolvedIdentity(assetId);
    if (local !== undefined && (await provenByClaims(local, claims))) {
      const source = this.#remember(
        assetId,
        {
          url: URL.createObjectURL(local),
          mimeType: mediaMimeType(descriptor, local),
          source: 'opfs',
        },
        epoch,
      );
      this.#rememberObservationSource(assetId, local, source, epoch);
      return source;
    }
    this.#assertEpoch(epoch);

    // The local build has no owner storage to fall back to: a media file that is not in the
    // local cache is unavailable, and only a shipped sample that the record names resolves without it.
    const sample = shippedSampleFor(own, claims);
    if (sample !== undefined) {
      return this.#remember(
        assetId,
        { url: sample.url, mimeType: sample.mimeType, source: 'reference' },
        epoch,
      );
    }
    if (isDesktopHost() && /^joylib-[a-f0-9]{64}$/.test(assetId) && descriptor !== undefined) {
      const folder = descriptor.kind === 'image' ? 'images' : descriptor.kind;
      return this.#remember(
        assetId,
        {
          url: resolveDesktopAssetUrl(`${folder}/${assetId}`),
          mimeType: descriptor.descriptor.mimeType,
          source: 'desktop',
        },
        epoch,
      );
    }
    throw new MediaUnavailableError(
      `Media ${descriptor?.displayName ?? assetId} is unavailable in the local cache`,
    );
  }

  /**
   * What the project's own record and the catalog say about the asset's original, for the
   * missing-media list, so it lists exactly what this resolver will not serve.
   */
  async integrityClaimsFor(assetId: string): Promise<readonly IntegrityClaim[]> {
    this.#assertResolvedIdentity(assetId);
    const descriptor = await this.#descriptor(assetId);
    this.#assertResolvedIdentity(assetId);
    return integrityClaims(
      this.#options.project?.assets[assetId],
      descriptor === undefined
        ? undefined
        : catalogIntegrityClaim(descriptor.sha256, descriptor.bytes),
    );
  }

  /**
   * The catalog's claims for every asset, read once, for a whole missing-media list: the same
   * catalog #descriptor consults per asset. Undefined when no catalog applies or it cannot be read,
   * which is when #descriptor falls back to the project's own record. The caller bounds the wait.
   */
  async catalogClaims(): Promise<ReadonlyMap<string, IntegrityClaim> | undefined> {
    if (this.#options.controlPlaneReady === false) return undefined;
    try {
      const assets = await this.#options.client.assets(this.#options.projectId);
      return new Map(
        assets.map((asset) => [asset.id, catalogIntegrityClaim(asset.sha256, asset.bytes)]),
      );
    } catch {
      return undefined;
    }
  }

  async #descriptor(assetId: string): Promise<BrowserAsset | undefined> {
    const projectAsset = this.#options.project?.assets[assetId];
    if (this.#options.controlPlaneReady === false)
      return projectAssetDescriptor(projectAsset, this.#options.projectId);
    try {
      const catalogAsset = (await this.#options.client.assets(this.#options.projectId)).find(
        (asset) => asset.id === assetId,
      );
      if (catalogAsset !== undefined) return catalogAsset;
    } catch {
      /* OPFS and reference projects can resolve without a catalog request. */
    }
    return projectAssetDescriptor(projectAsset, this.#options.projectId);
  }

  #assertEpoch(epoch: number): void {
    if (epoch !== this.#epoch) throw new Error('Media resolution was invalidated');
  }

  #assertResolvedIdentity(assetId: string): void {
    if (isUnresolvedImportedOriginal(assetId, this.#options.project?.assets[assetId])) {
      throw new MediaUnavailableError('This imported media is unavailable until replaced.');
    }
  }

  #remember(assetId: string, source: ProjectMediaSource, epoch: number, release?: () => void): ProjectMediaSource {
    const dispose = () => {
      if (release !== undefined) release();
      else if (source.url.startsWith('blob:')) revokeDetachedObjectUrl(source.url);
    };
    try {
      this.#assertResolvedIdentity(assetId);
      this.#assertEpoch(epoch);
    } catch (error) { dispose(); throw error; }
    const existing = this.#sources.get(assetId);
    if (existing !== undefined) { dispose(); return existing; }
    this.#sources.set(assetId, source);
    if (release !== undefined) this.#streamReleases.set(source.url, release);
    return source;
  }

  #rememberObservationSource(
    assetId: string,
    blob: Blob,
    source: ProjectMediaSource,
    epoch: number,
  ): void {
    if (epoch !== this.#epoch) {
      // `#remember` has already revoked its owned URL before throwing. Do not
      // retain late bytes across a clear/relink/project switch.
      this.#assertEpoch(epoch);
    }
    if (source.source === 'reference') return;
    const existing = this.#observationSources.get(assetId);
    if (existing !== undefined) return;
    this.#observationSources.set(
      assetId,
      Object.freeze({
        blob,
        mimeType: source.mimeType,
        source: source.source === 'desktop' ? 'opfs' : source.source,
      }),
    );
  }
}

function projectAssetDescriptor(
  projectAsset: JoyProjectV1['assets'][string] | undefined,
  projectId: string,
): BrowserAsset | undefined {
  if (projectAsset === undefined) return undefined;
  return {
    id: projectAsset.id,
    projectId,
    kind:
      projectAsset.kind === 'other' || projectAsset.kind === 'lut' ? 'image' : projectAsset.kind,
    displayName: projectAsset.displayName,
    sha256: projectAsset.sha256 ?? '',
    bytes: projectAsset.bytes ?? 0,
    descriptor: projectAsset.descriptor ?? { mimeType: 'application/octet-stream' },
    createdAt: Date.now(),
    cloudBacked: false,
  };
}
