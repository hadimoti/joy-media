import { describe, expect, it, vi } from 'vitest';
import { exportPersonalLibraryPackData } from '@joy-media/plugin-sdk/browser';
import {
  DEMO_PANEL_PLUGIN_ID,
  EXT_PLUGINS_STORAGE_KEY,
  createEditorPluginHost,
} from './plugin-host.js';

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
        // Revoke one required grant after enablement; the host must block mount
        // and the panel-facing list must persist it as disabled.
        host.host.setPolicy({ safeMode: false, approvedPermissions: new Set(['ui.panel']) });
        expect(host.list()[0]?.state).toBe('disabled');
        expect(host.host.get(DEMO_PANEL_PLUGIN_ID)?.state).toBe('disabled');
        expect(createEditorPluginHost(adapter).list()[0]?.state).toBe('disabled');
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

describe('EXT-01 editor plugin host & offline personal library', () => {
  function memoryStorage() {
    const map = new Map<string, string>();
    return {
      map,
      adapter: {
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, value: string) => {
          map.set(key, value);
        },
        removeItem: (key: string) => {
          map.delete(key);
        },
      },
    };
  }

  it('rejects incompatible engine/dependencies with safe-disable explanation and isolates crashing plugins (OF-113, OF-114)', async () => {
    const { adapter } = memoryStorage();
    const host = createEditorPluginHost(adapter);
    host.setSafeMode(false);

    // Incompatible engine range rejected cleanly.
    const badEngine = host.installLocalPlugin({
      manifestVersion: 1,
      id: 'example.future-wb',
      name: 'Future Workbench',
      version: '1.0.0',
      publisher: 'Example',
      joyApi: '>=1.0.0 <2.0.0',
      joyEngineRange: '>=9.0.0',
      entrypoints: { ui: 'ui/wb.js' },
      contributes: { workbenches: ['future.wb'] },
      permissions: ['ui.workbench'],
    });
    expect(badEngine.ok).toBe(false);
    expect(badEngine.issues?.some((i) => i.includes('engine-incompatible'))).toBe(true);

    // Missing dependency rejected with safe-disable explanation.
    const wbManifest = {
      manifestVersion: 1,
      id: 'example.wb-addon',
      name: 'Workbench Addon',
      version: '1.0.0',
      publisher: 'Example',
      joyApi: '>=1.0.0 <2.0.0',
      joyEngineRange: '>=1.1.4 <2.0.0',
      dependencies: [{ id: 'example.base-lib', versionRange: '>=1.0.0 <2.0.0' }],
      entrypoints: { ui: 'ui/addon.js' },
      contributes: {
        workbenches: ['addon.wb'],
        customElements: ['joy-addon-chip'],
        commands: ['addon.run'],
      },
      permissions: ['ui.workbench', 'ui.element', 'cli.command'],
    };
    const missing = host.installLocalPlugin(wbManifest);
    expect(missing.ok).toBe(false);
    expect(missing.safeDisableReason).toContain('safely disabled');

    // Install dependency first, then dependent workbench, enable both, and verify discovery.
    expect(
      host.installLocalPlugin({
        manifestVersion: 1,
        id: 'example.base-lib',
        name: 'Base Lib',
        version: '1.2.0',
        publisher: 'Example',
        joyApi: '>=1.0.0 <2.0.0',
        contributes: { commands: ['base.ping'] },
        permissions: ['cli.command'],
      }).ok,
    ).toBe(true);
    expect(host.installLocalPlugin(wbManifest).ok).toBe(true);
    expect(host.enable('example.base-lib').ok).toBe(true);
    expect(host.enable('example.wb-addon').ok).toBe(true);
    expect(host.discoverContributions().workbenches.map((w) => w.id)).toContain('addon.wb');
    expect(host.mountWorkbench('addon.wb')).toMatchObject({
      ok: true,
      pluginId: 'example.wb-addon',
    });

    // Revoking ui.workbench blocks mount immediately with accessible fallback; re-granting restores it.
    expect(host.revokeCapability('example.wb-addon', 'ui.workbench')).toBe(true);
    expect(host.mountWorkbench('addon.wb')).toMatchObject({
      ok: false,
      fallback: true,
      reasonCode: 'plugin/capability-revoked',
      accessibleRole: 'status',
    });
    expect(host.grantCapability('example.wb-addon', 'ui.workbench').ok).toBe(true);
    expect(host.mountWorkbench('addon.wb').ok).toBe(true);

    // Crashing command isolates plugin into safe-disabled with alert diagnostic and recovers cleanly.
    host.registerCommandHandler('example.wb-addon', 'addon.boom', () => {
      throw new Error('simulated crash');
    });
    await expect(host.invokeCommand('addon.boom')).rejects.toThrow(/simulated crash/);
    expect(host.inspectPlugin('example.wb-addon')).toMatchObject({
      state: 'safe-disabled',
      lastFault: expect.objectContaining({ code: 'plugin/execution-fault' }),
    });
    expect(host.renderCustomElement('joy-addon-chip')).toMatchObject({
      ok: false,
      fallback: true,
      accessibleRole: 'alert',
      reasonCode: 'plugin/safe-disabled',
    });
    expect(host.recoverPlugin('example.wb-addon').ok).toBe(true);
    expect(host.enable('example.wb-addon').ok).toBe(true);
  });

  it('persists personal library installs/attribution, rejects tampered packs, and keeps remixes isolated (OF-117, OF-118)', () => {
    const { adapter } = memoryStorage();
    const host = createEditorPluginHost(adapter);

    const persianMatches = host.listLibraryItems({ query: 'جدول\u200Cرنگ' });
    expect(persianMatches.map((i) => i.id)).toContain('local.lut.tehran-night');

    const installed = host.installLibraryItem('local.lut.tehran-night');
    expect(installed.installed).toBe(true);
    expect(installed.attribution).toMatchObject({ author: 'Kianoush Rad', license: 'MIT' });

    // Reopen host from same storage and verify persistence + uninstall preserving attribution.
    const reopened = createEditorPluginHost(adapter);
    expect(reopened.listLibraryItems({ installedOnly: true }).map((i) => i.id)).toEqual([
      'local.lut.tehran-night',
    ]);
    expect(reopened.uninstallLibraryItem('local.lut.tehran-night')).toBe(true);
    expect(reopened.previewLibraryItem('local.lut.tehran-night')?.attribution.author).toBe(
      'Kianoush Rad',
    );

    // Import verified offline pack & refuse tampered pack.
    const validPack = exportPersonalLibraryPackData([
      {
        path: 'effects/offline/custom-vignette.json',
        bytes: new TextEncoder().encode('{"vignette":0.35}'),
        metadata: {
          title: 'Custom Vignette',
          titleFa: 'وینیت\u200Cاختصاصی',
          attribution: { author: 'Local Author', license: 'CC0-1.0' },
        },
      },
    ]);
    const imported = reopened.importLibraryPackJson(validPack);
    expect(imported.imported).toHaveLength(1);
    expect(reopened.listLibraryItems({ query: 'وینیت اختصاصی' })).toHaveLength(1);

    const parsedTamper = JSON.parse(validPack) as { entries: { sha256: string }[] };
    parsedTamper.entries[0]!.sha256 = 'f'.repeat(64);
    expect(() => reopened.importLibraryPackJson(JSON.stringify(parsedTamper))).toThrow();

    // Curated example remix x2 generates distinct IDs, preserves credits, and leaves original intact.
    const exampleId = 'curated.example.bilingual-reel';
    const remixA = reopened.remixCuratedExample(exampleId, { newTitle: 'رمیکس\u200Cاول' });
    const remixB = reopened.remixCuratedExample(exampleId, { newTitle: 'Remix Two' });
    expect(remixA.projectId).not.toBe(remixB.projectId);
    expect(remixA.credits.author).toBe('JOY Creative Guild');
    expect(reopened.verifyCuratedExampleSha256(exampleId)).toBe(true);

    reopened.updateRemixedProject(remixA.projectId, {
      title: 'Edited Remix A',
      note: 'custom-note',
    });
    const list = reopened.listRemixedProjects();
    expect(list.find((r) => r.projectId === remixA.projectId)?.title).toBe('Edited Remix A');
    expect(list.find((r) => r.projectId === remixB.projectId)?.title).toBe('Remix Two');
    expect(reopened.verifyCuratedExampleSha256(exampleId)).toBe(true);
  });

  it('validates persisted plugin entries, strips undeclared grants, quarantines corrupt manifests, and reconciles dependencies at startup', () => {
    const { map, adapter } = memoryStorage();
    map.set(
      'joy-media.plugin-host.v1',
      JSON.stringify({ safeMode: false, enabledIds: [], projectData: {} }),
    );
    map.set(
      EXT_PLUGINS_STORAGE_KEY,
      JSON.stringify({
        plugins: [
          // 1. Structurally corrupt entry -> quarantined safely without crashing boot.
          {
            manifest: { id: 'broken.entry' },
            enabled: true,
            activeGrants: ['developer.full-access'],
          },
          // 2. Incompatible engine range -> loaded safe-disabled, cannot run.
          {
            manifest: {
              manifestVersion: 1,
              id: 'example.persisted-old-engine',
              name: 'Old Engine WB',
              version: '1.0.0',
              publisher: 'Local',
              joyApi: '>=1.0.0 <2.0.0',
              joyEngineRange: '>=9.0.0',
              entrypoints: { ui: 'ui/old.js' },
              contributes: { workbenches: ['old.wb'] },
              permissions: ['ui.workbench'],
            },
            enabled: true,
            activeGrants: ['ui.workbench'],
            revokedGrants: [],
          },
          // 3. Enabled plugin with missing dependency + forged undeclared activeGrant -> grants sanitized & disabled on startup.
          {
            manifest: {
              manifestVersion: 1,
              id: 'example.persisted-unmet-dep',
              name: 'Unmet Dep WB',
              version: '1.0.0',
              publisher: 'Local',
              joyApi: '>=1.0.0 <2.0.0',
              joyEngineRange: '>=1.1.4 <2.0.0',
              dependencies: [{ id: 'example.absent-core', versionRange: '>=1.0.0' }],
              entrypoints: { ui: 'ui/unmet.js' },
              contributes: { workbenches: ['unmet.wb'] },
              permissions: ['ui.workbench'],
            },
            enabled: true,
            activeGrants: ['ui.workbench', 'developer.full-access', 'cli.command'],
            revokedGrants: [],
          },
        ],
      }),
    );

    const host = createEditorPluginHost(adapter);
    const inspections = host.inspectPlugins();
    expect(inspections.find((i) => i.manifest.id === 'broken.entry')).toBeUndefined();

    const oldEngine = inspections.find((i) => i.manifest.id === 'example.persisted-old-engine');
    expect(oldEngine).toMatchObject({
      state: 'safe-disabled',
      compatibility: { engineCompatible: false },
    });

    const unmet = inspections.find((i) => i.manifest.id === 'example.persisted-unmet-dep');
    expect(unmet).toMatchObject({
      state: 'safe-disabled',
      activeGrants: ['ui.workbench'], // forged developer.full-access & cli.command stripped!
    });
    expect(host.mountWorkbench('unmet.wb')).toMatchObject({ ok: false, fallback: true });

    const diagCodes = host.getDiagnostics().map((d) => d.code);
    expect(diagCodes).toEqual(
      expect.arrayContaining([
        'plugin/persisted-entry-quarantined',
        'plugin/startup-incompatible',
        'plugin/persisted-grants-sanitized',
        'plugin/dependency-safe-disable',
      ]),
    );
  });
});
