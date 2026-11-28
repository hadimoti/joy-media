import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  applyProfileOperation,
  PROFILE_PLUGIN_KEY,
  PROFILE_ROW_KEYS,
  PROFILE_STORAGE_KEYS,
  PROFILE_UI_KEY,
  ProfileSettingsError,
  profileEditorPreferences,
  profilePluginState,
  profileRecord,
  profileSettingsView,
  validateProfilePluginTransition,
  type ProfileOperation,
  type ProfileSettingsLegacy,
  type ProfileSettingsSnapshot,
  type ProfileStorageKey,
} from './profile-settings-contract.js';

const ROW_LIMIT = 1024 * 1024;
// The colon namespace is reserved for durable Undo receipts.
const REQUEST = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const REVISION = /^profile-[a-f0-9]{64}$/u;
const TABLE = 'profile_settings_receipts_v1';
interface Row {
  readonly raw: string | null;
  readonly uiDefault?: string;
  readonly nonce: string;
}
interface ReadState {
  readonly snapshot: ProfileSettingsSnapshot;
  readonly encoded: Readonly<Record<ProfileStorageKey, string>>;
}
export interface ProfilePreparedPlan {
  readonly schemaVersion: 1;
  readonly kind: 'joy-media-profile-plan';
  readonly scope: 'desktop-profile';
  readonly profileIdentity: string;
  readonly requestKey: string;
  readonly baseRevision: string;
  readonly operation: ProfileOperation;
  readonly digest: string;
  readonly before: ReturnType<typeof profileSettingsView>;
  readonly after: ReturnType<typeof profileSettingsView>;
}
export interface ProfileSettingsReceipt {
  readonly schemaVersion: 1;
  readonly scope: 'desktop-profile';
  readonly requestKey: string;
  readonly operation:
    ProfileOperation | { readonly kind: 'profile.undo'; readonly requestKey: string };
  readonly baseRevision: string;
  readonly resultingRevision: string;
  readonly noOp: boolean;
  readonly before: ReturnType<typeof profileSettingsView>;
  readonly after: ReturnType<typeof profileSettingsView>;
}
interface SavedReceipt {
  readonly digest: string;
  readonly receipt_json: string;
  readonly before_json: string;
  readonly after_json: string;
}
function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
function stable(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (profileRecord(value))
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ':' + stable(value[key]))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}
function fail(code: string, message: string): never {
  throw new ProfileSettingsError(code, message);
}
export function desktopProfileDatabase(profile: string): string {
  if (!isAbsolute(profile) || !existsSync(profile) || !lstatSync(profile).isDirectory())
    return fail('PROFILE_PATH_INVALID', 'Select an existing absolute Desktop user-data directory.');
  const path = join(realpathSync(profile), 'joy-media.sqlite3');
  if (!existsSync(path) || !lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())
    return fail(
      'PROFILE_NOT_INITIALIZED',
      'Open this isolated Desktop profile once before using profile commands.',
    );
  return path;
}
function identity(profile: string): string {
  return hash(desktopProfileDatabase(profile));
}
function boundedString(value: unknown, nullable = false): value is string | null {
  return (
    (nullable && value === null) ||
    (typeof value === 'string' && Buffer.byteLength(value) <= ROW_LIMIT)
  );
}
function readState(db: DatabaseSync): ReadState {
  const present = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='app_settings'")
    .get();
  if (!present)
    return fail(
      'PROFILE_NOT_INITIALIZED',
      'The selected database is not an initialized Desktop profile.',
    );
  // One SQLite statement observes both authority rows in the same read snapshot.
  // readState also runs inside write transactions, so it must not nest BEGIN.
  const stored = db
    .prepare('SELECT key, value FROM app_settings WHERE key IN (?, ?)')
    .all(...PROFILE_STORAGE_KEYS.map((key) => PROFILE_ROW_KEYS[key])) as {
    key: string;
    value: string;
  }[];
  const encoded = {} as Record<ProfileStorageKey, string>;
  const rows = {} as Record<ProfileStorageKey, Row>;
  for (const key of PROFILE_STORAGE_KEYS) {
    const result = stored.find((row) => row.key === PROFILE_ROW_KEYS[key]);
    if (!result)
      return fail(
        'PROFILE_NOT_INITIALIZED',
        'Open the editor in this Desktop profile once to preserve its existing preferences before CLI access.',
      );
    if (!boundedString(result.value))
      return fail('PROFILE_INVALID', 'The profile authority row exceeds its supported size.');
    let row: unknown;
    try {
      row = JSON.parse(result.value);
    } catch {
      return fail('PROFILE_INVALID', 'The profile authority row is malformed; it was preserved.');
    }
    if (
      !profileRecord(row) ||
      row.version !== 1 ||
      typeof row.nonce !== 'string' ||
      !boundedString(row.raw, true) ||
      (key === PROFILE_UI_KEY && !boundedString(row.uiDefault))
    )
      return fail('PROFILE_INVALID', 'The profile authority row is unsupported; it was preserved.');
    encoded[key] = result.value;
    rows[key] = row as unknown as Row;
  }
  return {
    encoded,
    snapshot: {
      schemaVersion: 1,
      revision: 'profile-' + hash(stable(encoded)),
      values: {
        [PROFILE_UI_KEY]: rows[PROFILE_UI_KEY].raw,
        [PROFILE_PLUGIN_KEY]: rows[PROFILE_PLUGIN_KEY].raw,
      },
      uiDefault: rows[PROFILE_UI_KEY].uiDefault!,
    },
  };
}
function withDatabase<T>(profile: string, readonly: boolean, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(desktopProfileDatabase(profile), { readOnly: readonly });
  try {
    return run(db);
  } finally {
    db.close();
  }
}
export function readDesktopProfileSettings(profile: string): ProfileSettingsSnapshot {
  return withDatabase(profile, true, (db) => readState(db).snapshot);
}
/** Main editor only; additive one-time import. Original Chromium strings are never removed or rewritten. */
export function initializeDesktopProfileSettings(
  profile: string,
  legacy: ProfileSettingsLegacy,
): ProfileSettingsSnapshot {
  if (
    !profileRecord(legacy) ||
    !profileRecord(legacy.values) ||
    !boundedString(legacy.uiDefault) ||
    PROFILE_STORAGE_KEYS.some((key) => !boundedString(legacy.values[key], true))
  )
    return fail('PROFILE_INVALID', 'The initial profile values are invalid.');
  const defaultProbe: ProfileSettingsSnapshot = {
    schemaVersion: 1,
    revision: '',
    values: { [PROFILE_UI_KEY]: null, [PROFILE_PLUGIN_KEY]: null },
    uiDefault: legacy.uiDefault,
  };
  profileEditorPreferences(defaultProbe);
  return withDatabase(profile, false, (db) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (
        !db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='app_settings'")
          .get()
      )
        return fail('PROFILE_NOT_INITIALIZED', 'Desktop app_settings is unavailable.');
      const insert = db.prepare(
        'INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
      );
      for (const key of PROFILE_STORAGE_KEYS) {
        const row = {
          version: 1,
          nonce: randomUUID(),
          raw: legacy.values[key],
          ...(key === PROFILE_UI_KEY ? { uiDefault: legacy.uiDefault } : {}),
        };
        insert.run(PROFILE_ROW_KEYS[key], JSON.stringify(row), new Date().toISOString());
      }
      const result = readState(db).snapshot;
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  });
}
function requireRevision(snapshot: ProfileSettingsSnapshot, expected: string): void {
  if (!REVISION.test(expected) || snapshot.revision !== expected)
    throw new ProfileSettingsError(
      'PROFILE_STALE_REVISION',
      'The reviewed Desktop profile revision is stale.',
      snapshot.revision,
    );
}
function updateRows(
  db: DatabaseSync,
  before: ReadState,
  values: ProfileSettingsSnapshot['values'],
): ProfileSettingsSnapshot {
  for (const key of PROFILE_STORAGE_KEYS) {
    if (before.snapshot.values[key] === values[key]) continue;
    const old = JSON.parse(before.encoded[key]) as Record<string, unknown>;
    const result = db
      .prepare('UPDATE app_settings SET value = ?, updated_at = ? WHERE key = ? AND value = ?')
      .run(
        JSON.stringify({ ...old, nonce: randomUUID(), raw: values[key] }),
        new Date().toISOString(),
        PROFILE_ROW_KEYS[key],
        before.encoded[key],
      );
    if (Number(result.changes) !== 1)
      throw new ProfileSettingsError(
        'PROFILE_STALE_REVISION',
        'The Desktop profile changed before the commit.',
      );
  }
  return readState(db).snapshot;
}
/** Synchronous storage bridge writes still use the same profile CAS and plugin policy as CLI commits. */
export function writeDesktopProfileSetting(
  profile: string,
  key: ProfileStorageKey,
  value: string | null,
  expectedRevision: string,
): ProfileSettingsSnapshot {
  if (!PROFILE_STORAGE_KEYS.includes(key) || !boundedString(value, true))
    return fail(
      'PROFILE_INVALID',
      'This bridge only accepts the two bounded local profile records.',
    );
  const preflight = readDesktopProfileSettings(profile);
  requireRevision(preflight, expectedRevision);
  const after = { ...preflight, values: { ...preflight.values, [key]: value } };
  // Desktop can still save a healthy record when the other imported blob is
  // malformed. A malformed target remains byte-for-byte preserved. CLI plans
  // deliberately continue validating the complete profile.
  const validate = (before: ProfileSettingsSnapshot, next: ProfileSettingsSnapshot) => {
    if (key === PROFILE_UI_KEY) {
      profileEditorPreferences(before);
      profileEditorPreferences(next);
    } else {
      profilePluginState(before);
      profilePluginState(next);
      validateProfilePluginTransition(before, next);
    }
  };
  validate(preflight, after);
  if (preflight.values[key] === value) return preflight;
  return withDatabase(profile, false, (db) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = readState(db);
      requireRevision(current.snapshot, expectedRevision);
      validate(current.snapshot, after);
      const result = updateRows(db, current, after.values);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  });
}
function planDigest(
  plan: Pick<ProfilePreparedPlan, 'profileIdentity' | 'requestKey' | 'baseRevision' | 'operation'>,
): string {
  return hash(
    stable({
      profileIdentity: plan.profileIdentity,
      requestKey: plan.requestKey,
      baseRevision: plan.baseRevision,
      operation: plan.operation,
    }),
  );
}
export function prepareDesktopProfileOperation(
  profile: string,
  operation: ProfileOperation,
  options: { expectedRevision?: string; requestKey?: string } = {},
): ProfilePreparedPlan {
  const before = readDesktopProfileSettings(profile);
  if (options.expectedRevision !== undefined) requireRevision(before, options.expectedRevision);
  const after = applyProfileOperation(before, operation);
  const requestKey = options.requestKey ?? randomUUID();
  if (!REQUEST.test(requestKey)) return fail('PROFILE_INVALID', 'The idempotency key is invalid.');
  const fields = {
    profileIdentity: identity(profile),
    requestKey,
    baseRevision: before.revision,
    operation,
  };
  return {
    schemaVersion: 1,
    kind: 'joy-media-profile-plan',
    scope: 'desktop-profile',
    ...fields,
    digest: planDigest(fields),
    before: profileSettingsView(before),
    after: profileSettingsView(after),
  };
}
function checkedPlan(profile: string, value: unknown): ProfilePreparedPlan {
  if (
    !profileRecord(value) ||
    value.schemaVersion !== 1 ||
    value.kind !== 'joy-media-profile-plan' ||
    value.scope !== 'desktop-profile' ||
    value.profileIdentity !== identity(profile) ||
    typeof value.requestKey !== 'string' ||
    !REQUEST.test(value.requestKey) ||
    typeof value.baseRevision !== 'string' ||
    !REVISION.test(value.baseRevision) ||
    !profileRecord(value.operation) ||
    typeof value.digest !== 'string'
  )
    return fail(
      'PROFILE_PLAN_INVALID',
      'The reviewed plan does not belong to this Desktop profile.',
    );
  const plan = value as unknown as ProfilePreparedPlan;
  if (plan.digest !== planDigest(plan))
    return fail('PROFILE_PLAN_INVALID', 'The reviewed profile plan digest changed.');
  return plan;
}
function savedReceipt(db: DatabaseSync, requestKey: string): SavedReceipt | undefined {
  if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(TABLE))
    return undefined;
  return db
    .prepare(
      `SELECT digest, receipt_json, before_json, after_json FROM ${TABLE} WHERE request_key=?`,
    )
    .get(requestKey) as SavedReceipt | undefined;
}
function putReceipt(
  db: DatabaseSync,
  requestKey: string,
  digest: string,
  before: ProfileSettingsSnapshot,
  after: ProfileSettingsSnapshot,
  receipt: ProfileSettingsReceipt,
): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
    request_key TEXT PRIMARY KEY, digest TEXT NOT NULL, receipt_json TEXT NOT NULL,
    before_json TEXT NOT NULL, after_json TEXT NOT NULL)`);
  db.prepare(
    `INSERT INTO ${TABLE} (request_key,digest,receipt_json,before_json,after_json) VALUES (?,?,?,?,?)`,
  ).run(requestKey, digest, JSON.stringify(receipt), JSON.stringify(before), JSON.stringify(after));
}
function replay(db: DatabaseSync, plan: ProfilePreparedPlan): ProfileSettingsReceipt | undefined {
  const saved = savedReceipt(db, plan.requestKey);
  if (!saved) return undefined;
  if (saved.digest !== plan.digest)
    return fail(
      'PROFILE_REQUEST_CONFLICT',
      'The idempotency key already belongs to a different reviewed operation.',
    );
  if (savedReceipt(db, plan.requestKey + ':undo'))
    return fail(
      'PROFILE_REQUEST_RETIRED',
      'The reviewed operation was undone; prepare a new request.',
    );
  return JSON.parse(saved.receipt_json) as ProfileSettingsReceipt;
}
export function applyDesktopProfileOperation(
  profile: string,
  value: unknown,
): ProfileSettingsReceipt {
  const plan = checkedPlan(profile, value);
  const preflight = withDatabase(profile, true, (db) => ({
    replay: replay(db, plan),
    current: readState(db).snapshot,
  }));
  if (preflight.replay) return preflight.replay;
  requireRevision(preflight.current, plan.baseRevision);
  // Validation remains read-only. Even a no-op gets an idempotency receipt, without
  // rewriting either preference row or advancing its opaque profile revision.
  applyProfileOperation(preflight.current, plan.operation);
  return withDatabase(profile, false, (db) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const replayed = replay(db, plan);
      if (replayed) {
        db.exec('COMMIT');
        return replayed;
      }
      const current = readState(db);
      requireRevision(current.snapshot, plan.baseRevision);
      const next = applyProfileOperation(current.snapshot, plan.operation);
      const noOp =
        stable(profileSettingsView(next)) === stable(profileSettingsView(current.snapshot));
      const after = noOp ? current.snapshot : updateRows(db, current, next.values);
      const receipt: ProfileSettingsReceipt = {
        schemaVersion: 1,
        scope: 'desktop-profile',
        requestKey: plan.requestKey,
        operation: plan.operation,
        baseRevision: plan.baseRevision,
        resultingRevision: after.revision,
        noOp,
        before: profileSettingsView(current.snapshot),
        after: profileSettingsView(after),
      };
      putReceipt(db, plan.requestKey, plan.digest, current.snapshot, after, receipt);
      db.exec('COMMIT');
      return receipt;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  });
}
export function undoDesktopProfileOperation(
  profile: string,
  requestKey: string,
  expectedRevision: string,
): ProfileSettingsReceipt {
  if (!REQUEST.test(requestKey))
    return fail('PROFILE_INVALID', 'The operation reference is invalid.');
  const undoKey = requestKey + ':undo';
  const preflight = withDatabase(profile, true, (db) => {
    const previous = savedReceipt(db, requestKey);
    const replayed = savedReceipt(db, undoKey);
    if (!previous)
      return fail('PROFILE_RECEIPT_MISSING', 'The applied operation receipt is unavailable.');
    if (replayed) {
      const receipt = JSON.parse(replayed.receipt_json) as ProfileSettingsReceipt;
      if (receipt.baseRevision !== expectedRevision)
        return fail('PROFILE_REQUEST_CONFLICT', 'Undo retry must use the same reviewed revision.');
      return { receipt };
    }
    const current = readState(db).snapshot;
    requireRevision(current, expectedRevision);
    const applied = JSON.parse(previous.receipt_json) as ProfileSettingsReceipt;
    if (applied.resultingRevision !== expectedRevision)
      throw new ProfileSettingsError(
        'PROFILE_STALE_REVISION',
        'The profile changed after the reviewed operation.',
        current.revision,
      );
    const before = JSON.parse(previous.before_json) as ProfileSettingsSnapshot;
    profileEditorPreferences(before);
    profilePluginState(before);
    validateProfilePluginTransition(current, before);
    return { previous, before, current };
  });
  if (preflight.receipt) return preflight.receipt;
  return withDatabase(profile, false, (db) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const replayed = savedReceipt(db, undoKey);
      if (replayed) {
        db.exec('COMMIT');
        return JSON.parse(replayed.receipt_json) as ProfileSettingsReceipt;
      }
      const current = readState(db);
      requireRevision(current.snapshot, expectedRevision);
      validateProfilePluginTransition(current.snapshot, preflight.before!);
      const after = updateRows(db, current, preflight.before!.values);
      const receipt: ProfileSettingsReceipt = {
        schemaVersion: 1,
        scope: 'desktop-profile',
        requestKey: undoKey,
        operation: { kind: 'profile.undo', requestKey },
        baseRevision: expectedRevision,
        resultingRevision: after.revision,
        noOp: after.revision === current.snapshot.revision,
        before: profileSettingsView(current.snapshot),
        after: profileSettingsView(after),
      };
      putReceipt(
        db,
        undoKey,
        hash(stable({ requestKey, expectedRevision })),
        current.snapshot,
        after,
        receipt,
      );
      db.exec('COMMIT');
      return receipt;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  });
}

/** Direct CLI apply is still bound to the exact reviewed intent, profile, revision and request key. */
export function applyDesktopProfileIntent(
  profile: string,
  operation: ProfileOperation,
  baseRevision: string,
  requestKey: string,
): ProfileSettingsReceipt {
  const fields = { profileIdentity: identity(profile), requestKey, baseRevision, operation };
  return applyDesktopProfileOperation(profile, {
    schemaVersion: 1,
    kind: 'joy-media-profile-plan',
    scope: 'desktop-profile',
    ...fields,
    digest: planDigest(fields),
  });
}
