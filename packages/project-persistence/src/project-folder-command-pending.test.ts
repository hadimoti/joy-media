import { qualifiedTestRoot } from '../../../tooling/qa/qualified-test-root.mjs';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { SqliteProjectFolderCatalog } from './project-folder-catalog.js';
import { SqlitePendingFolderCommands } from './project-folder-command-pending.js';

function fixture() {
  const root = mkdtempSync(
    join(qualifiedTestRoot(), 'joy-pending-command-'),
  );
  return join(root, 'catalog.sqlite');
}

function request(projectId = 'synthetic-project') {
  return {
    version: 1,
    requestId: projectId === 'synthetic-project' ? 'transport-original' : `transport-${projectId}`,
    projectId,
    operation: 'command.apply',
    payload: {
      projectId,
      requestId: 'command-original',
      expectedRevision: 'original-revision',
      actor: { type: 'human', id: 'synthetic-editor' },
      bindingFence: 'a'.repeat(64),
      command: {
        type: 'timeline.setTrackMuted',
        payload: { compositionId: 'root', trackId: 'track-0', muted: true },
      },
    },
  };
}

function response() {
  return JSON.stringify({
    version: 1,
    requestId: 'transport-original',
    ok: true,
    value: {
      kind: 'bound',
      value: {
        projectId: 'synthetic-project',
        baseRevision: 'original-revision',
        resultingRevision: 'new-revision',
      },
    },
  });
}

describe('private pending folder commands', () => {
  it('requires explicit first-time initialization and never reinitializes existing state', () => {
    const catalog = new SqliteProjectFolderCatalog(fixture());
    try {
      expect(() => catalog.pendingCommandRequests()).toThrow();
      expect(catalog.initializePendingCommandRequests().list()).toEqual([]);
      expect(() => catalog.initializePendingCommandRequests()).toThrow();
    } finally {
      catalog.close();
    }
  });

  it('preserves the complete request through caller restart and requires a matching response to confirm', () => {
    const path = fixture();
    const serialized = JSON.stringify(request());
    const catalog = new SqliteProjectFolderCatalog(path);
    const pending = catalog.initializePendingCommandRequests();
    const staged = pending.stage(serialized);
    expect(staged.kind).toBe('staged');
    if (staged.kind !== 'staged') throw new Error('fixture staging failed');
    const record = staged.record;
    expect(record).toMatchObject({
      projectId: 'synthetic-project',
      serializedRequest: serialized,
      state: 'staged-unsent',
    });
    catalog.close();

    const restarted = new SqliteProjectFolderCatalog(path);
    try {
      const store = restarted.pendingCommandRequests();
      expect(store.read('synthetic-project')).toEqual(record);
      expect(store.list()).toEqual([record]);
      expect(JSON.parse(store.read('synthetic-project')!.serializedRequest)).toEqual(request());
      expect(store.stage(serialized)).toEqual({ kind: 'existing', record });
      expect(
        store.stage(
          JSON.stringify({ ...request('synthetic-other'), requestId: 'transport-original' }),
        ),
      ).toEqual({ kind: 'conflict' });
      expect(
        store.stage(
          JSON.stringify({
            ...request(),
            payload: { ...request().payload, bindingFence: 'b'.repeat(64) },
          }),
        ),
      ).toEqual({ kind: 'conflict' });
      expect(
        store.stage(
          JSON.stringify({
            ...request(),
            payload: { ...request().payload, expectedRevision: 'new-revision' },
          }),
        ),
      ).toEqual({ kind: 'conflict' });
      expect(
        store.stage(
          JSON.stringify({
            ...request(),
            payload: { ...request().payload, actor: { type: 'agent', id: 'other' } },
          }),
        ),
      ).toEqual({ kind: 'conflict' });
      expect(
        store.stage(
          JSON.stringify({
            ...request(),
            payload: {
              ...request().payload,
              command: {
                ...request().payload.command,
                payload: { ...request().payload.command.payload, muted: false },
              },
            },
          }),
        ),
      ).toEqual({ kind: 'conflict' });
      expect(store.confirm(record.projectId, record.token, serialized, response())).toBe(false);
      expect(store.acknowledge(record.projectId, record.token, serialized)).toBe(false);
      expect(store.beginDispatch(record.projectId, record.token, serialized)).toBe(true);
      expect(store.beginDispatch(record.projectId, record.token, serialized)).toBe(false);
      expect(
        store.confirm(
          record.projectId,
          record.token,
          serialized,
          response().replace('transport-original', 'another-transport'),
        ),
      ).toBe(false);
      expect(
        store.confirm(
          record.projectId,
          record.token,
          serialized,
          response().replace('original-revision', 'different-revision'),
        ),
      ).toBe(false);
      expect(
        store.confirm(
          record.projectId,
          record.token,
          serialized,
          JSON.stringify({
            version: 1,
            requestId: 'transport-original',
            ok: false,
            code: 'changed',
          }),
        ),
      ).toBe(false);
      expect(store.read(record.projectId)?.state).toBe('dispatch-uncertain');
      expect(store.confirm(record.projectId, record.token, serialized, response())).toBe(true);
      expect(store.read(record.projectId)).toMatchObject({
        state: 'confirmed',
        serializedResponse: response(),
      });
    } finally {
      restarted.close();
    }

    const again = new SqliteProjectFolderCatalog(path);
    try {
      const store = again.pendingCommandRequests();
      expect(store.read(record.projectId)).toMatchObject({
        state: 'confirmed',
        serializedRequest: serialized,
      });
      expect(store.acknowledge(record.projectId, 'wrong-token', serialized)).toBe(false);
      expect(store.acknowledge(record.projectId, record.token, serialized)).toBe(true);
      expect(store.read(record.projectId)).toBeUndefined();
      const next = store.stage(serialized);
      expect(next.kind).toBe('staged');
      if (next.kind !== 'staged') throw new Error('second fixture staging failed');
      expect(next.record.token).not.toBe(record.token);
      expect(store.beginDispatch(next.record.projectId, record.token, serialized)).toBe(false);
      expect(store.beginDispatch(next.record.projectId, next.record.token, serialized)).toBe(true);
      expect(store.confirm(next.record.projectId, next.record.token, serialized, response())).toBe(
        true,
      );
      expect(store.acknowledge(record.projectId, record.token, serialized)).toBe(false);
      expect(store.read(record.projectId)).toMatchObject({
        token: next.record.token,
        state: 'confirmed',
      });
    } finally {
      again.close();
    }
  });

  it.each(['command.undo', 'command.redo'] as const)(
    'preserves %s without inventing a command payload',
    (operation) => {
      const path = fixture();
      const original = request();
      const { projectId, requestId, expectedRevision, actor, bindingFence } = original.payload;
      const serialized = JSON.stringify({
        ...original,
        operation,
        payload: { projectId, requestId, expectedRevision, actor, bindingFence },
      });
      const catalog = new SqliteProjectFolderCatalog(path);
      try {
        const store = catalog.initializePendingCommandRequests();
        expect(store.stage(serialized).kind).toBe('staged');
        expect(store.read('synthetic-project')?.serializedRequest).toBe(serialized);
      } finally {
        catalog.close();
      }
    },
  );

  it('refuses oversized, malformed, or lossy requests before staging', () => {
    const path = fixture();
    const catalog = new SqliteProjectFolderCatalog(path);
    try {
      const store = catalog.initializePendingCommandRequests();
      const original = request();
      expect(() =>
        store.stage(
          JSON.stringify({ ...original, payload: { ...original.payload, bindingFence: 'bad' } }),
        ),
      ).toThrow();
      expect(() =>
        store.stage(
          JSON.stringify({ ...original, payload: { ...original.payload, projectId: 'other' } }),
        ),
      ).toThrow();
      expect(() =>
        store.stage(
          JSON.stringify({
            ...original,
            payload: { ...original.payload, actor: { type: 'human', id: 'x', extra: true } },
          }),
        ),
      ).toThrow();
      expect(() =>
        store.stage(
          JSON.stringify({
            ...original,
            payload: { ...original.payload, requestId: 'x'.repeat(300_000) },
          }),
        ),
      ).toThrow();
      expect(() => store.stage(' ' + JSON.stringify(original))).toThrow();
      expect(store.read('synthetic-project')).toBeUndefined();
    } finally {
      catalog.close();
    }
  });

  it('keeps pending requests and refuses corrupted persisted records without replacing them', () => {
    const path = fixture();
    const serialized = JSON.stringify(request());
    const catalog = new SqliteProjectFolderCatalog(path);
    const store = catalog.initializePendingCommandRequests();
    const staged = store.stage(serialized);
    if (staged.kind !== 'staged') throw new Error('fixture staging failed');
    expect(store.acknowledge(staged.record.projectId, staged.record.token, serialized)).toBe(false);
    catalog.close();

    const database = new DatabaseSync(path);
    database
      .prepare('UPDATE project_folder_pending_commands SET request_json = ? WHERE project_id = ?')
      .run(serialized.replace('command-original', 'changed-command'), 'synthetic-project');
    database.close();

    const reopened = new SqliteProjectFolderCatalog(path);
    try {
      const pending = reopened.pendingCommandRequests();
      expect(() => pending.read('synthetic-project')).toThrow();
      expect(() => pending.stage(serialized)).toThrow();
      expect(() =>
        pending.discardUnsent(staged.record.projectId, staged.record.token, serialized),
      ).toThrow();
      expect(() =>
        pending.acknowledge(staged.record.projectId, staged.record.token, serialized),
      ).toThrow();
    } finally {
      reopened.close();
    }
  });

  it('allows only one owned dispatch claim across connections and preserves uncertainty across restart', () => {
    const path = fixture();
    const serialized = JSON.stringify(request());
    const first = new SqliteProjectFolderCatalog(path);
    const second = new SqliteProjectFolderCatalog(path);
    const left = first.initializePendingCommandRequests();
    const right = second.pendingCommandRequests();
    const staged = left.stage(serialized);
    if (staged.kind !== 'staged') throw new Error('fixture staging failed');
    const { projectId, token } = staged.record;
    try {
      expect(right.beginDispatch(projectId, 'wrong-token', serialized)).toBe(false);
      expect(right.beginDispatch('wrong-project', token, serialized)).toBe(false);
      expect(
        right.beginDispatch(
          projectId,
          token,
          JSON.stringify({ ...request(), requestId: 'different' }),
        ),
      ).toBe(false);
      expect(right.confirm(projectId, token, serialized, response())).toBe(false);
      expect(left.read(projectId)?.state).toBe('staged-unsent');
      expect(left.beginDispatch(projectId, token, serialized)).toBe(true);
      expect(right.beginDispatch(projectId, token, serialized)).toBe(false);
      expect(right.acknowledge(projectId, token, serialized)).toBe(false);
    } finally {
      second.close();
      first.close();
    }

    const restarted = new SqliteProjectFolderCatalog(path);
    try {
      const store = restarted.pendingCommandRequests();
      expect(store.read(projectId)).toMatchObject({
        token,
        serializedRequest: serialized,
        state: 'dispatch-uncertain',
      });
      expect(store.stage(serialized)).toMatchObject({
        kind: 'existing',
        record: { state: 'dispatch-uncertain' },
      });
      expect(store.beginDispatch(projectId, token, serialized)).toBe(false);
      expect(store.discardUnsent(projectId, token, serialized)).toBe(false);
      expect(store.confirm(projectId, 'wrong-token', serialized, response())).toBe(false);
      expect(store.confirm(projectId, token, serialized, response())).toBe(true);
      expect(store.confirm(projectId, token, serialized, response())).toBe(true);
      expect(
        store.confirm(
          projectId,
          token,
          serialized,
          response().replace('new-revision', 'other-revision'),
        ),
      ).toBe(false);
      expect(store.beginDispatch(projectId, token, serialized)).toBe(false);
      expect(store.acknowledge(projectId, token, serialized)).toBe(true);
    } finally {
      restarted.close();
    }
  });

  it('discards only the exact unsent request and prevents an old token from claiming its replacement', () => {
    const path = fixture();
    const first = new SqliteProjectFolderCatalog(path);
    const second = new SqliteProjectFolderCatalog(path);
    const serialized = JSON.stringify(request());
    const other = JSON.stringify(request('synthetic-other'));
    let cancelledRecord: { readonly projectId: string; readonly token: string } | undefined;
    try {
      const left = first.initializePendingCommandRequests();
      const right = second.pendingCommandRequests();
      const staged = left.stage(serialized);
      if (staged.kind !== 'staged') throw new Error('fixture staging failed');
      cancelledRecord = staged.record;
      const otherStaged = left.stage(other);
      if (otherStaged.kind !== 'staged') throw new Error('second fixture staging failed');
      const { projectId, token } = staged.record;
      expect(right.discardUnsent(projectId, 'wrong-token', serialized)).toBe(false);
      expect(right.discardUnsent('wrong-project', token, serialized)).toBe(false);
      expect(
        right.discardUnsent(projectId, token, serialized.replace('command-original', 'different')),
      ).toBe(false);
      expect(right.read(projectId)).toEqual(staged.record);
      expect(right.discardUnsent(projectId, token, serialized)).toBe(true);
      expect(left.beginDispatch(projectId, token, serialized)).toBe(false);
      expect(right.discardUnsent(projectId, token, serialized)).toBe(false);
      expect(left.read(otherStaged.record.projectId)).toEqual(otherStaged.record);
    } finally {
      second.close();
      first.close();
    }

    if (cancelledRecord === undefined) throw new Error('fixture staging failed');
    const restarted = new SqliteProjectFolderCatalog(path);
    try {
      const pending = restarted.pendingCommandRequests();
      expect(pending.list()).toHaveLength(1);
      expect(pending.read('synthetic-project')).toBeUndefined();
      expect(pending.read('synthetic-other')?.serializedRequest).toBe(other);
      const replacement = pending.stage(serialized);
      if (replacement.kind !== 'staged') throw new Error('replacement staging failed');
      expect(replacement.record.token).not.toBe(cancelledRecord.token);
      expect(
        pending.discardUnsent(cancelledRecord.projectId, cancelledRecord.token, serialized),
      ).toBe(false);
      expect(
        pending.beginDispatch(cancelledRecord.projectId, cancelledRecord.token, serialized),
      ).toBe(false);
      expect(pending.read(cancelledRecord.projectId)).toEqual(replacement.record);
    } finally {
      restarted.close();
    }
  });

  it('cannot discard an uncertain or confirmed request after another connection claims it', () => {
    const path = fixture();
    const first = new SqliteProjectFolderCatalog(path);
    const second = new SqliteProjectFolderCatalog(path);
    const serialized = JSON.stringify(request());
    try {
      const left = first.initializePendingCommandRequests();
      const right = second.pendingCommandRequests();
      const staged = left.stage(serialized);
      if (staged.kind !== 'staged') throw new Error('fixture staging failed');
      const { projectId, token } = staged.record;
      expect(left.beginDispatch(projectId, token, serialized)).toBe(true);
      expect(right.discardUnsent(projectId, token, serialized)).toBe(false);
      expect(right.read(projectId)).toMatchObject({
        state: 'dispatch-uncertain',
        token,
        serializedRequest: serialized,
      });
      expect(left.confirm(projectId, token, serialized, response())).toBe(true);
      expect(right.discardUnsent(projectId, token, serialized)).toBe(false);
      expect(right.read(projectId)).toMatchObject({
        state: 'confirmed',
        token,
        serializedResponse: response(),
      });
    } finally {
      second.close();
      first.close();
    }
  });

  it('rolls back an unsent cancellation if the manifest cannot be written', () => {
    const path = fixture();
    const catalog = new SqliteProjectFolderCatalog(path);
    catalog.close();
    const database = new DatabaseSync(path);
    try {
      const store = new SqlitePendingFolderCommands(database, true);
      const serialized = JSON.stringify(request());
      const staged = store.stage(serialized);
      if (staged.kind !== 'staged') throw new Error('fixture staging failed');
      const key = 'private_pending_folder_commands_v1';
      const marker = database
        .prepare('SELECT value FROM project_folder_settings WHERE setting_key = ?')
        .get(key)?.['value'];
      database.exec('DROP TABLE project_folder_settings');
      database.exec(`CREATE TABLE project_folder_settings (setting_key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL CHECK (value NOT LIKE '%"count":0%'))`);
      database
        .prepare('INSERT INTO project_folder_settings (setting_key, value) VALUES (?, ?)')
        .run(key, marker as string);
      expect(() =>
        store.discardUnsent(staged.record.projectId, staged.record.token, serialized),
      ).toThrow();
      expect(store.read(staged.record.projectId)).toEqual(staged.record);
      expect(
        database
          .prepare('SELECT value FROM project_folder_settings WHERE setting_key = ?')
          .get(key)?.['value'],
      ).toBe(marker);
    } finally {
      database.close();
    }
  });

  it('leaves the unsent record intact when another connection holds the SQLite writer lock', () => {
    const path = fixture();
    const serialized = JSON.stringify(request());
    const catalog = new SqliteProjectFolderCatalog(path);
    const staged = catalog.initializePendingCommandRequests().stage(serialized);
    if (staged.kind !== 'staged') throw new Error('fixture staging failed');
    const competing = new DatabaseSync(path);
    const locker = new DatabaseSync(path);
    try {
      competing.exec('PRAGMA busy_timeout = 0');
      const store = new SqlitePendingFolderCommands(competing);
      locker.exec('BEGIN IMMEDIATE');
      try {
        expect(() =>
          store.beginDispatch(staged.record.projectId, staged.record.token, serialized),
        ).toThrow();
        expect(() =>
          store.discardUnsent(staged.record.projectId, staged.record.token, serialized),
        ).toThrow();
      } finally {
        locker.exec('ROLLBACK');
      }
      expect(store.read(staged.record.projectId)?.state).toBe('staged-unsent');
      expect(store.beginDispatch(staged.record.projectId, staged.record.token, serialized)).toBe(
        true,
      );
      expect(store.read(staged.record.projectId)?.state).toBe('dispatch-uncertain');
    } finally {
      locker.close();
      competing.close();
      catalog.close();
    }
  });

  it('rolls back the receipt if the manifest cannot be written', () => {
    const path = fixture();
    const catalog = new SqliteProjectFolderCatalog(path);
    catalog.close();
    const database = new DatabaseSync(path);
    try {
      // The constraint injects a failure after the receipt update, in this disposable catalog only.
      database.exec('DROP TABLE project_folder_settings');
      database.exec(`CREATE TABLE project_folder_settings (setting_key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL CHECK (value NOT LIKE '%"confirmed"%'))`);
      const store = new SqlitePendingFolderCommands(database, true);
      const serialized = JSON.stringify(request());
      const staged = store.stage(serialized);
      if (staged.kind !== 'staged') throw new Error('fixture staging failed');
      const { projectId, token } = staged.record;
      expect(store.beginDispatch(projectId, token, serialized)).toBe(true);
      expect(() => store.confirm(projectId, token, serialized, response())).toThrow();
      expect(store.read(projectId)).toMatchObject({
        state: 'dispatch-uncertain',
        token,
        serializedRequest: serialized,
      });
      expect(
        database
          .prepare('SELECT response_json FROM project_folder_pending_commands WHERE project_id = ?')
          .get(projectId)?.['response_json'],
      ).toBeNull();
    } finally {
      database.close();
    }
  });

  it('preserves legacy unknown outcomes as uncertain and upgrades only private metadata on a later write', () => {
    const path = fixture();
    const catalog = new SqliteProjectFolderCatalog(path);
    catalog.initializePendingCommandRequests();
    catalog.close();

    const requestJson = JSON.stringify(request());
    const token = '11111111-1111-4111-8111-111111111111';
    const legacyIdentity = ['synthetic-project', token, requestJson, null];
    const confirmedRequest = JSON.stringify(request('synthetic-confirmed'));
    const confirmedResponse = response()
      .replace('transport-original', 'transport-synthetic-confirmed')
      .replace('synthetic-project', 'synthetic-confirmed');
    const confirmedToken = '22222222-2222-4222-8222-222222222222';
    const confirmedIdentity = [
      'synthetic-confirmed',
      confirmedToken,
      confirmedRequest,
      confirmedResponse,
    ];
    const hash = (value: unknown) =>
      createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const legacyManifest = JSON.stringify({
      version: 1,
      count: 2,
      digest: hash([confirmedIdentity, legacyIdentity]),
    });
    const database = new DatabaseSync(path);
    const schemaBefore = database
      .prepare("SELECT sql FROM sqlite_schema WHERE name = 'project_folder_pending_commands'")
      .get()?.['sql'];
    database
      .prepare('INSERT INTO project_folder_pending_commands VALUES (?, ?, ?, NULL, ?)')
      .run('synthetic-project', token, requestJson, hash(legacyIdentity));
    database
      .prepare('INSERT INTO project_folder_pending_commands VALUES (?, ?, ?, ?, ?)')
      .run(
        'synthetic-confirmed',
        confirmedToken,
        confirmedRequest,
        confirmedResponse,
        hash(confirmedIdentity),
      );
    database
      .prepare('UPDATE project_folder_settings SET value = ? WHERE setting_key = ?')
      .run(legacyManifest, 'private_pending_folder_commands_v1');
    database.close();

    const reader = new SqliteProjectFolderCatalog(path);
    try {
      const store = reader.pendingCommandRequests();
      expect(store.read('synthetic-project')).toMatchObject({
        token,
        serializedRequest: requestJson,
        state: 'dispatch-uncertain',
      });
      expect(store.read('synthetic-confirmed')).toMatchObject({
        token: confirmedToken,
        state: 'confirmed',
        serializedResponse: confirmedResponse,
      });
      expect(store.beginDispatch('synthetic-project', token, requestJson)).toBe(false);
      expect(store.discardUnsent('synthetic-project', token, requestJson)).toBe(false);
    } finally {
      reader.close();
    }
    const unchanged = new DatabaseSync(path, { readOnly: true });
    expect(
      unchanged
        .prepare('SELECT value FROM project_folder_settings WHERE setting_key = ?')
        .get('private_pending_folder_commands_v1')?.['value'],
    ).toBe(legacyManifest);
    unchanged.close();

    const writer = new SqliteProjectFolderCatalog(path);
    try {
      const store = writer.pendingCommandRequests();
      expect(store.stage(JSON.stringify(request('synthetic-other'))).kind).toBe('staged');
      expect(store.read('synthetic-project')?.state).toBe('dispatch-uncertain');
      expect(store.read('synthetic-confirmed')).toMatchObject({
        state: 'confirmed',
        serializedResponse: confirmedResponse,
      });
    } finally {
      writer.close();
    }
    const upgraded = new DatabaseSync(path, { readOnly: true });
    const marker = upgraded
      .prepare('SELECT value FROM project_folder_settings WHERE setting_key = ?')
      .get('private_pending_folder_commands_v1')?.['value'];
    expect(typeof marker).toBe('string');
    expect(JSON.parse(marker as string).version).toBe(2);
    expect(
      upgraded
        .prepare("SELECT sql FROM sqlite_schema WHERE name = 'project_folder_pending_commands'")
        .get()?.['sql'],
    ).toBe(schemaBefore);
    expect(
      upgraded
        .prepare(
          'SELECT project_id, token, request_json, response_json, integrity FROM project_folder_pending_commands WHERE project_id = ?',
        )
        .get('synthetic-project'),
    ).toMatchObject({
      project_id: 'synthetic-project',
      token,
      request_json: requestJson,
      response_json: null,
      integrity: hash(legacyIdentity),
    });
    upgraded.close();

    const restarted = new SqliteProjectFolderCatalog(path);
    try {
      const store = restarted.pendingCommandRequests();
      expect(store.beginDispatch('synthetic-project', token, requestJson)).toBe(false);
      expect(store.confirm('synthetic-project', token, requestJson, response())).toBe(true);
      expect(store.read('synthetic-project')?.state).toBe('confirmed');
      expect(store.acknowledge('synthetic-confirmed', confirmedToken, confirmedRequest)).toBe(true);
    } finally {
      restarted.close();
    }
  });

  it('fails closed if persisted lifecycle metadata is altered', () => {
    const path = fixture();
    const serialized = JSON.stringify(request());
    const catalog = new SqliteProjectFolderCatalog(path);
    const staged = catalog.initializePendingCommandRequests().stage(serialized);
    if (staged.kind !== 'staged') throw new Error('fixture staging failed');
    catalog.close();

    const database = new DatabaseSync(path);
    const row = database
      .prepare('SELECT value FROM project_folder_settings WHERE setting_key = ?')
      .get('private_pending_folder_commands_v1');
    const marker = JSON.parse(row?.['value'] as string) as { states: [string, string][] };
    marker.states[0]![1] = 'dispatch-uncertain';
    database
      .prepare('UPDATE project_folder_settings SET value = ? WHERE setting_key = ?')
      .run(JSON.stringify(marker), 'private_pending_folder_commands_v1');
    database.close();

    const reopened = new SqliteProjectFolderCatalog(path);
    try {
      const store = reopened.pendingCommandRequests();
      expect(() => store.read(staged.record.projectId)).toThrow();
      expect(() =>
        store.beginDispatch(staged.record.projectId, staged.record.token, serialized),
      ).toThrow();
      expect(() => store.stage(serialized)).toThrow();
    } finally {
      reopened.close();
    }
  });

  it('refuses a confirmed state without a receipt even if its manifest digest matches', () => {
    const path = fixture();
    const serialized = JSON.stringify(request());
    const catalog = new SqliteProjectFolderCatalog(path);
    const staged = catalog.initializePendingCommandRequests().stage(serialized);
    if (staged.kind !== 'staged') throw new Error('fixture staging failed');
    catalog.close();

    const { projectId, token } = staged.record;
    const database = new DatabaseSync(path);
    const row = database
      .prepare('SELECT value FROM project_folder_settings WHERE setting_key = ?')
      .get('private_pending_folder_commands_v1');
    const marker = JSON.parse(row?.['value'] as string) as {
      states: [string, string][];
      digest: string;
    };
    marker.states[0]![1] = 'confirmed';
    marker.digest = createHash('sha256')
      .update(JSON.stringify([[projectId, token, serialized, null, 'confirmed']]))
      .digest('hex');
    database
      .prepare('UPDATE project_folder_settings SET value = ? WHERE setting_key = ?')
      .run(JSON.stringify(marker), 'private_pending_folder_commands_v1');
    database.close();

    const reopened = new SqliteProjectFolderCatalog(path);
    try {
      const store = reopened.pendingCommandRequests();
      expect(() => store.read(projectId)).toThrow();
      expect(() => store.acknowledge(projectId, token, serialized)).toThrow();
    } finally {
      reopened.close();
    }
  });

  it.each(['missing-row', 'missing-table', 'missing-both'] as const)(
    'fails closed when persisted state has a %s',
    (damage) => {
      const path = fixture();
      const catalog = new SqliteProjectFolderCatalog(path);
      const staged = catalog.initializePendingCommandRequests().stage(JSON.stringify(request()));
      expect(staged.kind).toBe('staged');
      catalog.close();

      const database = new DatabaseSync(path);
      if (damage === 'missing-row') database.exec('DELETE FROM project_folder_pending_commands');
      else {
        database.exec('DROP TABLE project_folder_pending_commands');
        if (damage === 'missing-both')
          database
            .prepare('DELETE FROM project_folder_settings WHERE setting_key = ?')
            .run('private_pending_folder_commands_v1');
      }
      database.close();

      const reopened = new SqliteProjectFolderCatalog(path);
      try {
        if (damage !== 'missing-row') {
          expect(() => reopened.pendingCommandRequests()).toThrow();
        } else {
          const store = reopened.pendingCommandRequests();
          expect(() => store.list()).toThrow();
          expect(() => store.stage(JSON.stringify(request()))).toThrow();
        }
      } finally {
        reopened.close();
      }
    },
  );

  it('refuses an in-memory catalog because it cannot survive caller restart', () => {
    const catalog = new SqliteProjectFolderCatalog(':memory:');
    try {
      expect(() => catalog.initializePendingCommandRequests()).toThrow('durable');
    } finally {
      catalog.close();
    }
  });

  it('refuses a catalog connection configured without synchronous durability', () => {
    const path = fixture();
    const catalog = new SqliteProjectFolderCatalog(path);
    catalog.close();
    const database = new DatabaseSync(path);
    try {
      database.exec('PRAGMA synchronous = OFF');
      expect(() => new SqlitePendingFolderCommands(database)).toThrow('durable');
    } finally {
      database.close();
    }
  });

  it('makes competing catalog connections preserve the first pending request', () => {
    const path = fixture();
    const first = new SqliteProjectFolderCatalog(path);
    const second = new SqliteProjectFolderCatalog(path);
    try {
      const left = first.initializePendingCommandRequests();
      const right = second.pendingCommandRequests();
      const original = JSON.stringify(request());
      const staged = left.stage(original);
      expect(staged.kind).toBe('staged');
      expect(
        right.stage(JSON.stringify({ ...request(), requestId: 'different-transport' })),
      ).toEqual({ kind: 'conflict' });
      expect(right.read('synthetic-project')?.serializedRequest).toBe(original);
    } finally {
      second.close();
      first.close();
    }
  });

  it('bounds the catalog and refuses rather than evicting pending records', () => {
    const path = fixture();
    const catalog = new SqliteProjectFolderCatalog(path);
    try {
      const store = catalog.initializePendingCommandRequests();
      for (let index = 0; index < 64; index++) {
        expect(store.stage(JSON.stringify(request(`synthetic-${index}`))).kind).toBe('staged');
      }
      expect(store.stage(JSON.stringify(request('synthetic-overflow')))).toEqual({ kind: 'full' });
      expect(store.read('synthetic-0')?.state).toBe('staged-unsent');
    } finally {
      catalog.close();
    }
  });
});
