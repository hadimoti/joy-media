let nextScopeId = 0;

interface MediaIdentity {
  readonly kind: string;
  readonly sha256?: string;
  readonly bytes?: number;
  readonly originalIdentity?: { readonly state: string };
  readonly descriptor?: { readonly mimeType: string };
}

function sameIdentity(
  previous: MediaIdentity | undefined,
  next: MediaIdentity | undefined,
): boolean {
  if (previous === next) return true;
  if (previous === undefined || next === undefined) return false;
  // Without both claims, a replacement record cannot safely reuse the old preview.
  if (
    previous.sha256 === undefined ||
    next.sha256 === undefined ||
    previous.bytes === undefined ||
    next.bytes === undefined
  )
    return false;
  return (
    previous.kind === next.kind &&
    previous.sha256 === next.sha256 &&
    previous.bytes === next.bytes &&
    previous.originalIdentity?.state === next.originalIdentity?.state &&
    previous.descriptor?.mimeType === next.descriptor?.mimeType
  );
}

/** An editor session owns one scope; callers in that session share its media work. */
export class TimelineMediaCacheScope {
  #id = nextScopeId++;
  #lifetime = new AbortController();
  readonly #states = new Map<
    string,
    { readonly version: number; readonly controller: AbortController }
  >();
  readonly #listeners = new Set<() => void>();
  #assets: Readonly<Record<string, MediaIdentity>> = {};

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  #state(assetId: string): { readonly version: number; readonly controller: AbortController } {
    let state = this.#states.get(assetId);
    if (state === undefined) {
      state = { version: 0, controller: new AbortController() };
      this.#states.set(assetId, state);
    }
    return state;
  }

  assetKey(assetId: string): string {
    return JSON.stringify([this.#id, assetId, this.#state(assetId).version]);
  }

  assetSignal(assetId: string): AbortSignal {
    return this.#state(assetId).controller.signal;
  }

  get lifetime(): AbortSignal {
    return this.#lifetime.signal;
  }

  /** Rotate the namespace before cancelling work from a closing workspace. */
  releaseCache(): string {
    const prefix = `[${this.#id},`;
    const lifetime = this.#lifetime;
    const assets = [...this.#states.values()];
    this.#id = nextScopeId++;
    this.#lifetime = new AbortController();
    this.#states.clear();
    for (const asset of assets) asset.controller.abort();
    lifetime.abort();
    return prefix;
  }

  /** Called after a project document is committed, including Undo and Redo. */
  synchronizeAssets(assets: Readonly<Record<string, MediaIdentity>>): void {
    const previous = this.#assets;
    if (previous === assets) return;
    this.#assets = assets;
    let changed = false;
    for (const assetId of this.#states.keys()) {
      const before = Object.hasOwn(previous, assetId) ? previous[assetId] : undefined;
      const after = Object.hasOwn(assets, assetId) ? assets[assetId] : undefined;
      if (!sameIdentity(before, after)) {
        this.#advance(assetId);
        changed = true;
      }
    }
    if (changed) this.#notify();
  }

  /** A confirmed same-ID restore can change its source without changing its record. */
  invalidateAsset(assetId: string): void {
    if (!this.#states.has(assetId)) return;
    this.#advance(assetId);
    this.#notify();
  }

  #advance(assetId: string): void {
    const previous = this.#state(assetId);
    this.#states.set(assetId, { version: previous.version + 1, controller: new AbortController() });
    previous.controller.abort();
  }

  #notify(): void {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch {
        /* A preview observer cannot undo a committed project edit. */
      }
    }
  }
}
