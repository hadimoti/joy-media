interface PreviewOriginalLease {
  check(): Promise<void>;
  dispose(): void;
}
interface Entry {
  promise: Promise<PreviewOriginalLease | undefined>;
  lease?: PreviewOriginalLease;
}
/** Retains a small number of verified snapshots across seeks; late opens are revoked. */
export class PreviewOriginalLeases {
  private readonly entries = new Map<string, Entry>();
  private tail: Promise<void> = Promise.resolve();
  acquire(
    key: string,
    open: () => Promise<PreviewOriginalLease | undefined>,
  ): Promise<PreviewOriginalLease | undefined> {
    const existing = this.entries.get(key);
    if (existing) return existing.promise;
    while (this.entries.size >= 4) this.remove(this.entries.keys().next().value!);
    const entry = {} as Entry;
    const start = this.tail.then(() => (this.entries.get(key) === entry ? open() : undefined));
    this.tail = start.then(
      () => undefined,
      () => undefined,
    );
    entry.promise = start.then(
      (lease) => {
        if (this.entries.get(key) !== entry) {
          lease?.dispose();
          return undefined;
        }
        if (lease) entry.lease = lease;
        else this.entries.delete(key);
        return lease;
      },
      (error) => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
        throw error;
      },
    );
    this.entries.set(key, entry);
    return entry.promise;
  }
  cancelPendingExcept(key: string): void {
    for (const [candidate, entry] of this.entries)
      if (candidate !== key && entry.lease === undefined) this.remove(candidate);
  }
  remove(key: string): void {
    const entry = this.entries.get(key);
    this.entries.delete(key);
    entry?.lease?.dispose();
  }
  clear(): void {
    for (const key of this.entries.keys()) this.remove(key);
  }
}
