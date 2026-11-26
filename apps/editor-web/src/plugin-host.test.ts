import { describe, expect, it, vi } from 'vitest';
import { DEMO_PANEL_PLUGIN_ID, createEditorPluginHost } from './plugin-host.js';

describe('WP-18 plugin host', () => {
  it('seeds the demo panel disabled under safe mode by default', () => {
    const storage = new Map<string, string>();
    const host = createEditorPluginHost({
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    });
    expect(host.isSafeMode()).toBe(true);
    expect(host.list()).toHaveLength(1);
    expect(host.list()[0]?.state).toBe('disabled');
    expect(host.canMountDemoPanel()).toBe(false);
    expect(host.enable(DEMO_PANEL_PLUGIN_ID)).toEqual({
      ok: false,
      issues: ['plugin/enable-denied:safe-mode'],
    });
  });

  it('enables mount only when safe mode is off, and preserves project data on disable', () => {
    const storage = new Map<string, string>();
    const host = createEditorPluginHost({
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    });
    host.setSafeMode(false);
    expect(host.enable(DEMO_PANEL_PLUGIN_ID)).toEqual({ ok: true });
    expect(host.canMountDemoPanel()).toBe(true);
    host.setProjectData(DEMO_PANEL_PLUGIN_ID, { note: 'keep-me' });
    expect(host.disable(DEMO_PANEL_PLUGIN_ID)).toBe(true);
    expect(host.canMountDemoPanel()).toBe(false);
    expect(host.getProjectData(DEMO_PANEL_PLUGIN_ID)).toEqual({ note: 'keep-me' });

    const reopened = createEditorPluginHost({
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    });
    expect(reopened.isSafeMode()).toBe(false);
    expect(reopened.list()[0]?.state).toBe('disabled');
    expect(reopened.getProjectData(DEMO_PANEL_PLUGIN_ID)).toEqual({ note: 'keep-me' });
  });
  it.each(['disabled', 'safe-mode', 'unknown-plugin', 'permission-revoked'] as const)(
    'refuses a retained data writer when %s and keeps stored data available',
    (reason) => {
      const storage = new Map<string, string>();
      const setItem = vi.fn((key: string, value: string) => {
        storage.set(key, value);
      });
      const adapter = { getItem: (key: string) => storage.get(key) ?? null, setItem };
      const host = createEditorPluginHost(adapter);
      host.setSafeMode(false);
      expect(host.enable(DEMO_PANEL_PLUGIN_ID)).toEqual({ ok: true });
      const retainedWrite = host.setProjectData;

      // Establish that this same captured callback can write before revocation.
      setItem.mockClear();
      retainedWrite(DEMO_PANEL_PLUGIN_ID, { note: 'keep-me' });
      expect(setItem).toHaveBeenCalledTimes(1);
      expect(createEditorPluginHost(adapter).getProjectData(DEMO_PANEL_PLUGIN_ID)).toEqual({
        note: 'keep-me',
      });

      if (reason === 'disabled') expect(host.disable(DEMO_PANEL_PLUGIN_ID)).toBe(true);
      else if (reason === 'safe-mode') host.setSafeMode(true);
      else if (reason === 'permission-revoked') {
        // Installed/enabled is insufficient once its current entrypoint policy changes.
        host.host.setPolicy({ safeMode: false, approvedPermissions: new Set(['ui.panel']) });
        expect(host.list()[0]?.state).toBe('enabled');
      }
      const target = reason === 'unknown-plugin' ? 'joy.synthetic.unknown' : DEMO_PANEL_PLUGIN_ID;
      expect(host.host.canMount(target, 'ui')).toBe(false);
      const beforeStorage = JSON.stringify([...storage]);
      const beforeValue = host.getProjectData(target);
      setItem.mockClear();

      retainedWrite(target, { note: 'stale-write' });

      expect.soft(setItem).not.toHaveBeenCalled();
      expect.soft(JSON.stringify([...storage])).toBe(beforeStorage);
      expect.soft(host.getProjectData(target)).toEqual(beforeValue);
      expect(host.getProjectData(DEMO_PANEL_PLUGIN_ID)).toEqual({ note: 'keep-me' });
      expect(createEditorPluginHost(adapter).getProjectData(DEMO_PANEL_PLUGIN_ID)).toEqual({
        note: 'keep-me',
      });

      // An explicit current grant permits this callback again; revocation does not erase data.
      host.setSafeMode(false);
      expect(host.enable(DEMO_PANEL_PLUGIN_ID)).toEqual({ ok: true });
      setItem.mockClear();
      retainedWrite(DEMO_PANEL_PLUGIN_ID, { note: 'resumed' });
      expect(setItem).toHaveBeenCalledTimes(1);
      expect(host.getProjectData(DEMO_PANEL_PLUGIN_ID)).toEqual({ note: 'resumed' });
      expect(createEditorPluginHost(adapter).getProjectData(DEMO_PANEL_PLUGIN_ID)).toEqual({
        note: 'resumed',
      });
    },
  );
});
