import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PROFILE_EDITOR_PREFERENCES,
  PROFILE_PLUGIN_KEY,
  PROFILE_ROW_KEYS,
  PROFILE_UI_KEY,
  profileSettingsView,
  type ProfileOperation,
  type ProfileSettingsLegacy,
} from './profile-settings-contract.js';
import {
  applyDesktopProfileIntent,
  applyDesktopProfileOperation,
  initializeDesktopProfileSettings,
  prepareDesktopProfileOperation,
  readDesktopProfileSettings,
  undoDesktopProfileOperation,
  writeDesktopProfileSetting,
} from './profile-settings-store.js';

const pluginId = 'joy.first-party.demo-panel';
function fixture(overrides: Partial<ProfileSettingsLegacy['values']> = {}, initialize = true) {
  const profile = mkdtempSync(join(tmpdir(), 'joy-profile-settings-evidence-'));
  const file = join(profile, 'joy-media.sqlite3');
  const db = new DatabaseSync(file);
  db.exec(
    'CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)',
  );
  db.prepare('INSERT INTO app_settings VALUES (?,?,?)').run(
    'unrelated.provider.setting',
    'synthetic-preserve-me',
    'legacy-time',
  );
  db.close();
  const ui = JSON.stringify(
    { ...DEFAULT_PROFILE_EDITOR_PREFERENCES, unknownExtension: { retained: true } },
    null,
    2,
  );
  const plugins = JSON.stringify(
    {
      safeMode: false,
      enabledIds: [pluginId],
      projectData: { [pluginId]: { privateFixtureData: 'preserve-me' } },
      retainedExtension: { keep: 9 },
    },
    null,
    2,
  );
  const legacy = {
    uiDefault: JSON.stringify(DEFAULT_PROFILE_EDITOR_PREFERENCES),
    values: { [PROFILE_UI_KEY]: ui, [PROFILE_PLUGIN_KEY]: plugins, ...overrides },
  };
  if (initialize) initializeDesktopProfileSettings(profile, legacy);
  return {
    profile,
    file,
    legacy,
    hash: () => createHash('sha256').update(readFileSync(file)).digest('hex'),
  };
}
function apply(profile: string, operation: ProfileOperation, key?: string) {
  return applyDesktopProfileOperation(
    profile,
    prepareDesktopProfileOperation(
      profile,
      operation,
      key === undefined ? {} : { requestKey: key },
    ),
  );
}
describe('authoritative Desktop profile settings', () => {
  it('imports both exact legacy strings once, preserves unknown metadata and unrelated app_settings', () => {
    const f = fixture();
    const first = readDesktopProfileSettings(f.profile);
    expect(first.values).toEqual(f.legacy.values);
    const bytes = f.hash();
    const second = initializeDesktopProfileSettings(f.profile, {
      ...f.legacy,
      values: { [PROFILE_UI_KEY]: null, [PROFILE_PLUGIN_KEY]: null },
    });
    expect(second).toEqual(first);
    expect(f.hash()).toBe(bytes);
    const db = new DatabaseSync(f.file, { readOnly: true });
    expect(
      db.prepare('SELECT value FROM app_settings WHERE key=?').get('unrelated.provider.setting'),
    ).toEqual({ value: 'synthetic-preserve-me' });
    db.close();
    const publicView = JSON.stringify(profileSettingsView(first));
    expect(publicView).not.toContain('privateFixtureData');
    expect(publicView).not.toContain('retainedExtension');
    expect(publicView).not.toContain('unknownExtension');
  });
  it('retains a missing-value sentinel and the actual inferred legacy Desktop default', () => {
    const f = fixture({}, false);
    initializeDesktopProfileSettings(f.profile, {
      values: { [PROFILE_UI_KEY]: null, [PROFILE_PLUGIN_KEY]: null },
      uiDefault: JSON.stringify({ ...DEFAULT_PROFILE_EDITOR_PREFERENCES, viewMode: 'vertical' }),
    });
    const saved = readDesktopProfileSettings(f.profile);
    expect(saved.values[PROFILE_UI_KEY]).toBeNull();
    expect(profileSettingsView(saved).workspace.viewMode).toBe('vertical');
  });
  it('refuses an uninitialized Desktop profile without creating authority rows or changing database bytes', () => {
    const f = fixture({}, false);
    const bytes = f.hash();
    expect(() =>
      prepareDesktopProfileOperation(f.profile, {
        kind: 'settings.set',
        key: 'timelineSnapping',
        value: false,
      }),
    ).toThrow('Open the editor');
    expect(f.hash()).toBe(bytes);
  });
  it.each([PROFILE_UI_KEY, PROFILE_PLUGIN_KEY] as const)(
    'preserves malformed legacy %s and refuses edits before writes',
    (key) => {
      const f = fixture({ [key]: '{unreadable original' });
      const bytes = f.hash();
      expect(readDesktopProfileSettings(f.profile).values[key]).toBe('{unreadable original');
      expect(() =>
        prepareDesktopProfileOperation(f.profile, {
          kind: 'settings.set',
          key: 'timelineSnapping',
          value: false,
        }),
      ).toThrow('malformed');
      expect(f.hash()).toBe(bytes);
    },
  );
  it('previews without writes, commits one revision, replays exactly, undoes exactly and retires the original request', () => {
    const f = fixture();
    const before = readDesktopProfileSettings(f.profile);
    const bytes = f.hash();
    const plan = prepareDesktopProfileOperation(
      f.profile,
      { kind: 'settings.set', key: 'timelineSnapping', value: false },
      { requestKey: 'settings-reviewed' },
    );
    expect(plan.before.settings.timelineSnapping).toBe(true);
    expect(plan.after.settings.timelineSnapping).toBe(false);
    expect(f.hash()).toBe(bytes);
    const receipt = applyDesktopProfileOperation(f.profile, plan);
    expect(receipt.resultingRevision).not.toBe(before.revision);
    expect(receipt.after.settings.timelineSnapping).toBe(false);
    const committedBytes = f.hash();
    expect(applyDesktopProfileOperation(f.profile, plan)).toEqual(receipt);
    expect(
      applyDesktopProfileIntent(f.profile, plan.operation, plan.baseRevision, plan.requestKey),
    ).toEqual(receipt);
    expect(f.hash()).toBe(committedBytes);
    const undo = undoDesktopProfileOperation(f.profile, plan.requestKey, receipt.resultingRevision);
    expect(readDesktopProfileSettings(f.profile).values).toEqual(before.values);
    expect(undo.resultingRevision).not.toBe(before.revision);
    const undoneBytes = f.hash();
    expect(
      undoDesktopProfileOperation(f.profile, plan.requestKey, receipt.resultingRevision),
    ).toEqual(undo);
    expect(() => applyDesktopProfileOperation(f.profile, plan)).toThrow('undone');
    expect(f.hash()).toBe(undoneBytes);
  });
  it('retains a no-op receipt without rewriting preference values or advancing their revision', () => {
    const f = fixture({ [PROFILE_UI_KEY]: null });
    const before = readDesktopProfileSettings(f.profile);
    const operation = { kind: 'settings.set' as const, key: 'timelineSnapping', value: true };
    const receipt = apply(f.profile, operation, 'noop-bound-intent');
    expect(receipt.noOp).toBe(true);
    expect(receipt.resultingRevision).toBe(before.revision);
    expect(readDesktopProfileSettings(f.profile)).toEqual(before);
    const bytes = f.hash();
    expect(
      applyDesktopProfileIntent(f.profile, operation, before.revision, 'noop-bound-intent'),
    ).toEqual(receipt);
    expect(() =>
      applyDesktopProfileIntent(
        f.profile,
        { ...operation, value: false },
        before.revision,
        'noop-bound-intent',
      ),
    ).toThrow('different reviewed operation');
    expect(f.hash()).toBe(bytes);
  });
  it('reserves Undo receipt keys so an unrelated apply cannot impersonate an inverse receipt', () => {
    const f = fixture();
    const bytes = f.hash();
    expect(() =>
      prepareDesktopProfileOperation(
        f.profile,
        { kind: 'workspace.restore', preset: 'enhance' },
        { requestKey: 'original:undo' },
      ),
    ).toThrow('idempotency key');
    expect(f.hash()).toBe(bytes);
  });
  it('omits unrecognized guide metadata from output while preserving it in the saved record', () => {
    const ui = {
      ...DEFAULT_PROFILE_EDITOR_PREFERENCES,
      monitorView: {
        ...DEFAULT_PROFILE_EDITOR_PREFERENCES.monitorView,
        guides: [{ axis: 'x', position: 10, privateExtension: { note: 'not-public' } }],
      },
    };
    const f = fixture({ [PROFILE_UI_KEY]: JSON.stringify(ui) });
    const receipt = apply(f.profile, { kind: 'guide.move', index: 0, position: 20, extent: 100 });
    expect(receipt.after.guides.items).toEqual([{ index: 0, axis: 'x', position: 20 }]);
    expect(JSON.stringify(receipt)).not.toContain('not-public');
    expect(
      JSON.parse(readDesktopProfileSettings(f.profile).values[PROFILE_UI_KEY]!).monitorView
        .guides[0].privateExtension,
    ).toEqual({ note: 'not-public' });
  });
  it('refuses legacy editor preferences that the actual Desktop v2 reader would reject', () => {
    const f = fixture({
      [PROFILE_UI_KEY]: JSON.stringify({
        ...DEFAULT_PROFILE_EDITOR_PREFERENCES,
        projectLibrary: { view: 'unsupported', sort: 'name-asc' },
      }),
    });
    const bytes = f.hash();
    expect(() =>
      prepareDesktopProfileOperation(f.profile, {
        kind: 'settings.set',
        key: 'timelineSnapping',
        value: false,
      }),
    ).toThrow('not supported');
    expect(f.hash()).toBe(bytes);
  });
  it('refuses stale prepared writes and stale bridge callbacks without writing receipts or changing bytes', () => {
    const f = fixture();
    const stale = prepareDesktopProfileOperation(f.profile, {
      kind: 'settings.set',
      key: 'timelineSnapping',
      value: false,
    });
    apply(f.profile, { kind: 'workspace.restore', preset: 'enhance' });
    const bytes = f.hash();
    expect(() => applyDesktopProfileOperation(f.profile, stale)).toThrow('stale');
    expect(() =>
      writeDesktopProfileSetting(
        f.profile,
        PROFILE_UI_KEY,
        f.legacy.values[PROFILE_UI_KEY],
        stale.baseRevision,
      ),
    ).toThrow('stale');
    expect(f.hash()).toBe(bytes);
  });
  it('refuses a changed operation under an already-used request key and a plan for another profile', () => {
    const f = fixture(),
      other = fixture();
    const plan = prepareDesktopProfileOperation(
      f.profile,
      { kind: 'workspace.restore', preset: 'enhance' },
      { requestKey: 'single-intent' },
    );
    applyDesktopProfileOperation(f.profile, plan);
    const bytes = f.hash();
    expect(() =>
      applyDesktopProfileIntent(
        f.profile,
        { kind: 'workspace.restore', preset: 'automate' },
        plan.baseRevision,
        plan.requestKey,
      ),
    ).toThrow('different reviewed operation');
    expect(() => applyDesktopProfileOperation(other.profile, plan)).toThrow('does not belong');
    expect(f.hash()).toBe(bytes);
  });
  it('edits real indexed guides, preserves axes, and enforces current revision and frame bounds', () => {
    const f = fixture();
    apply(f.profile, { kind: 'guide.add', axis: 'x', position: 20, extent: 1920 });
    apply(f.profile, { kind: 'guide.add', axis: 'y', position: 30, extent: 1080 });
    const moved = apply(f.profile, { kind: 'guide.move', index: 1, position: 50, extent: 1080 });
    expect(moved.after.guides.items).toEqual([
      { index: 0, axis: 'x', position: 20 },
      { index: 1, axis: 'y', position: 50 },
    ]);
    const staleRemoval = prepareDesktopProfileOperation(f.profile, {
      kind: 'guide.remove',
      index: 1,
    });
    apply(f.profile, { kind: 'guide.remove', index: 0 });
    const bytes = f.hash();
    expect(() => applyDesktopProfileOperation(f.profile, staleRemoval)).toThrow('stale');
    for (const position of [-1, 1081, NaN, Infinity]) {
      expect(() =>
        prepareDesktopProfileOperation(f.profile, {
          kind: 'guide.move',
          index: 0,
          position,
          extent: 1080,
        }),
      ).toThrow();
    }
    expect(f.hash()).toBe(bytes);
    expect(apply(f.profile, { kind: 'guide.clear' }).after.guides.items).toEqual([]);
  });
  it('refuses guide overflow, arbitrary settings and unknown plugins without writes', () => {
    const full = {
      ...DEFAULT_PROFILE_EDITOR_PREFERENCES,
      monitorView: {
        ...DEFAULT_PROFILE_EDITOR_PREFERENCES.monitorView,
        guides: Array.from({ length: 64 }, (_, position) => ({ axis: 'x', position })),
      },
    };
    const f = fixture({ [PROFILE_UI_KEY]: JSON.stringify(full) });
    const bytes = f.hash();
    expect(() =>
      prepareDesktopProfileOperation(f.profile, {
        kind: 'guide.add',
        axis: 'x',
        position: 10,
        extent: 100,
      }),
    ).toThrow();
    expect(() =>
      prepareDesktopProfileOperation(f.profile, {
        kind: 'settings.set',
        key: 'provider.apiKey',
        value: 'synthetic',
      }),
    ).toThrow();
    expect(() =>
      prepareDesktopProfileOperation(f.profile, { kind: 'plugin.enable', pluginId: 'unknown' }),
    ).toThrow();
    expect(f.hash()).toBe(bytes);
  });
  it('uses current plugin policy and preserves opaque plugin data through disable and Undo', () => {
    const f = fixture();
    const original = readDesktopProfileSettings(f.profile);
    const disabled = apply(f.profile, { kind: 'plugin.disable', pluginId });
    expect(disabled.after.plugins[0]?.state).toBe('disabled');
    expect(
      JSON.parse(readDesktopProfileSettings(f.profile).values[PROFILE_PLUGIN_KEY]!).projectData,
    ).toEqual(JSON.parse(original.values[PROFILE_PLUGIN_KEY]!).projectData);
    undoDesktopProfileOperation(f.profile, disabled.requestKey, disabled.resultingRevision);
    apply(f.profile, { kind: 'settings.set', key: 'plugin.safeMode', value: true });
    const bytes = f.hash();
    expect(() =>
      prepareDesktopProfileOperation(f.profile, { kind: 'plugin.enable', pluginId }),
    ).toThrow('policy');
    expect(f.hash()).toBe(bytes);
  });
});

describe('settings review validation and snapshot regressions', () => {
  it.each([
    ['monitorPreview', 'quality', ['half']],
    ['monitorPreview', 'renderer', ['auto']],
    ['monitorView', 'background', ['black']],
    ['monitorView', 'previewAspect', ['1:1']],
    ['projectLibrary', 'view', ['list']],
    ['projectLibrary', 'sort', ['name-asc']],
    ['assetLibrary', 'source', ['user']],
    ['assetLibrary', 'category', ['image']],
    ['assetLibrary', 'view', ['large']],
  ] as const)('preserves and refuses a non-primitive stored enum %s.%s', (section, key, value) => {
    const ui = structuredClone(DEFAULT_PROFILE_EDITOR_PREFERENCES) as Record<string, unknown>;
    ui[section] = { ...(ui[section] as Record<string, unknown>), [key]: value };
    const raw = JSON.stringify(ui);
    const f = fixture({ [PROFILE_UI_KEY]: raw });
    const bytes = f.hash();
    expect(() =>
      prepareDesktopProfileOperation(f.profile, {
        kind: 'settings.set',
        key: 'timelineSnapping',
        value: false,
      }),
    ).toThrow();
    expect(readDesktopProfileSettings(f.profile).values[PROFILE_UI_KEY]).toBe(raw);
    expect(f.hash()).toBe(bytes);
  });

  it('returns two authority rows from one real SQLite snapshot when another connection commits at the read boundary', () => {
    const f = fixture();
    const before = readDesktopProfileSettings(f.profile);
    const writer = new DatabaseSync(f.file);
    writer.exec('PRAGMA journal_mode = WAL');
    const rows = writer
      .prepare('SELECT key, value FROM app_settings WHERE key IN (?, ?)')
      .all(PROFILE_ROW_KEYS[PROFILE_UI_KEY], PROFILE_ROW_KEYS[PROFILE_PLUGIN_KEY]) as {
      key: string;
      value: string;
    }[];
    const replacements = rows.map((record) => {
      const row = JSON.parse(record.value);
      const value = JSON.parse(row.raw);
      if (record.key === PROFILE_ROW_KEYS[PROFILE_UI_KEY]) value.workspacePreset = 'enhance';
      else {
        value.safeMode = true;
        value.enabledIds = [];
      }
      return {
        key: record.key,
        value: JSON.stringify({
          ...row,
          nonce: row.nonce + '-concurrent',
          raw: JSON.stringify(value),
        }),
      };
    });
    let committed = false;
    const originalPrepare = DatabaseSync.prototype.prepare;
    const interception = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      const statement = originalPrepare.call(this, sql);
      if (!/\bFROM\s+app_settings\b/iu.test(sql)) return statement;
      return new Proxy(statement, {
        get(target, property) {
          const member = Reflect.get(target, property);
          if (typeof member !== 'function') return member;
          return (...args: unknown[]) => {
            const result = Reflect.apply(member, target, args);
            if (!committed && (property === 'get' || property === 'all')) {
              committed = true;
              writer.exec('BEGIN IMMEDIATE');
              for (const replacement of replacements)
                writer
                  .prepare('UPDATE app_settings SET value=? WHERE key=?')
                  .run(replacement.value, replacement.key);
              writer.exec('COMMIT');
            }
            return result;
          };
        },
      });
    });
    let observed: ReturnType<typeof readDesktopProfileSettings>;
    try {
      observed = readDesktopProfileSettings(f.profile);
    } finally {
      interception.mockRestore();
      writer.close();
    }
    const after = readDesktopProfileSettings(f.profile);
    expect(committed).toBe(true);
    expect(after.revision).not.toBe(before.revision);
    expect([before, after]).toContainEqual(observed!);
    expect(observed!.values[PROFILE_UI_KEY]).toBe(before.values[PROFILE_UI_KEY]);
    expect(observed!.values[PROFILE_PLUGIN_KEY]).toBe(before.values[PROFILE_PLUGIN_KEY]);
  });
});
