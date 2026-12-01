import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import type { ProjectWriterHandle, ProjectWriterStorage } from './project-writer.js';
import { PROJECT_CATALOG_KEY, type ProjectCatalogEntry } from './project-catalog.js';
import { isProjectHeadBundle, isProjectHeadProjectId } from './project-head-client.js';

export const NATIVE_PACKAGE_IMPORT_CHANNEL = 'desktop.media.project.folder.package-import';
export const NATIVE_PACKAGE_PENDING_DB = 'joy-media-folder-package-import-v1';
const LIMIT = 128 * 1024 * 1024;

export interface PackageIdentity {
  readonly projectId: string;
  readonly requestKey: string;
  readonly contentDigest: string;
}
export interface PackageSummary extends PackageIdentity {
  readonly title: string;
  readonly media: {
    readonly embedded: number;
    readonly missing: number;
    readonly verifiedBytes: number;
  };
  readonly documents: {
    readonly compositions: number;
    readonly assets: number;
    readonly graph: boolean;
    readonly artifacts: boolean;
    readonly lookInstances: number;
  };
}
export interface PackageConfirmation extends PackageSummary {
  readonly revision: string;
  readonly replayed: boolean;
  readonly cleanupWarning?: true;
}
export interface Adoption {
  readonly revision: string;
  readonly bundleDigest: string;
}
export interface PendingPackageImport {
  readonly version: 1;
  readonly summary: PackageSummary;
  readonly adopted?: Adoption;
}
export type CompletedPackageImport = PendingPackageImport & { readonly adopted: Adoption };
export interface PackageRecoveryIssue {
  readonly projectId: string;
  readonly title: string;
  readonly reason: string;
}
export interface PackageStartupStore extends PackagePendingStore {
  readCompleted(): Promise<readonly CompletedPackageImport[]>;
}
export interface PackagePendingStore {
  read(): Promise<PendingPackageImport | undefined>;
  compareAndSet(
    previous: PendingPackageImport | undefined,
    next: PendingPackageImport | undefined,
    current: () => boolean,
  ): Promise<boolean>;
}
interface Bridge {
  readonly channels?: readonly string[];
  invoke(channel: string, payload: unknown): Promise<unknown>;
}

export function supportsNativePackageImport(bridge: Bridge | undefined): boolean {
  return bridge?.channels?.includes(NATIVE_PACKAGE_IMPORT_CHANNEL) === true;
}

const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, expected: readonly string[]) =>
  Object.keys(v).length === expected.length && expected.every((k) => Object.hasOwn(v, k));
const count = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const digest = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
const token = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{48}$/u.test(v);
const hasControl = (v: string, includeDelete = false) =>
  Array.from(v).some((ch) => ch.charCodeAt(0) < 32 || (includeDelete && ch.charCodeAt(0) === 127));
const revision = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= 256 && !hasControl(v);
const validCode = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Z0-9_-]{1,100}$/u.test(v);
const summaryKeys = [
  'projectId',
  'requestKey',
  'contentDigest',
  'title',
  'media',
  'documents',
] as const;
const identityKeys = ['projectId', 'requestKey', 'contentDigest'] as const;

function identity(s: PackageIdentity): PackageIdentity {
  return { projectId: s.projectId, requestKey: s.requestKey, contentDigest: s.contentDigest };
}
function sameIdentity(a: Record<string, unknown>, b: PackageIdentity): boolean {
  return (
    a.projectId === b.projectId &&
    a.requestKey === b.requestKey &&
    a.contentDigest === b.contentDigest
  );
}
function parseSummary(v: unknown): PackageSummary | undefined {
  if (
    !record(v) ||
    !isProjectHeadProjectId(v.projectId) ||
    !isProjectHeadProjectId(v.requestKey) ||
    !digest(v.contentDigest) ||
    typeof v.title !== 'string' ||
    v.title.length < 1 ||
    v.title.length > 255 ||
    v.title.trim() !== v.title ||
    hasControl(v.title, true)
  )
    return;
  const m = v.media,
    d = v.documents;
  if (
    !record(m) ||
    !keys(m, ['embedded', 'missing', 'verifiedBytes']) ||
    !count(m.embedded) ||
    m.embedded > 10_000 ||
    !count(m.missing) ||
    !count(m.verifiedBytes) ||
    m.verifiedBytes > LIMIT ||
    !record(d) ||
    !keys(d, ['compositions', 'assets', 'graph', 'artifacts', 'lookInstances']) ||
    !count(d.compositions) ||
    !count(d.assets) ||
    !count(d.lookInstances) ||
    typeof d.graph !== 'boolean' ||
    typeof d.artifacts !== 'boolean' ||
    d.assets !== m.embedded + m.missing
  )
    return;
  return {
    projectId: v.projectId,
    requestKey: v.requestKey,
    contentDigest: v.contentDigest,
    title: v.title,
    media: { embedded: m.embedded, missing: m.missing, verifiedBytes: m.verifiedBytes },
    documents: {
      compositions: d.compositions,
      assets: d.assets,
      graph: d.graph,
      artifacts: d.artifacts,
      lookInstances: d.lookInstances,
    },
  };
}
function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function parsePendingPackageImport(raw: unknown): PendingPackageImport | undefined {
  if (
    !record(raw) ||
    raw.version !== 1 ||
    !keys(raw, ['version', 'summary', ...(Object.hasOwn(raw, 'adopted') ? ['adopted'] : [])]) ||
    !record(raw.summary) ||
    !keys(raw.summary, summaryKeys)
  )
    return;
  const summary = parseSummary(raw.summary);
  if (!summary) return;
  if (!Object.hasOwn(raw, 'adopted')) return { version: 1, summary };
  const a = raw.adopted;
  if (
    !record(a) ||
    !keys(a, ['revision', 'bundleDigest']) ||
    !revision(a.revision) ||
    !digest(a.bundleDigest)
  )
    return;
  return { version: 1, summary, adopted: { revision: a.revision, bundleDigest: a.bundleDigest } };
}
function readStored(raw: unknown): PendingPackageImport | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.length > 8192)
    throw new Error('Unreadable pending package import');
  const value = parsePendingPackageImport(JSON.parse(raw));
  if (!value || JSON.stringify(value) !== raw) throw new Error('Unreadable pending package import');
  return value;
}

/** One origin-wide pending identity. Strict durability is required, not a DOM-storage flush hint.
 * The adopted record is also retained separately after the native acknowledgement releases pending.
 * A stale writer can neither replace nor remove another writer's record. */
export class IndexedDbPackagePendingStore implements PackageStartupStore {
  constructor(private readonly factory: IDBFactory | undefined = globalThis.indexedDB) {}
  private open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      if (!this.factory) {
        reject(new Error('Durable package storage is unavailable'));
        return;
      }
      const request = this.factory.open(NATIVE_PACKAGE_PENDING_DB, 1);
      let abandoned = false;
      request.onupgradeneeded = () => request.result.createObjectStore('operations');
      request.onblocked = () => {
        abandoned = true;
        reject(new Error('Durable package storage is blocked'));
      };
      request.onerror = () =>
        reject(request.error ?? new Error('Durable package storage is unavailable'));
      request.onsuccess = () => {
        const db = request.result;
        if (abandoned) {
          db.close();
          return;
        }
        db.onversionchange = () => db.close();
        resolve(db);
      };
    });
  }
  async read(): Promise<PendingPackageImport | undefined> {
    const db = await this.open();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('operations', 'readonly');
        const store = tx.objectStore('operations');
        const request = store.get('pending');
        let value: PendingPackageImport | undefined;
        let failure: unknown;
        request.onsuccess = () => {
          try {
            value = readStored(request.result);
            if (value?.adopted !== undefined) {
              const success = store.get('success:' + value.summary.projectId);
              success.onsuccess = () => {
                if (success.result !== request.result)
                  failure = new Error('Durable package success record does not match pending');
              };
            }
          } catch (error) {
            failure = error;
          }
        };
        tx.oncomplete = () => {
          if (failure !== undefined) reject(failure);
          else resolve(value);
        };
        tx.onabort = () => reject(tx.error ?? new Error('Pending package read failed'));
      });
    } finally {
      db.close();
    }
  }
  async readCompleted(): Promise<readonly CompletedPackageImport[]> {
    const db = await this.open();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('operations', 'readonly');
        const cursor = tx.objectStore('operations').openCursor();
        const rows: CompletedPackageImport[] = [];
        let failure: unknown;
        cursor.onsuccess = () => {
          try {
            const row = cursor.result;
            if (!row) return;
            if (row.key !== 'pending') {
              const value = readStored(row.value);
              if (!value?.adopted || row.key !== 'success:' + value.summary.projectId)
                throw new Error('Invalid durable package success record');
              rows.push({ ...value, adopted: value.adopted });
            }
            row.continue();
          } catch (error) {
            failure = error;
            tx.abort();
          }
        };
        tx.oncomplete = () => resolve(rows);
        tx.onabort = () => reject(failure ?? tx.error ?? new Error('Package success scan failed'));
      });
    } finally {
      db.close();
    }
  }
  async compareAndSet(
    previous: PendingPackageImport | undefined,
    next: PendingPackageImport | undefined,
    current: () => boolean,
  ): Promise<boolean> {
    if (!current()) return false;
    if (next !== undefined && !same(parsePendingPackageImport(next), next))
      throw new Error('Invalid pending record');
    const db = await this.open();
    try {
      if (!current()) return false;
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('operations', 'readwrite', { durability: 'strict' });
        let matched = false;
        tx.onabort = () => reject(tx.error ?? new Error('Pending package write failed'));
        tx.oncomplete = () => resolve(matched);
        if (tx.durability !== 'strict') {
          tx.abort();
          return;
        }
        const store = tx.objectStore('operations');
        const request = store.get('pending');
        request.onsuccess = () => {
          try {
            if (!current() || !same(readStored(request.result), previous)) return;
            if (next === undefined) {
              const deleted = store.delete('pending');
              // The supplied retirement fence must still hold before this
              // transaction can commit, including the delete-success event.
              deleted.onsuccess = () => {
                try {
                  if (!current()) tx.abort();
                } catch {
                  tx.abort();
                }
              };
            } else {
              store.put(JSON.stringify(next), 'pending');
              if (next.adopted !== undefined) {
                store.put(JSON.stringify(next), 'success:' + next.summary.projectId);
              }
            }
            matched = true;
          } catch {
            tx.abort();
          }
        };
      });
    } finally {
      db.close();
    }
  }
}

const FIRST_REFUSALS = new Set([
  'INVALID_REQUEST',
  'SELECTION_UNAVAILABLE',
  'SELECTION_EXPIRED',
  'OWNER_REVOKED',
  'PROJECT_PACKAGE_FILE_NOT_FOUND',
  'PROJECT_PACKAGE_FILE_LIMIT',
  'PROJECT_PACKAGE_ADOPTION_LIMIT',
  'PROJECT_PACKAGE_FILE_CHANGED',
  'PROJECT_PACKAGE_INVALID',
  'PROJECT_PACKAGE_MEDIA_LIMIT',
  'PROJECT_PACKAGE_MEDIA_INTEGRITY',
  'PROJECT_PACKAGE_IMPORT_ID_INVALID',
  'PROJECT_PACKAGE_IMPORT_REQUEST_INVALID',
  'PROJECT_PACKAGE_DIGEST_REQUIRED',
  'PROJECT_PACKAGE_DIGEST_INVALID',
  'PROJECT_PACKAGE_DIGEST_MISMATCH',
  'PROJECT_PACKAGE_FILE_UNAVAILABLE',
  'PACKAGE_VERIFICATION_UNAVAILABLE',
  'PROJECT_ROOT_UNSAFE',
  'PROJECT_ROOT_UNAVAILABLE',
  'PROJECT_PACKAGE_IMPORT_PROJECT_CONFLICT',
]);
function refusal(v: unknown): string | undefined {
  return record(v) &&
    v.version === 1 &&
    v.kind === 'refused' &&
    keys(v, ['version', 'kind', 'code']) &&
    validCode(v.code)
    ? v.code
    : undefined;
}
function canceled(v: unknown, id: { projectId: string; requestKey: string }): boolean {
  return (
    record(v) &&
    v.version === 1 &&
    v.kind === 'canceled' &&
    keys(v, ['version', 'kind', 'projectId', 'requestKey']) &&
    v.projectId === id.projectId &&
    v.requestKey === id.requestKey
  );
}
function prepared(v: unknown, id: { projectId: string; requestKey: string }) {
  if (
    !record(v) ||
    v.version !== 1 ||
    v.kind !== 'prepared' ||
    !keys(v, ['version', 'kind', 'token', ...summaryKeys]) ||
    !token(v.token)
  )
    return;
  const summary = parseSummary(v);
  if (!summary || summary.projectId !== id.projectId || summary.requestKey !== id.requestKey)
    return;
  return { summary, token: v.token };
}
function confirmed(v: unknown, expected: PackageSummary): PackageConfirmation | undefined {
  if (
    !record(v) ||
    v.version !== 1 ||
    v.kind !== 'confirmed' ||
    !keys(v, [
      'version',
      'kind',
      ...summaryKeys,
      'baseRevision',
      'revision',
      'replayed',
      ...(Object.hasOwn(v, 'cleanupWarning') ? ['cleanupWarning'] : []),
    ]) ||
    v.baseRevision !== null ||
    !revision(v.revision) ||
    typeof v.replayed !== 'boolean' ||
    (Object.hasOwn(v, 'cleanupWarning') && v.cleanupWarning !== true)
  )
    return;
  const summary = parseSummary(v);
  if (!summary || !same(summary, expected)) return;
  return {
    ...summary,
    revision: v.revision,
    replayed: v.replayed,
    ...(v.cleanupWarning === true ? { cleanupWarning: true as const } : {}),
  };
}
function pendingCode(v: unknown, id: PackageIdentity): string | undefined {
  return record(v) &&
    v.version === 1 &&
    v.kind === 'pending' &&
    keys(v, [
      'version',
      'kind',
      ...identityKeys,
      'code',
      ...(Object.hasOwn(v, 'cleanupWarning') ? ['cleanupWarning'] : []),
    ]) &&
    sameIdentity(v, id) &&
    validCode(v.code) &&
    (!Object.hasOwn(v, 'cleanupWarning') || v.cleanupWarning === true)
    ? v.code
    : undefined;
}
function released(v: unknown, id: PackageIdentity): boolean {
  return (
    record(v) &&
    v.version === 1 &&
    v.kind === 'released' &&
    keys(v, ['version', 'kind', ...identityKeys]) &&
    sameIdentity(v, id)
  );
}

export type PackageImportResult =
  | { readonly kind: 'complete'; readonly confirmation: PackageConfirmation }
  | { readonly kind: 'canceled' }
  | { readonly kind: 'refused' | 'pending'; readonly code: string };
export function packageImportFailureMessage(
  result: Extract<PackageImportResult, { kind: 'refused' | 'pending' }>,
): string {
  if (result.code === 'PROJECT_PACKAGE_ADOPTION_LIMIT') {
    const limit = 'This package exceeds the Desktop editable document limit (4,128,768 bytes).';
    return result.kind === 'pending'
      ? limit +
          ' A prior import remains unresolved (PROJECT_PACKAGE_ADOPTION_LIMIT). Preserve the original package and exact project ID for manual recovery. Do not start a replacement import.'
      : limit +
          ' Reduce or split the editable document content before a fresh import. No legacy fallback was used (PROJECT_PACKAGE_ADOPTION_LIMIT).';
  }
  return result.kind === 'pending'
    ? 'Import needs reconciliation (' + result.code + '). Reselect the exact original package.'
    : 'Project import refused (' + result.code + '). No legacy fallback was used.';
}

export interface PackageImportOptions {
  readonly bridge: Bridge;
  readonly store: PackagePendingStore;
  readonly current: () => boolean;
  readonly canProceed: () => boolean;
  readonly allocateId: () => string;
  readonly approve: (summary: PackageSummary, recovery: boolean) => Promise<boolean>;
  readonly adopt: (
    confirmation: PackageConfirmation,
    prior: Adoption | undefined,
  ) => Promise<Adoption>;
  readonly verifyAdoption: (
    confirmation: PackageConfirmation,
    adoption: Adoption,
  ) => Promise<false | (() => boolean)>;
  readonly changed: (pending: PendingPackageImport | undefined) => void;
}

/** No package contents, paths, or legacy import are sent from this consumer. On any
 * uncertain dispatch, only the original digest/IDs may be used on recovery. */
export async function runNativePackageImport(
  o: PackageImportOptions,
): Promise<PackageImportResult> {
  const pending = (code: string): PackageImportResult => ({ kind: 'pending', code });
  const refused = (code: string): PackageImportResult => ({ kind: 'refused', code });
  const current = () => o.current();
  const proceed = () => current() && o.canProceed();
  const call = (payload: unknown) => o.bridge.invoke(NATIVE_PACKAGE_IMPORT_CHANNEL, payload);
  if (!supportsNativePackageImport(o.bridge) || !proceed())
    return refused('OWNER_OR_CAPABILITY_UNAVAILABLE');
  let previous: PendingPackageImport | undefined;
  try {
    previous = await o.store.read();
  } catch {
    return pending('PENDING_STORAGE_UNAVAILABLE');
  }
  if (!proceed()) return previous ? pending('OWNER_REVOKED') : refused('OWNER_REVOKED');
  const id = previous
    ? identity(previous.summary)
    : { projectId: o.allocateId(), requestKey: o.allocateId() };
  if (
    !isProjectHeadProjectId(id.projectId) ||
    !isProjectHeadProjectId(id.requestKey) ||
    id.projectId === id.requestKey
  )
    return refused('INVALID_IDENTITY');
  let p: ReturnType<typeof prepared>;
  try {
    const v = await call({
      version: 1,
      action: 'prepare',
      projectId: id.projectId,
      requestKey: id.requestKey,
      ...(previous ? { expectedPackageDigest: previous.summary.contentDigest } : {}),
    });
    if (canceled(v, id)) return previous ? pending('RESELECT_REQUIRED') : { kind: 'canceled' };
    const denied = refusal(v);
    if (denied) return previous ? pending(denied) : refused(denied);
    p = prepared(v, id);
    if (!p || (previous && !same(p.summary, previous.summary)))
      return previous ? pending('INVALID_PREPARE_RECEIPT') : refused('INVALID_PREPARE_RECEIPT');
  } catch {
    return previous ? pending('PREPARE_UNAVAILABLE') : refused('PREPARE_UNAVAILABLE');
  }
  const selected = p;
  const request = { ...identity(selected.summary), token: selected.token };
  const cancel = async () => {
    if (current() && previous === undefined) {
      try {
        await call({ version: 1, action: 'cancel', ...request });
      } catch {
        /* No apply dispatched. */
      }
    }
    return previous ? pending('RESELECT_REQUIRED') : { kind: 'canceled' as const };
  };
  if (!proceed()) return cancel();
  let approved = false;
  try {
    approved = await o.approve(selected.summary, previous !== undefined);
  } catch {
    /* no dispatch */
  }
  if (!approved || !proceed()) return cancel();
  let staged = previous ?? { version: 1 as const, summary: selected.summary };
  const change = async (
    before: PendingPackageImport | undefined,
    after: PendingPackageImport | undefined,
  ) => {
    if (
      !current() ||
      !(await o.store.compareAndSet(before, after, current)) ||
      !same(await o.store.read(), after)
    )
      return false;
    if (!current()) return false;
    o.changed(after);
    return current();
  };
  try {
    if (previous === undefined && !(await change(undefined, staged)))
      return pending('PENDING_STAGE_UNCONFIRMED');
    if (!same(await o.store.read(), staged) || !proceed()) return pending('PENDING_RETAINED');
  } catch {
    return pending('PENDING_STORAGE_UNAVAILABLE');
  }
  let response: unknown;
  try {
    response = await call({ version: 1, action: 'apply', ...request });
  } catch {
    return pending('PUBLICATION_UNCONFIRMED');
  }
  if (!current()) return pending('OWNER_REVOKED');
  const denied = refusal(response);
  if (denied !== undefined && previous === undefined && FIRST_REFUSALS.has(denied)) {
    try {
      if (await change(staged, undefined)) return refused(denied);
    } catch {
      /* keep uncertain */
    }
    return pending('PENDING_RETIRE_UNCONFIRMED');
  }
  const receipt = confirmed(response, selected.summary);
  if (!receipt || (staged.adopted && receipt.revision !== staged.adopted.revision))
    return pending(pendingCode(response, request) ?? denied ?? 'INVALID_CREATION_RECEIPT');
  if (!proceed()) return pending('LOCAL_ADOPTION_PENDING');
  try {
    const adoption = await o.adopt(receipt, staged.adopted);
    if (
      !revision(adoption.revision) ||
      adoption.revision !== receipt.revision ||
      !digest(adoption.bundleDigest) ||
      (staged.adopted && !same(staged.adopted, adoption)) ||
      !proceed()
    )
      return pending('LOCAL_ADOPTION_PENDING');
    const adopted: PendingPackageImport = { ...staged, adopted: adoption };
    if (!(await change(staged, adopted))) return pending('ADOPTION_RECORD_UNCONFIRMED');
    staged = adopted;
    if (!same(await o.store.read(), staged) || !proceed())
      return pending('ADOPTION_RECORD_UNCONFIRMED');
    const ack = await call({
      version: 1,
      action: 'acknowledge',
      ...request,
      revision: receipt.revision,
    });
    if (!released(ack, request) || !current()) return pending('ACKNOWLEDGEMENT_UNCONFIRMED');
    if (!proceed()) return pending('POST_ACK_HEAD_UNCONFIRMED');
    const verified = await o.verifyAdoption(receipt, adoption);
    const canRetire = () => proceed() && verified !== false && verified();
    if (!canRetire()) return pending('POST_ACK_HEAD_UNCONFIRMED');
    let retired = false;
    let completed = false;
    try {
      // The CAS uses this live synchronous fence inside its transaction.
      // Recheck again after the committed delete/readback, before activation.
      retired = await o.store.compareAndSet(staged, undefined, canRetire);
      if (!retired || (await o.store.read()) !== undefined || !canRetire())
        return pending('PENDING_RETIRE_UNCONFIRMED');
      o.changed(undefined);
      if (!canRetire()) return pending('PENDING_RETIRE_UNCONFIRMED');
      completed = true;
      return { kind: 'complete', confirmation: receipt };
    } finally {
      // If a conflict arrives after the delete committed, restore only the
      // same durable adopted record, never replace another pending operation.
      // On authority loss or unavailable storage the success receipt survives
      // and no completion/activation is reported.
      if (retired && !completed && current() && (await o.store.read()) === undefined)
        await change(undefined, staged);
    }
  } catch {
    return pending('LOCAL_ADOPTION_OR_ACK_PENDING');
  }
}

/** A confirmed receipt is not a usable editor head until a separate, validated head
 * read returns the exact destination/revision and summary. Never use a legacy mirror. */
export function matchesPackageHead(
  bundle: unknown,
  summary: PackageSummary,
): bundle is ProjectDocumentBundle {
  return (
    isProjectHeadBundle(bundle) &&
    bundle.timeline.id === summary.projectId &&
    bundle.visual.id === summary.projectId &&
    bundle.lookInstances.id === summary.projectId &&
    bundle.visual.title === summary.title &&
    Object.keys(bundle.visual.compositions).length === summary.documents.compositions &&
    Object.keys(bundle.visual.assets).length === summary.documents.assets &&
    Object.keys(bundle.lookInstances.instances).length === summary.documents.lookInstances &&
    (bundle.graph !== undefined) === summary.documents.graph &&
    (bundle.artifacts !== undefined) === summary.documents.artifacts
  );
}

function canonicalPackageJson(value: unknown): string {
  // Direct lexical serialization for equality, including numeric object keys.
  const stable = (v: unknown): string => {
    if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
    if (record(v))
      return (
        '{' +
        Object.keys(v)
          .sort()
          .map((k) => JSON.stringify(k) + ':' + stable(v[k]))
          .join(',') +
        '}'
      );
    return JSON.stringify(v) ?? 'null';
  };
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error('Bundle is not JSON serializable.');
  return stable(JSON.parse(serialized) as unknown);
}

type PackageHeadExpectation =
  | (PackageSummary & { readonly revision: string })
  | {
      readonly projectId: string;
      readonly title: string;
      readonly revision: string;
      /** A saved-folder duplicate must match its independently derived exact bundle. */
      readonly expectedBundleDigest: string;
    };
interface AdoptionOptions {
  readonly bridge: Bridge;
  readonly storage: ProjectWriterStorage;
  readonly writer: ProjectWriterHandle;
  readonly canProceed: () => boolean;
  readonly flush: () => void;
}
/** Strict, non-migrating read for package recovery. The general library reader
 * intentionally treats corrupt data as empty; that is not safe for recovery writes.
 * Preserve every unrelated row and unknown field in a valid catalog. */
interface PackageCatalog {
  readonly version: 1 | 2 | 3 | 4;
  readonly projects: Record<string, ProjectCatalogEntry>;
}
function readPackageCatalog(storage: ProjectWriterStorage): PackageCatalog {
  const raw = storage.getItem(PROJECT_CATALOG_KEY);
  if (raw === null) return { version: 4, projects: {} };
  const parsed: unknown = JSON.parse(raw);
  if (
    !record(parsed) ||
    ![1, 2, 3, 4].includes(parsed.version as number) ||
    !record(parsed.projects) ||
    !Object.entries(parsed.projects).every(
      ([id, entry]) =>
        record(entry) &&
        entry.id === id &&
        typeof entry.title === 'string' &&
        typeof entry.createdAt === 'string' &&
        typeof entry.updatedAt === 'string' &&
        typeof entry.timelineProjectId === 'string' &&
        typeof entry.visualProjectId === 'string' &&
        (entry.trashedAt === undefined || typeof entry.trashedAt === 'string'),
    )
  )
    throw new Error('Invalid project catalog; preserve it before package recovery.');
  return parsed as unknown as PackageCatalog;
}
export function assertPackageCatalogReadable(storage: ProjectWriterStorage): void {
  readPackageCatalog(storage);
}
export function getPackageCatalogProject(
  storage: ProjectWriterStorage,
  id: string,
): ProjectCatalogEntry | undefined {
  const catalog = readPackageCatalog(storage);
  return Object.hasOwn(catalog.projects, id) ? catalog.projects[id] : undefined;
}
export function insertPackageCatalogProject(
  storage: ProjectWriterStorage,
  entry: ProjectCatalogEntry,
): void {
  const catalog = readPackageCatalog(storage);
  if (Object.hasOwn(catalog.projects, entry.id))
    throw new Error('The local catalog changed during package recovery.');
  storage.setItem(
    PROJECT_CATALOG_KEY,
    JSON.stringify({
      ...catalog,
      projects: { ...catalog.projects, [entry.id]: entry },
    }),
  );
}
function entryForBundle(id: string, bundle: ProjectDocumentBundle): ProjectCatalogEntry {
  const { timeline, visual } = bundle;
  const canvas = visual.compositions[visual.rootCompositionId]!;
  return {
    id,
    title: visual.title,
    createdAt: visual.createdAt,
    updatedAt: visual.updatedAt,
    timelineProjectId: timeline.id,
    visualProjectId: visual.id,
    canvas: { width: canvas.width, height: canvas.height },
  };
}
function orphanDraftRows(storage: ProjectWriterStorage, scoped: string): Map<string, string> {
  if (storage.length === undefined || storage.key === undefined)
    throw new Error('Draft enumeration is unavailable.');
  const rows = new Map<string, string>();
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(scoped)) {
      const value = storage.getItem(key);
      if (value === null) throw new Error('Draft data changed during recovery.');
      rows.set(key, value);
    }
  }
  return rows;
}
/** Recover only an unambiguous, complete, exact generation. The actual adoption
 * loader runs against immutable copies with a candidate v1 pointer. It has no
 * authority to write the real logs. Any divergent, incomplete, extra, or
 * ambiguous generation remains untouched for manual recovery. */
export async function recoverExactPackageDraftPointer(
  storage: ProjectWriterStorage,
  entry: ProjectCatalogEntry,
  bundle: ProjectDocumentBundle,
  writer: ProjectWriterHandle,
  canProceed: () => boolean,
  allowPartialFirstAdoption = false,
): Promise<boolean> {
  const adoption = await import('./native-editor-draft-adoption.js');
  const session = await import('./editor-session.js');
  const { DUAL_LENS_FLAG_KEY } = await import('@joy-media/project-schema');
  if (!canProceed()) throw new Error('Package recovery authority changed.');
  writer.assertActive();
  assertPackageCatalogReadable(storage);
  const scoped = adoption.ADOPTED_NATIVE_DRAFT_DATA_PREFIX + encodeURIComponent(entry.id) + ':';
  const pointerKey = adoption.adoptedNativeDraftPointerKey(entry.id);
  if (storage.getItem(pointerKey) !== null) throw new Error('Draft pointer already exists.');
  const rows = orphanDraftRows(storage, scoped);
  if (rows.size === 0) return false;
  const expected = new Set([
    session.TIMELINE_PROJECT_LOG_KEY,
    session.VISUAL_OBJECT_PROJECT_LOG_KEY,
    session.LOOK_INSTANCES_LOG_KEY,
    ...(bundle.graph === undefined ? [] : [session.WORKFLOW_GRAPH_LOG_KEY]),
    ...(bundle.artifacts === undefined ? [] : [session.CREATIVE_ARTIFACT_LOG_KEY]),
  ]);
  const generations = new Set<number>();
  let bytes = 0;
  for (const [key, value] of rows) {
    const suffix = key.slice(scoped.length);
    const match = /^([1-9][0-9]*):(.+)$/u.exec(suffix);
    if (!match) throw new Error('Unrecognized orphan draft key.');
    const generation = Number(match[1]),
      domain = decodeURIComponent(match[2]!);
    if (
      !Number.isSafeInteger(generation) ||
      encodeURIComponent(domain) !== match[2] ||
      !expected.delete(domain)
    )
      throw new Error('Ambiguous or unexpected orphan draft data.');
    generations.add(generation);
    const raw: unknown = JSON.parse(value);
    if (
      !record(raw) ||
      !record(raw.projects) ||
      Object.keys(raw.projects).length !== 1 ||
      !Object.hasOwn(raw.projects, entry.id)
    )
      throw new Error('Orphan draft contains unexpected project records.');
    bytes += new TextEncoder().encode(value).byteLength;
  }
  if (generations.size !== 1 || bytes > 4 * 1024 * 1024)
    throw new Error('Ambiguous or oversized orphan draft.');
  const generation = [...generations][0]!;
  const pointer = JSON.stringify({
    version: 1,
    catalogProjectId: entry.id,
    generation,
    graphPresent: bundle.graph !== undefined,
    artifactsPresent: bundle.artifacts !== undefined,
  });
  const flag = storage.getItem(DUAL_LENS_FLAG_KEY);
  const snapshot = new Map(rows);
  const additions = new Map<string, string>();
  if (expected.size !== 0) {
    // Only an unadopted, confirmed first import with no catalog/binding or
    // pointer is eligible for completing a partial first generation.
    // Generate exact initial snapshot bytes using the real adopter in memory;
    // never use an incomplete real namespace as input to a destructive reseed.
    if (
      !allowPartialFirstAdoption ||
      generation !== 1 ||
      getPackageCatalogProject(storage, entry.id) !== undefined ||
      readBinding(storage, entry.id).kind !== 'missing'
    )
      throw new Error('Incomplete orphan draft; preserve it for recovery.');
    const fresh = new Map<string, string>();
    if (flag !== null) fresh.set(DUAL_LENS_FLAG_KEY, flag);
    const generated: ProjectWriterStorage = {
      getItem: (key) => fresh.get(key) ?? null,
      setItem: (key, value) => {
        fresh.set(key, value);
      },
      removeItem: (key) => {
        fresh.delete(key);
      },
    };
    const seeded = adoption.adoptNativeEditorSessionDraft(generated, entry, bundle, writer);
    if (
      !seeded.bundle ||
      canonicalPackageJson(seeded.bundle) !== canonicalPackageJson(bundle) ||
      fresh.get(pointerKey) !== pointer
    )
      throw new Error('Could not derive the exact first adoption namespace.');
    const generatedRows = [...fresh].filter(([key]) => key.startsWith(scoped));
    if (
      generatedRows.length !== rows.size + expected.size ||
      [...rows].some(([key, value]) => fresh.get(key) !== value)
    )
      throw new Error('Partial draft differs from the exact first adoption.');
    for (const [key, value] of generatedRows) {
      if (!rows.has(key)) {
        const domain = decodeURIComponent(key.slice(scoped.length).replace(/^1:/u, ''));
        if (!expected.delete(domain)) throw new Error('Unexpected first adoption data.');
        additions.set(key, value);
        snapshot.set(key, value);
      }
    }
    if (expected.size !== 0) throw new Error('Could not reconstruct all missing initial logs.');
  }
  snapshot.set(pointerKey, pointer);
  if (flag !== null) snapshot.set(DUAL_LENS_FLAG_KEY, flag);
  let attemptedMutation = false;
  const readonlySnapshot: ProjectWriterStorage = {
    getItem: (key) => snapshot.get(key) ?? null,
    setItem: (key, value) => {
      if (snapshot.get(key) !== value) {
        attemptedMutation = true;
        throw new Error('Orphan validation attempted a mutation.');
      }
    },
    removeItem: (key) => {
      if (snapshot.has(key)) {
        attemptedMutation = true;
        throw new Error('Orphan validation attempted a removal.');
      }
    },
  };
  const candidate = adoption.loadAdoptedNativeEditorSessionDraft(readonlySnapshot, entry, writer);
  if (
    attemptedMutation ||
    candidate.kind !== 'found' ||
    !candidate.draft.bundle ||
    canonicalPackageJson(candidate.draft.bundle) !== canonicalPackageJson(bundle)
  )
    throw new Error('Orphan draft differs from the exact saved package head.');
  if (!canProceed()) throw new Error('Package recovery authority changed.');
  writer.assertActive();
  assertPackageCatalogReadable(storage);
  const current = orphanDraftRows(storage, scoped);
  if (
    storage.getItem(pointerKey) !== null ||
    current.size !== rows.size ||
    [...rows].some(([key, value]) => current.get(key) !== value) ||
    storage.getItem(DUAL_LENS_FLAG_KEY) !== flag
  )
    throw new Error('Orphan draft changed during validation.');
  const guarded = writer.guardStorage(storage);
  // Fill only proven missing bytes. An interrupted fill is another verifiable
  // partial first generation; never clear or rewrite surviving document logs.
  for (const [key, value] of additions) {
    if (!canProceed() || storage.getItem(key) !== null)
      throw new Error('Missing draft data changed before recovery.');
    assertPackageCatalogReadable(storage);
    guarded.setItem(key, value);
    if (storage.getItem(key) !== value) throw new Error('Recovered draft log was not retained.');
  }
  if (!canProceed() || storage.getItem(pointerKey) !== null)
    throw new Error('Draft authority changed before pointer publication.');
  assertPackageCatalogReadable(storage);
  const beforePointer = orphanDraftRows(storage, scoped);
  const finalRows = new Map([...rows, ...additions]);
  if (
    beforePointer.size !== finalRows.size ||
    [...finalRows].some(([key, value]) => beforePointer.get(key) !== value)
  )
    throw new Error('Draft generation changed before pointer publication.');
  guarded.setItem(pointerKey, pointer);
  if (storage.getItem(pointerKey) !== pointer)
    throw new Error('Recovered pointer was not retained.');
  return true;
}

function parseBinding(raw: string | null, id: string) {
  if (raw === null) return { kind: 'missing' as const };
  // Match ProjectHeadLifecycle's witness size limit.
  if (new TextEncoder().encode(raw).byteLength > 1024) return { kind: 'invalid' as const };
  try {
    const v: unknown = JSON.parse(raw);
    if (
      record(v) &&
      v.version === 1 &&
      v.projectId === id &&
      revision(v.revision) &&
      digest(v.bundleSha256)
    )
      return { kind: 'found' as const, revision: v.revision, bundleDigest: v.bundleSha256 };
  } catch {
    /* preserve malformed storage */
  }
  return { kind: 'invalid' as const };
}
function readBinding(storage: ProjectWriterStorage, id: string) {
  return parseBinding(storage.getItem('joy-media.project-head-binding.v1:' + id), id);
}
/** A package replay may create a missing witness, but must never replace a
 * conflicting local witness (including one appearing across an await). */
export function createPackageBindingFence(
  storage: ProjectWriterStorage,
  id: string,
  expected: Adoption,
  current: () => boolean,
) {
  const key = 'joy-media.project-head-binding.v1:' + id;
  const matches = (binding: ReturnType<typeof parseBinding>) =>
    binding.kind === 'found' &&
    binding.revision === expected.revision &&
    binding.bundleDigest === expected.bundleDigest;
  const assertCompatible = () => {
    if (!current()) throw new Error('Project package import authority changed.');
    const binding = readBinding(storage, id);
    if (binding.kind !== 'missing' && !matches(binding))
      throw new Error('The local binding differs. Preserve it for manual recovery.');
    return binding;
  };
  const requireExact = () => {
    if (!matches(assertCompatible())) throw new Error('The verified local binding is missing.');
  };
  const guarded: ProjectWriterStorage = {
    getItem(requested) {
      if (requested !== key) throw new Error('Unexpected package binding key.');
      assertCompatible();
      return storage.getItem(key);
    },
    setItem(requested, raw) {
      if (requested !== key || !matches(parseBinding(raw, id)))
        throw new Error('Unexpected package binding publication.');
      // Recheck at the actual synchronous write boundary. Even a matching
      // existing marker is preserved byte-for-byte rather than canonicalized.
      if (assertCompatible().kind === 'missing') storage.setItem(key, raw);
      requireExact();
    },
  };
  return { assertCompatible, requireExact, storage: guarded };
}
export function createNativePackageAdoption({
  bridge,
  storage,
  writer,
  canProceed,
  flush,
}: AdoptionOptions) {
  const requireCurrent = () => {
    if (!canProceed()) throw new Error('Project package import authority changed.');
  };
  const readCurrentHead = async (confirmation: PackageHeadExpectation) => {
    requireCurrent();
    const native = await import('./project-head-client.js');
    requireCurrent();
    if (bridge.channels?.includes('desktop.media.project.lifecycle.get')) {
      const lifecycle = await native.readDesktopProjectLifecycle(bridge, confirmation.projectId);
      requireCurrent();
      if (
        lifecycle.kind !== 'found' ||
        lifecycle.state !== 'active' ||
        lifecycle.revision !== confirmation.revision
      )
        throw new Error('The native import revision is no longer the active saved revision.');
    }
    const pendingHeads = new native.IndexedDbPendingProjectHeadStore();
    const approvedModule = await import('./native-approved-project-head-client.js');
    const pendingApproved = new native.IndexedDbPendingProjectHeadStore(
      approvedModule.APPROVED_PROJECT_HEAD_PENDING_DATABASE,
    );
    try {
      if (
        (await pendingHeads.read(confirmation.projectId)) !== undefined ||
        (await pendingApproved.read(confirmation.projectId)) !== undefined
      )
        throw new Error('A separate pending project edit requires reconciliation.');
      requireCurrent();
      const transport = native.createDesktopProjectHeadTransport(bridge);
      // The import verification client has no native publication authority.
      const client = new native.ProjectHeadClient({
        transport: {
          get: transport.get,
          put: async () => {
            throw new Error('Import cannot publish a legacy head.');
          },
        },
        store: {
          read: (id) => pendingHeads.read(id),
          stage: async () => false,
          remove: async () => false,
        },
      });
      const head = await client.get(confirmation.projectId);
      requireCurrent();
      if (
        head.kind !== 'found' ||
        head.projectId !== confirmation.projectId ||
        head.revision !== confirmation.revision ||
        ('expectedBundleDigest' in confirmation
          ? !isProjectHeadBundle(head.bundle) ||
            head.bundle.timeline.id !== confirmation.projectId ||
            head.bundle.visual.id !== confirmation.projectId ||
            head.bundle.lookInstances.id !== confirmation.projectId ||
            head.bundle.visual.title !== confirmation.title
          : !matchesPackageHead(head.bundle, confirmation))
      )
        throw new Error('The exact native import head could not be verified.');
      // Obtain the witness digest through the existing lifecycle itself. The
      // witness is initially written only to isolated memory; the read-only
      // client cannot publish, promote or retire a pending head. This avoids a
      // second canonical hash implementation (integer-key enumeration differs).
      const { ProjectHeadLifecycle } = await import('./project-head-lifecycle.js');
      requireCurrent();
      const values = new Map<string, string>();
      const witnessStorage: ProjectWriterStorage = {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
          values.set(key, value);
        },
      };
      const witnessLifecycle = new ProjectHeadLifecycle({
        client,
        storage: witnessStorage,
        policyDigest: 'desktop-editor-authority-v1',
        operationDigest: 'desktop-editor-snapshot-v1',
        canPromoteLegacy: () => false,
      });
      try {
        const checked = await witnessLifecycle.open(
          entryForBundle(head.projectId, head.bundle),
          () => head.bundle,
          canProceed,
        );
        requireCurrent();
        const witness = readBinding(witnessStorage, head.projectId);
        if (
          checked.kind !== 'bound' ||
          checked.localState !== 'matched' ||
          checked.revision !== head.revision ||
          canonicalPackageJson(checked.bundle) !== canonicalPackageJson(head.bundle) ||
          witness.kind !== 'found' ||
          witness.revision !== head.revision ||
          ('expectedBundleDigest' in confirmation &&
            witness.bundleDigest !== confirmation.expectedBundleDigest)
        )
          throw new Error('Could not derive the canonical native binding.');
        return { ...head, bundleDigest: witness.bundleDigest };
      } finally {
        witnessLifecycle.cancel();
      }
    } finally {
      await pendingHeads.close().catch(() => undefined);
      await pendingApproved.close().catch(() => undefined);
    }
  };
  const adopt = async (
    confirmation: PackageHeadExpectation,
    prior: Adoption | undefined,
    completedRecovery = false,
  ): Promise<Adoption> => {
    const head = await readCurrentHead(confirmation);
    const digest = head.bundleDigest;
    requireCurrent();
    if (prior && (prior.revision !== head.revision || prior.bundleDigest !== digest))
      throw new Error('The saved import no longer matches the adopted revision.');
    const adoption = await import('./native-editor-draft-adoption.js');
    const native = await import('./project-head-client.js');
    const lifecycleModule = await import('./project-head-lifecycle.js');
    requireCurrent();
    const entry = entryForBundle(confirmation.projectId, head.bundle);
    const binding = createPackageBindingFence(
      writer.guardStorage(storage),
      entry.id,
      { revision: head.revision, bundleDigest: digest },
      canProceed,
    );
    const requireCompatible = () => {
      requireCurrent();
      writer.assertActive();
      binding.assertCompatible();
    };
    const canAdopt = () => {
      if (!canProceed()) return false;
      requireCompatible();
      return true;
    };
    requireCompatible();
    const previous = getPackageCatalogProject(storage, entry.id);
    if (
      previous &&
      (previous.trashedAt !== undefined ||
        previous.title !== entry.title ||
        previous.createdAt !== entry.createdAt ||
        previous.timelineProjectId !== entry.timelineProjectId ||
        previous.visualProjectId !== entry.visualProjectId)
    )
      throw new Error('The local project card conflicts with the confirmed import.');
    let loaded = adoption.loadAdoptedNativeEditorSessionDraft(storage, entry, writer);
    if (
      loaded.kind === 'missing' &&
      (await recoverExactPackageDraftPointer(
        storage,
        entry,
        head.bundle,
        writer,
        canAdopt,
        !completedRecovery &&
          prior === undefined &&
          previous === undefined &&
          readBinding(storage, entry.id).kind === 'missing',
      ))
    ) {
      requireCompatible();
      loaded = adoption.loadAdoptedNativeEditorSessionDraft(storage, entry, writer);
    }
    requireCompatible();
    assertPackageCatalogReadable(storage);
    const draft =
      loaded.kind === 'found'
        ? loaded.draft
        : loaded.kind === 'missing' && (previous === undefined || completedRecovery)
          ? adoption.adoptNativeEditorSessionDraft(storage, entry, head.bundle, writer)
          : undefined;
    if (!draft?.bundle || canonicalPackageJson(draft.bundle) !== canonicalPackageJson(head.bundle))
      throw new Error('The existing local draft could not be verified. Preserve it for recovery.');
    const pendingHeads = new native.IndexedDbPendingProjectHeadStore();
    const transport = native.createDesktopProjectHeadTransport(bridge);
    const client = new native.ProjectHeadClient({
      transport: {
        get: transport.get,
        put: async () => {
          throw new Error('Import cannot publish a legacy head.');
        },
      },
      store: {
        read: (id) => pendingHeads.read(id),
        stage: async () => false,
        remove: async () => false,
      },
    });
    const lifecycle = new lifecycleModule.ProjectHeadLifecycle({
      client,
      storage: binding.storage,
      policyDigest: 'desktop-editor-authority-v1',
      operationDigest: 'desktop-editor-snapshot-v1',
      canPromoteLegacy: () => false,
    });
    try {
      const bound = await lifecycle.open(entry, () => draft.bundle, canAdopt);
      requireCompatible();
      binding.requireExact();
      if (
        bound.kind !== 'bound' ||
        bound.localState !== 'matched' ||
        bound.revision !== head.revision ||
        canonicalPackageJson(bound.bundle) !== canonicalPackageJson(head.bundle)
      )
        throw new Error('Could not bind the exact native import revision.');
    } finally {
      lifecycle.cancel();
      await pendingHeads.close().catch(() => undefined);
    }
    requireCompatible();
    binding.requireExact();
    assertPackageCatalogReadable(storage);
    const written = readBinding(storage, entry.id);
    if (
      written.kind !== 'found' ||
      written.revision !== head.revision ||
      written.bundleDigest !== digest
    )
      throw new Error('Canonical binding differs from the verified head.');
    if (!previous) insertPackageCatalogProject(writer.guardStorage(storage), entry);
    const persisted = getPackageCatalogProject(storage, entry.id);
    const adopted = adoption.loadAdoptedNativeEditorSessionDraft(storage, entry, writer);
    if (
      !persisted ||
      persisted.trashedAt !== undefined ||
      persisted.title !== entry.title ||
      persisted.timelineProjectId !== entry.timelineProjectId ||
      persisted.visualProjectId !== entry.visualProjectId ||
      adopted.kind !== 'found' ||
      !adopted.draft.bundle ||
      canonicalPackageJson(adopted.draft.bundle) !== canonicalPackageJson(head.bundle)
    )
      throw new Error('Could not verify the guarded local import adoption.');
    flush();
    requireCompatible();
    binding.requireExact();
    const last = await readCurrentHead(confirmation);
    requireCompatible();
    binding.requireExact();
    if (
      last.bundleDigest !== digest ||
      canonicalPackageJson(last.bundle) !== canonicalPackageJson(head.bundle)
    )
      throw new Error('The native import changed during local adoption.');
    return { revision: head.revision, bundleDigest: digest };
  };

  const verify = async (
    confirmation: PackageHeadExpectation,
    prior: Adoption,
  ): Promise<false | (() => boolean)> => {
    const head = await readCurrentHead(confirmation);
    const digest = head.bundleDigest;
    requireCurrent();
    if (head.revision !== prior.revision || digest !== prior.bundleDigest) return false;
    const entry = getPackageCatalogProject(storage, confirmation.projectId);
    if (
      !entry ||
      entry.trashedAt !== undefined ||
      entry.timelineProjectId !== confirmation.projectId ||
      entry.visualProjectId !== confirmation.projectId ||
      entry.title !== confirmation.title
    )
      return false;
    const exactBinding = () => {
      try {
        writer.assertActive();
        if (!canProceed()) return false;
        const binding = readBinding(storage, entry.id);
        return (
          binding.kind === 'found' &&
          binding.revision === prior.revision &&
          binding.bundleDigest === prior.bundleDigest
        );
      } catch {
        return false;
      }
    };
    if (!exactBinding()) return false;
    const adoption = await import('./native-editor-draft-adoption.js');
    requireCurrent();
    if (!exactBinding()) return false;
    const draft = adoption.loadAdoptedNativeEditorSessionDraft(storage, entry, writer);
    return draft.kind === 'found' &&
      draft.draft.bundle !== undefined &&
      canonicalPackageJson(draft.draft.bundle) === canonicalPackageJson(head.bundle) &&
      exactBinding()
      ? exactBinding
      : false;
  };
  return { adopt, verify };
}
/** Scan durable successes before exposing allocation after restart. Existing complete
 * local data may represent later legitimate edits; do not replace it with an initial
 * receipt. If local metadata was lost, only an exact authoritative creation head
 * can be adopted automatically. No chooser/apply, legacy promotion or new ID. */
export async function reconcileCompletedPackageImports(
  store: PackageStartupStore,
  pending: PendingPackageImport | undefined,
  options: Omit<AdoptionOptions, 'bridge'> & { readonly bridge: Bridge | undefined },
): Promise<readonly PackageRecoveryIssue[]> {
  const records = await store.readCompleted();
  const issues: PackageRecoveryIssue[] = [];
  const { bridge, storage, writer, canProceed } = options;
  assertPackageCatalogReadable(storage);
  const requireCurrent = () => {
    if (!canProceed()) throw new Error('Package recovery authority changed.');
  };
  const native = await import('./project-head-client.js');
  const draftModule = await import('./native-editor-draft-adoption.js');
  requireCurrent();
  for (const receipt of records) {
    const id = receipt.summary.projectId;
    if (pending?.summary.projectId === id) continue;
    requireCurrent();
    const issue = (reason: string) =>
      issues.push({ projectId: id, title: receipt.summary.title, reason });
    try {
      const card = getPackageCatalogProject(storage, id);
      const binding = readBinding(storage, id);
      const pointer = draftModule.hasAdoptedNativeEditorSessionDraftPointer(storage, id);
      if (
        card &&
        card.timelineProjectId === id &&
        card.visualProjectId === id &&
        binding.kind === 'found' &&
        pointer
      ) {
        if (card.trashedAt !== undefined) continue;
        const local = draftModule.loadAdoptedNativeEditorSessionDraft(storage, card, writer);
        if (local.kind === 'found') continue;
      }
      if (
        !bridge?.channels?.includes('desktop.media.project.lifecycle.get') ||
        !bridge.channels.includes('desktop.media.project.head.get')
      ) {
        issue('The saved native project is unavailable on this build.');
        continue;
      }
      const lifecycle = await native.readDesktopProjectLifecycle(bridge, id);
      requireCurrent();
      if (
        lifecycle.kind === 'purged' ||
        (lifecycle.kind === 'found' && lifecycle.state === 'trashed')
      ) {
        if (card && card.trashedAt === undefined)
          issue('The saved project is no longer active. Preserve the local recovery data.');
        continue;
      }
      if (lifecycle.kind !== 'found' || lifecycle.revision !== receipt.adopted.revision) {
        issue(
          'The current native revision differs or is unavailable. Preserve the exact project ID for manual recovery.',
        );
        continue;
      }
      if (
        binding.kind === 'invalid' ||
        (binding.kind === 'found' &&
          (binding.revision !== receipt.adopted.revision ||
            binding.bundleDigest !== receipt.adopted.bundleDigest))
      ) {
        issue('The local binding differs. Preserve it for manual recovery.');
        continue;
      }
      const expectation = { ...receipt.summary, revision: receipt.adopted.revision };
      const adoption = createNativePackageAdoption({ ...options, bridge });
      await adoption.adopt(expectation, receipt.adopted, true);
      requireCurrent();
      const verified = await adoption.verify(expectation, receipt.adopted);
      if (!verified || !verified()) issue('The exact local import recovery could not be verified.');
    } catch {
      requireCurrent();
      issue(
        'The saved import has incomplete or conflicting local data. Preserve it and retry recovery.',
      );
    }
  }
  requireCurrent();
  return issues;
}
