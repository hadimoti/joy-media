// First-party + local sandboxed plugin host, dependency graph, and offline Personal Library.
import {
  DEMO_PANEL_MANIFEST,
  DEMO_PANEL_PLUGIN_ID,
  DEFAULT_CURATED_PROJECT_EXAMPLES,
  FirstPartyPluginHost,
  JOY_ENGINE_VERSION,
  PLUGIN_API_VERSION,
  PersonalLibraryCatalog,
  PluginCapabilityDeniedError,
  PluginPrincipalSandboxHost,
  REVIEWED_SKILL_PLUGIN_CATALOG,
  buildEnabledPluginSkillCatalogue,
  createPluginSdkHost,
  editorPluginPolicy,
  hashCuratedExampleBundle,
  principalIdForPlugin,
  remixCuratedProjectExample,
  resolvePluginDependencyGraph,
  validatePluginManifest,
  type AssetAttribution,
  type ContributionMountResult,
  type CuratedProjectExampleV1,
  type EnabledPluginSkillCatalogue,
  type FirstPartyInstalledPlugin,
  type PersonalLibraryCatalogItem,
  type PersonalLibraryCatalogSnapshot,
  type PersonalLibraryCategory,
  type PersonalLibraryPreviewResult,
  type PersonalLibrarySearchFilter,
  type PluginDependencyHealth,
  type PluginFaultRecord,
  type PluginManifestV1,
  type PluginPermission,
  type RemixedProjectResult,
} from '@joy-media/plugin-sdk/browser';
import {
  DEFAULT_PROFILE_EDITOR_PREFERENCES,
  DEFAULT_PROFILE_PLUGINS,
  PROFILE_PLUGIN_KEY,
  PROFILE_UI_KEY,
  profilePluginState,
  ProfileSettingsError,
  type BrowserKeyValueStore,
} from '@joy-media/project-persistence';
export { DEMO_PANEL_MANIFEST, DEMO_PANEL_PLUGIN_ID } from '@joy-media/plugin-sdk/browser';

export const EXT_PLUGINS_STORAGE_KEY = 'joy-media.ext-plugins.v1';
export const PERSONAL_LIBRARY_STORAGE_KEY = 'joy-media.personal-library.v1';
export const CURATED_REMIXES_STORAGE_KEY = 'joy-media.curated-remixes.v1';

export interface PluginDiagnosticNotice {
  readonly id: string;
  readonly severity: 'alert' | 'status';
  readonly code: string;
  readonly message: string;
  readonly pluginId?: string;
}

export interface EditorPluginInspection {
  readonly manifest: PluginManifestV1;
  readonly principalId: string;
  readonly firstParty: boolean;
  readonly state: 'enabled' | 'disabled' | 'safe-disabled';
  readonly compatibility: {
    readonly compatible: boolean;
    readonly apiCompatible: boolean;
    readonly engineCompatible: boolean;
    readonly reason?: string;
  };
  readonly dependencyHealth?: PluginDependencyHealth;
  readonly declaredCapabilities: readonly PluginPermission[];
  readonly activeGrants: readonly PluginPermission[];
  readonly revokedGrants: readonly PluginPermission[];
  readonly workbenches: readonly string[];
  readonly customElements: readonly string[];
  readonly commands: readonly string[];
  readonly scripts: readonly string[];
  readonly lastFault?: PluginFaultRecord;
}

export interface PluginMutationResult {
  readonly ok: boolean;
  readonly issues?: readonly string[];
  readonly safeDisableReason?: string;
}

export interface EditorPluginHostOptions {
  readonly hostApiVersion?: string;
  readonly hostEngineVersion?: string;
}

interface PersistedExtPluginEntry {
  readonly manifest: PluginManifestV1;
  readonly enabled: boolean;
  readonly activeGrants: readonly PluginPermission[];
  readonly revokedGrants: readonly PluginPermission[];
  readonly lastFault?: PluginFaultRecord;
}

interface PersistedExtPluginsState {
  readonly plugins: readonly PersistedExtPluginEntry[];
}

export interface EditorPluginHost {
  readonly sdk: ReturnType<typeof createPluginSdkHost>;
  readonly host: FirstPartyPluginHost;
  readonly sandbox: PluginPrincipalSandboxHost;
  list(): readonly FirstPartyInstalledPlugin[];
  inspectPlugins(): readonly EditorPluginInspection[];
  inspectPlugin(pluginId: string): EditorPluginInspection | undefined;
  isSafeMode(): boolean;
  setSafeMode(safeMode: boolean): void;
  installLocalPlugin(
    rawManifest: unknown,
    options?: {
      readonly grants?: readonly PluginPermission[];
      readonly allowInstallDisabled?: boolean;
    },
  ): PluginMutationResult;
  uninstallLocalPlugin(pluginId: string): boolean;
  enable(pluginId: string): PluginMutationResult;
  disable(pluginId: string): boolean;
  recoverPlugin(pluginId: string): PluginMutationResult;
  grantCapability(pluginId: string, capability: PluginPermission): PluginMutationResult;
  revokeCapability(pluginId: string, capability: PluginPermission): boolean;
  revokeAllCapabilities(pluginId: string): boolean;
  registerWorkbenchHandler(pluginId: string, workbenchId: string, handler: () => unknown): void;
  registerCustomElementHandler(
    pluginId: string,
    tagName: string,
    handler: (props?: unknown) => unknown,
  ): void;
  registerCommandHandler(
    pluginId: string,
    commandId: string,
    handler: (payload?: unknown) => unknown | Promise<unknown>,
  ): void;
  discoverContributions(): ReturnType<PluginPrincipalSandboxHost['discoverActiveContributions']>;
  getEnabledSkillCatalogue(): EnabledPluginSkillCatalogue;
  mountWorkbench<T = unknown>(workbenchId: string): ContributionMountResult<T>;
  renderCustomElement<T = unknown>(tagName: string, props?: unknown): ContributionMountResult<T>;
  invokeCommand(
    commandId: string,
    payload?: unknown,
    options?: { readonly callerPrincipalId?: string; readonly timeoutMs?: number },
  ): Promise<unknown>;
  canMountDemoPanel(): boolean;
  getProjectData(pluginId: string): unknown;
  setProjectData(pluginId: string, value: unknown): void;
  getDiagnostics(): readonly PluginDiagnosticNotice[];
  dismissDiagnostic(id: string): void;
  clearDiagnostics(): void;
  listLibraryItems(filter?: PersonalLibrarySearchFilter): readonly PersonalLibraryCatalogItem[];
  previewLibraryItem(id: string): PersonalLibraryPreviewResult | undefined;
  installLibraryItem(id: string): PersonalLibraryCatalogItem;
  uninstallLibraryItem(id: string): boolean;
  importLibraryPackJson(serialized: string): {
    readonly provenanceSha256: string;
    readonly imported: readonly PersonalLibraryCatalogItem[];
  };
  exportLibraryPackJson(ids?: readonly string[]): string;
  listCuratedExamples(): readonly CuratedProjectExampleV1[];
  verifyCuratedExampleSha256(exampleId: string): boolean;
  remixCuratedExample(
    exampleId: string,
    options?: {
      readonly newProjectId?: string;
      readonly newTitle?: string;
      readonly timestamp?: string;
    },
  ): RemixedProjectResult;
  listRemixedProjects(): readonly RemixedProjectResult[];
  updateRemixedProject(
    projectId: string,
    patch: { readonly title?: string; readonly note?: string },
  ): RemixedProjectResult | undefined;
}

export function createEditorPluginHost(
  storage: BrowserKeyValueStore,
  options: EditorPluginHostOptions = {},
): EditorPluginHost {
  const hostApiVersion = options.hostApiVersion ?? PLUGIN_API_VERSION;
  const hostEngineVersion = options.hostEngineVersion ?? JOY_ENGINE_VERSION;

  const load = () =>
    profilePluginState({
      schemaVersion: 1,
      revision: '',
      uiDefault: JSON.stringify(DEFAULT_PROFILE_EDITOR_PREFERENCES),
      values: { [PROFILE_UI_KEY]: null, [PROFILE_PLUGIN_KEY]: storage.getItem(PROFILE_PLUGIN_KEY) },
    });

  let persisted: ReturnType<typeof load>;
  try {
    persisted = load();
  } catch {
    persisted = structuredClone(DEFAULT_PROFILE_PLUGINS);
  }

  const host = new FirstPartyPluginHost(editorPluginPolicy(persisted.safeMode));
  host.register(DEMO_PANEL_MANIFEST);
  const sdk = createPluginSdkHost(['ui.panel']);
  const sandbox = new PluginPrincipalSandboxHost({ safeMode: persisted.safeMode });
  const localPlugins = new Map<string, PersistedExtPluginEntry>();
  const diagnostics: PluginDiagnosticNotice[] = [];
  let diagnosticSeq = 0;

  const pushDiagnostic = (
    severity: 'alert' | 'status',
    code: string,
    message: string,
    pluginId?: string,
  ): void => {
    diagnosticSeq += 1;
    diagnostics.unshift({
      id: `diag-${diagnosticSeq}`,
      severity,
      code,
      message,
      ...(pluginId === undefined ? {} : { pluginId }),
    });
    if (diagnostics.length > 25) diagnostics.length = 25;
  };

  const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

  const isValidLastFault = (value: unknown): value is PluginFaultRecord =>
    isPlainObject(value) &&
    (value['code'] === 'plugin/execution-fault' ||
      value['code'] === 'plugin/execution-timeout' ||
      value['code'] === 'plugin/dependency-failure') &&
    typeof value['stage'] === 'string' &&
    typeof value['message'] === 'string' &&
    typeof value['timestamp'] === 'string';

  // Load persisted external local plugins lazily (never writing to storage during init).
  const loadExtPlugins = (): void => {
    localPlugins.clear();
    const raw = storage.getItem(EXT_PLUGINS_STORAGE_KEY);
    if (raw === null) return;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isPlainObject(parsed) || !Array.isArray(parsed['plugins'])) {
        pushDiagnostic(
          'alert',
          'plugin/ext-state-unreadable',
          'Saved local plugin list has invalid structure; keeping safe defaults.',
        );
        return;
      }
      for (const rawEntry of parsed['plugins']) {
        if (!isPlainObject(rawEntry) || !isPlainObject(rawEntry['manifest'])) {
          pushDiagnostic(
            'alert',
            'plugin/persisted-entry-quarantined',
            'Quarantined malformed persisted plugin record.',
          );
          continue;
        }
        const rawManifest = rawEntry['manifest'];
        if (rawManifest['id'] === DEMO_PANEL_PLUGIN_ID) continue;

        const validated = validatePluginManifest(rawManifest, {
          hostApiVersion,
          hostEngineVersion,
        });
        let manifest: PluginManifestV1 | undefined = validated.manifest;
        let startupFault: PluginFaultRecord | undefined = isValidLastFault(rawEntry['lastFault'])
          ? rawEntry['lastFault']
          : undefined;

        if (manifest === undefined) {
          const onlyCompatIssues =
            validated.issues.length > 0 &&
            validated.issues.every(
              (issue) =>
                issue.code === 'plugin/api-incompatible' ||
                issue.code === 'plugin/engine-incompatible',
            );
          if (onlyCompatIssues) {
            const structuralCheck = validatePluginManifest(
              {
                ...rawManifest,
                joyApi: hostApiVersion,
                ...(rawManifest['joyEngineRange'] === undefined
                  ? {}
                  : { joyEngineRange: hostEngineVersion }),
              },
              { hostApiVersion, hostEngineVersion },
            );
            if (structuralCheck.manifest !== undefined) {
              manifest = rawManifest as unknown as PluginManifestV1;
              const compatMessage = validated.issues.map((i) => i.message).join(' ');
              startupFault = {
                code: 'plugin/dependency-failure',
                stage: 'startup-compatibility',
                message: `Plugin "${manifest.name}" (${manifest.id}@${manifest.version}) safely disabled: ${compatMessage}`,
                timestamp: new Date().toISOString(),
              };
              pushDiagnostic(
                'alert',
                'plugin/startup-incompatible',
                startupFault.message,
                manifest.id,
              );
            }
          }
        }

        if (manifest === undefined) {
          const badId = typeof rawManifest['id'] === 'string' ? rawManifest['id'] : 'unknown';
          pushDiagnostic(
            'alert',
            'plugin/persisted-entry-quarantined',
            `Quarantined invalid persisted plugin "${badId}": ${validated.issues.map((i) => i.code).join(', ')}`,
          );
          continue;
        }

        if (localPlugins.has(manifest.id)) continue;

        const declared = new Set<PluginPermission>(manifest.permissions);
        const rawActive = Array.isArray(rawEntry['activeGrants']) ? rawEntry['activeGrants'] : [];
        const rawRevoked = Array.isArray(rawEntry['revokedGrants'])
          ? rawEntry['revokedGrants']
          : [];
        const activeGrants: PluginPermission[] = [];
        const seenActive = new Set<PluginPermission>();
        let droppedUndeclared = false;
        for (const perm of rawActive) {
          if (typeof perm === 'string' && declared.has(perm as PluginPermission)) {
            const typed = perm as PluginPermission;
            if (!seenActive.has(typed)) {
              seenActive.add(typed);
              activeGrants.push(typed);
            }
          } else {
            droppedUndeclared = true;
          }
        }
        if (droppedUndeclared) {
          pushDiagnostic(
            'alert',
            'plugin/persisted-grants-sanitized',
            `Stripped undeclared persisted capability grant(s) from "${manifest.name}".`,
            manifest.id,
          );
        }
        const revokedGrants: PluginPermission[] = [];
        const seenRevoked = new Set<PluginPermission>();
        for (const perm of rawRevoked) {
          if (
            typeof perm === 'string' &&
            declared.has(perm as PluginPermission) &&
            !seenActive.has(perm as PluginPermission) &&
            !seenRevoked.has(perm as PluginPermission)
          ) {
            seenRevoked.add(perm as PluginPermission);
            revokedGrants.push(perm as PluginPermission);
          }
        }

        const enabled = startupFault === undefined && rawEntry['enabled'] === true;
        localPlugins.set(manifest.id, {
          manifest,
          enabled,
          activeGrants,
          revokedGrants,
          ...(startupFault === undefined ? {} : { lastFault: startupFault }),
        });
      }
    } catch {
      pushDiagnostic(
        'alert',
        'plugin/ext-state-unreadable',
        'Saved local plugin list is malformed; keeping safe defaults without modifying disk bytes.',
      );
    }
  };

  const syncSandboxFromState = (): void => {
    sandbox.setSafeMode(host.getPolicy().safeMode);
    for (const plugin of host.list()) {
      const id = plugin.manifest.id;
      if (sandbox.getPrincipal(id) === undefined) {
        sandbox.registerPrincipal(plugin.manifest, {
          initialGrants: [...host.getPolicy().approvedPermissions].filter((p) =>
            plugin.manifest.permissions.includes(p),
          ),
          enabled: plugin.state === 'enabled',
        });
      } else {
        for (const perm of plugin.manifest.permissions) {
          if (host.getPolicy().approvedPermissions.has(perm)) {
            sandbox.grantCapability(id, perm);
          } else {
            sandbox.revokeCapability(id, perm);
          }
        }
        if (plugin.state === 'enabled' && !sandbox.isSafeMode()) {
          sandbox.setEnabled(id, true);
        } else {
          sandbox.setEnabled(id, false);
        }
      }
    }
    for (const [id, entry] of [...localPlugins.entries()]) {
      try {
        if (sandbox.getPrincipal(id) === undefined) {
          sandbox.registerPrincipal(entry.manifest, {
            initialGrants: entry.activeGrants,
            enabled: false,
          });
        }
        const pRecord = sandbox.getPrincipal(id);
        if (pRecord !== undefined) {
          for (const cap of entry.activeGrants) {
            sandbox.grantCapability(id, cap);
          }
          for (const cap of entry.revokedGrants) {
            sandbox.revokeCapability(id, cap);
          }
          if (entry.lastFault !== undefined) {
            sandbox.markSafeDisabled(id, entry.lastFault);
          } else if (entry.enabled && !sandbox.isSafeMode()) {
            sandbox.setEnabled(id, true);
            registerDefaultContributionStubs(entry.manifest);
          } else {
            sandbox.setEnabled(id, false);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const fault: PluginFaultRecord = {
          code: 'plugin/execution-fault',
          stage: 'sandbox-sync',
          message: `Safely disabled "${entry.manifest.name}" during sandbox sync: ${message}`,
          timestamp: new Date().toISOString(),
        };
        localPlugins.set(id, { ...entry, enabled: false, lastFault: fault });
        if (sandbox.getPrincipal(id) !== undefined) {
          sandbox.markSafeDisabled(id, fault);
        }
        pushDiagnostic('alert', 'plugin/sandbox-sync-failed', fault.message, id);
      }
    }
  };

  const registerDefaultContributionStubs = (manifest: PluginManifestV1): void => {
    const id = manifest.id;
    const principal = sandbox.getPrincipal(id);
    if (
      principal === undefined ||
      !principal.enabled ||
      principal.safeDisabled ||
      sandbox.isSafeMode()
    ) {
      return;
    }
    if (principal.grantedCapabilities.has('ui.workbench')) {
      for (const wb of manifest.contributes.workbenches ?? []) {
        if (!sandbox.discoverActiveContributions().workbenches.some((item) => item.id === wb)) {
          sandbox.registerWorkbench(id, wb, () => ({
            workbenchId: wb,
            pluginId: id,
            title: manifest.name,
            version: manifest.version,
          }));
        }
      }
    }
    if (principal.grantedCapabilities.has('ui.element')) {
      for (const tag of manifest.contributes.customElements ?? []) {
        if (!sandbox.discoverActiveContributions().customElements.some((item) => item.id === tag)) {
          sandbox.registerCustomElement(id, tag, (props?: unknown) => ({
            tagName: tag,
            pluginId: id,
            props: props ?? null,
          }));
        }
      }
    }
    if (principal.grantedCapabilities.has('cli.command')) {
      for (const cmd of manifest.contributes.commands ?? []) {
        if (!sandbox.discoverActiveContributions().commands.some((item) => item.id === cmd)) {
          sandbox.registerCommand(id, cmd, (payload?: unknown) => ({
            commandId: cmd,
            pluginId: id,
            accepted: true,
            payload: payload ?? null,
          }));
        }
      }
    }
    for (const script of manifest.contributes.scripts ?? []) {
      if (!sandbox.discoverActiveContributions().scripts.some((item) => item.id === script)) {
        sandbox.registerScript(id, script, () => ({ script, pluginId: id, ready: true }));
      }
    }
  };

  function applyState(): void {
    // Retain any tightened in-memory grants; a refresh must never regrant a revoked permission.
    host.setPolicy({ ...host.getPolicy(), safeMode: persisted.safeMode });
    for (const plugin of host.list()) {
      if (persisted.enabledIds.includes(plugin.manifest.id)) host.enable(plugin.manifest.id, 'ui');
      else host.disable(plugin.manifest.id);
    }
    syncSandboxFromState();
  }

  loadExtPlugins();
  applyState();
  reconcileDependencyStates();

  function refresh(forWrite = false): boolean {
    try {
      persisted = load();
    } catch (error) {
      persisted = structuredClone(DEFAULT_PROFILE_PLUGINS);
      applyState();
      // An unreadable retained record stays disabled and intact. The editor
      // remains usable; writes cannot silently replace its private plugin data.
      if (
        forWrite &&
        !(error instanceof ProfileSettingsError && error.code === 'PROFILE_INVALID')
      ) {
        throw error;
      }
      return false;
    }
    applyState();
    return true;
  }

  function persist(): void {
    const registered = new Set(host.list().map((plugin) => plugin.manifest.id));
    persisted = {
      ...persisted,
      safeMode: host.getPolicy().safeMode,
      enabledIds: [
        ...persisted.enabledIds.filter((id) => !registered.has(id)),
        ...host
          .list()
          .filter((plugin) => plugin.state === 'enabled')
          .map((plugin) => plugin.manifest.id),
      ],
    };
    storage.setItem(PROFILE_PLUGIN_KEY, JSON.stringify(persisted));
  }

  function persistExtPlugins(): void {
    const payload: PersistedExtPluginsState = {
      plugins: [...localPlugins.values()],
    };
    storage.setItem(EXT_PLUGINS_STORAGE_KEY, JSON.stringify(payload));
  }

  function reconcileDependencyStates(): void {
    const allManifests = [
      ...host.list().map((p) => p.manifest),
      ...[...localPlugins.values()].map((e) => e.manifest),
    ];
    const disabledIds = new Set<string>();
    for (const p of host.list()) {
      if (p.state !== 'enabled') disabledIds.add(p.manifest.id);
    }
    for (const e of localPlugins.values()) {
      if (!e.enabled || e.lastFault !== undefined) disabledIds.add(e.manifest.id);
    }
    const graph = resolvePluginDependencyGraph(allManifests, {
      hostApiVersion,
      hostEngineVersion,
      disabledIds,
    });
    let changed = false;
    for (const [id, entry] of localPlugins.entries()) {
      const health = graph.statuses[id];
      if (entry.enabled && health?.safeDisabled) {
        const msg = health.safeDisableReason ?? 'Dependency check failed.';
        localPlugins.set(id, { ...entry, enabled: false });
        sandbox.setEnabled(id, false);
        pushDiagnostic('alert', 'plugin/dependency-safe-disable', msg, id);
        changed = true;
      }
    }
    if (changed) persistExtPlugins();
  }

  const loadPersonalLibrary = (): PersonalLibraryCatalog => {
    const raw = storage.getItem(PERSONAL_LIBRARY_STORAGE_KEY);
    if (raw === null) return new PersonalLibraryCatalog();
    try {
      const snap = JSON.parse(raw) as PersonalLibraryCatalogSnapshot;
      return new PersonalLibraryCatalog(undefined, snap);
    } catch {
      return new PersonalLibraryCatalog();
    }
  };

  const libraryCatalog = loadPersonalLibrary();
  const persistLibrary = () => {
    storage.setItem(PERSONAL_LIBRARY_STORAGE_KEY, JSON.stringify(libraryCatalog.snapshot()));
  };

  const loadRemixedProjects = (): RemixedProjectResult[] => {
    const raw = storage.getItem(CURATED_REMIXES_STORAGE_KEY);
    if (raw === null) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as RemixedProjectResult[]) : [];
    } catch {
      return [];
    }
  };

  const remixedProjects: RemixedProjectResult[] = loadRemixedProjects();
  const persistRemixes = () => {
    storage.setItem(CURATED_REMIXES_STORAGE_KEY, JSON.stringify(remixedProjects));
  };

  const buildInspection = (
    manifest: PluginManifestV1,
    firstParty: boolean,
    health: PluginDependencyHealth | undefined,
  ): EditorPluginInspection => {
    const id = manifest.id;
    const pRecord = sandbox.getPrincipal(id);
    const localEntry = localPlugins.get(id);
    const fpEntry = firstParty ? host.get(id) : undefined;
    const lastFault = localEntry?.lastFault ?? pRecord?.lastFault;
    const state: EditorPluginInspection['state'] =
      lastFault !== undefined || health?.safeDisabled === true
        ? 'safe-disabled'
        : firstParty
          ? fpEntry?.state === 'enabled'
            ? 'enabled'
            : 'disabled'
          : localEntry?.enabled
            ? 'enabled'
            : 'disabled';
    const validated = validatePluginManifest(manifest, { hostApiVersion, hostEngineVersion });
    const apiCompatible = validated.compatibility?.compatible ?? true;
    const engineCompatible = validated.engineCompatibility?.compatible ?? true;
    const activeGrants = pRecord
      ? [...pRecord.grantedCapabilities]
      : localEntry
        ? [...localEntry.activeGrants]
        : [];
    const declaredSet = new Set(manifest.permissions);
    const activeSet = new Set(activeGrants);
    const revokedGrants = [...declaredSet].filter((cap) => !activeSet.has(cap));
    const reason = validated.compatibility?.reason ?? validated.engineCompatibility?.reason;
    return {
      manifest,
      principalId: principalIdForPlugin(id),
      firstParty,
      state,
      compatibility: {
        compatible: apiCompatible && engineCompatible,
        apiCompatible,
        engineCompatible,
        ...(reason === undefined ? {} : { reason }),
      },
      ...(health === undefined ? {} : { dependencyHealth: health }),
      declaredCapabilities: manifest.permissions,
      activeGrants,
      revokedGrants,
      workbenches: manifest.contributes.workbenches ?? [],
      customElements: manifest.contributes.customElements ?? [],
      commands: manifest.contributes.commands ?? [],
      scripts: manifest.contributes.scripts ?? [],
      ...(lastFault === undefined ? {} : { lastFault }),
    };
  };

  return {
    sdk,
    host,
    sandbox,
    list() {
      refresh();
      // A policy revocation must stop the running lifecycle and clear persisted
      // enablement, so restoring a grant later cannot silently re-enable it.
      let revoked = false;
      for (const plugin of host.list()) {
        if (plugin.state === 'enabled' && !host.canMount(plugin.manifest.id, 'ui')) {
          host.disable(plugin.manifest.id);
          revoked = true;
        }
      }
      if (revoked) persist();
      syncSandboxFromState();
      return host.list();
    },
    inspectPlugins() {
      this.list();
      const manifests = [
        ...host.list().map((p) => p.manifest),
        ...[...localPlugins.values()].map((e) => e.manifest),
      ];
      const graph = resolvePluginDependencyGraph(manifests, {
        hostApiVersion,
        hostEngineVersion,
      });
      return [
        ...host.list().map((p) => buildInspection(p.manifest, true, graph.statuses[p.manifest.id])),
        ...[...localPlugins.values()].map((e) =>
          buildInspection(e.manifest, false, graph.statuses[e.manifest.id]),
        ),
      ];
    },
    inspectPlugin(pluginId) {
      return this.inspectPlugins().find((entry) => entry.manifest.id === pluginId);
    },
    isSafeMode() {
      refresh();
      return host.getPolicy().safeMode;
    },
    setSafeMode(safeMode) {
      if (!refresh(true)) return;
      host.setPolicy(editorPluginPolicy(safeMode));
      sandbox.setSafeMode(safeMode);
      if (safeMode) {
        persisted.enabledIds = [];
        for (const plugin of host.list()) host.disable(plugin.manifest.id);
        let extChanged = false;
        for (const [id, entry] of localPlugins.entries()) {
          if (entry.enabled) {
            localPlugins.set(id, { ...entry, enabled: false });
            extChanged = true;
          }
        }
        if (extChanged) persistExtPlugins();
        pushDiagnostic(
          'status',
          'plugin/safe-mode-on',
          'Safe Mode enabled: all third-party and UI plugin contributions are isolated.',
        );
      } else {
        pushDiagnostic(
          'status',
          'plugin/safe-mode-off',
          'Safe Mode turned off. Only verified plugins with active grants may run.',
        );
      }
      persist();
    },
    installLocalPlugin(rawManifest, installOpts = {}) {
      const validated = validatePluginManifest(rawManifest, {
        hostApiVersion,
        hostEngineVersion,
      });
      if (validated.manifest === undefined) {
        const issues = validated.issues.map((item) => `${item.code}: ${item.message}`);
        const msg = `Rejected plugin manifest: ${issues.join('; ')}`;
        pushDiagnostic('alert', 'plugin/manifest-rejected', msg);
        return { ok: false, issues, safeDisableReason: msg };
      }
      const manifest = validated.manifest;
      if (manifest.id === DEMO_PANEL_PLUGIN_ID || localPlugins.has(manifest.id)) {
        const issues = ['plugin/already-installed: Plugin is already installed.'];
        return { ok: false, issues };
      }
      const existingManifests = [
        ...host.list().map((p) => p.manifest),
        ...[...localPlugins.values()].map((e) => e.manifest),
      ];
      const graph = resolvePluginDependencyGraph([...existingManifests, manifest], {
        hostApiVersion,
        hostEngineVersion,
      });
      const health = graph.statuses[manifest.id];
      if (
        health !== undefined &&
        health.safeDisabled &&
        installOpts.allowInstallDisabled !== true
      ) {
        const issues = health.issues.map((i) => `${i.code}: ${i.message}`);
        const reason = health.safeDisableReason ?? issues.join('; ');
        pushDiagnostic('alert', 'plugin/dependency-rejected', reason, manifest.id);
        return { ok: false, issues, safeDisableReason: reason };
      }
      const grants = (installOpts.grants ?? manifest.permissions).filter((perm) =>
        manifest.permissions.includes(perm),
      );
      const revokedGrants = manifest.permissions.filter((perm) => !grants.includes(perm));
      const fault: PluginFaultRecord | undefined =
        health?.safeDisabled === true
          ? {
              code: 'plugin/dependency-failure',
              stage: 'install',
              message: health.safeDisableReason ?? 'Plugin installed in safe-disabled state.',
              timestamp: new Date().toISOString(),
            }
          : undefined;
      const entry: PersistedExtPluginEntry = {
        manifest,
        enabled: false,
        activeGrants: grants,
        revokedGrants,
        ...(fault === undefined ? {} : { lastFault: fault }),
      };
      localPlugins.set(manifest.id, entry);
      sandbox.registerPrincipal(manifest, { initialGrants: grants, enabled: false });
      if (fault !== undefined) {
        sandbox.markSafeDisabled(manifest.id, fault);
        pushDiagnostic('alert', 'plugin/dependency-safe-disable', fault.message, manifest.id);
      } else {
        pushDiagnostic(
          'status',
          'plugin/installed',
          `Installed local plugin "${manifest.name}" v${manifest.version} (disabled until enabled).`,
          manifest.id,
        );
      }
      persistExtPlugins();
      return {
        ok: true,
        ...(fault === undefined ? {} : { safeDisableReason: fault.message }),
      };
    },
    uninstallLocalPlugin(pluginId) {
      if (pluginId === DEMO_PANEL_PLUGIN_ID) return false;
      const existed = localPlugins.delete(pluginId);
      if (!existed) return false;
      sandbox.unregisterPrincipal(pluginId);
      persistExtPlugins();
      reconcileDependencyStates();
      pushDiagnostic(
        'status',
        'plugin/uninstalled',
        `Uninstalled local plugin "${pluginId}". Retained project data remains untouched.`,
        pluginId,
      );
      return true;
    },
    enable(pluginId) {
      if (!refresh(true)) return { ok: false, issues: ['plugin/state-unreadable'] };
      if (host.get(pluginId) !== undefined) {
        const result = host.enable(pluginId, 'ui');
        if (result.state !== 'updated') return { ok: false, issues: result.issues };
        persist();
        syncSandboxFromState();
        return { ok: true };
      }
      const entry = localPlugins.get(pluginId);
      if (entry === undefined) return { ok: false, issues: ['plugin/not-installed'] };
      if (this.isSafeMode()) {
        return { ok: false, issues: ['plugin/enable-denied:safe-mode'] };
      }
      if (entry.lastFault !== undefined) {
        pushDiagnostic('alert', 'plugin/safe-disabled', entry.lastFault.message, pluginId);
        return {
          ok: false,
          issues: [`plugin/safe-disabled: ${entry.lastFault.message}`],
          safeDisableReason: entry.lastFault.message,
        };
      }
      // Validate dependencies (requiring dependencies to be present, compatible, and enabled).
      const allManifests = [
        ...host.list().map((p) => p.manifest),
        ...[...localPlugins.values()].map((e) => e.manifest),
      ];
      const disabledIds = new Set<string>();
      for (const p of host.list()) {
        if (p.state !== 'enabled') disabledIds.add(p.manifest.id);
      }
      for (const e of localPlugins.values()) {
        if (e.manifest.id !== pluginId && (!e.enabled || e.lastFault !== undefined)) {
          disabledIds.add(e.manifest.id);
        }
      }
      const graph = resolvePluginDependencyGraph(allManifests, {
        hostApiVersion,
        hostEngineVersion,
        disabledIds,
      });
      const health = graph.statuses[pluginId];
      if (health !== undefined && health.safeDisabled) {
        const issues = health.issues.map((i) => `${i.code}: ${i.message}`);
        const reason = health.safeDisableReason ?? issues.join('; ');
        pushDiagnostic('alert', 'plugin/dependency-safe-disable', reason, pluginId);
        return { ok: false, issues, safeDisableReason: reason };
      }
      localPlugins.set(pluginId, { ...entry, enabled: true });
      sandbox.setEnabled(pluginId, true);
      registerDefaultContributionStubs(entry.manifest);
      persistExtPlugins();
      return { ok: true };
    },
    disable(pluginId) {
      if (!refresh(true)) return false;
      if (host.get(pluginId) !== undefined) {
        const result = host.disable(pluginId);
        if (result) {
          persist();
          syncSandboxFromState();
        }
        return result;
      }
      const entry = localPlugins.get(pluginId);
      if (entry === undefined) return false;
      localPlugins.set(pluginId, { ...entry, enabled: false });
      sandbox.setEnabled(pluginId, false);
      persistExtPlugins();
      reconcileDependencyStates();
      return true;
    },
    recoverPlugin(pluginId) {
      const entry = localPlugins.get(pluginId);
      if (entry === undefined) return { ok: false, issues: ['plugin/not-installed'] };
      const allManifests = [
        ...host.list().map((p) => p.manifest),
        ...[...localPlugins.values()].map((e) => e.manifest),
      ];
      const graph = resolvePluginDependencyGraph(allManifests, {
        hostApiVersion,
        hostEngineVersion,
      });
      const health = graph.statuses[pluginId];
      if (health !== undefined && health.safeDisabled) {
        const issues = health.issues.map((i) => `${i.code}: ${i.message}`);
        return {
          ok: false,
          issues,
          ...(health.safeDisableReason === undefined
            ? {}
            : { safeDisableReason: health.safeDisableReason }),
        };
      }
      const cleaned: PersistedExtPluginEntry = {
        manifest: entry.manifest,
        enabled: false,
        activeGrants: entry.activeGrants,
        revokedGrants: entry.revokedGrants,
      };
      localPlugins.set(pluginId, cleaned);
      sandbox.recoverFromSafeMode(pluginId);
      persistExtPlugins();
      pushDiagnostic(
        'status',
        'plugin/recovered',
        `Cleared Safe Mode fault for "${entry.manifest.name}". Review grants before re-enabling.`,
        pluginId,
      );
      return { ok: true };
    },
    grantCapability(pluginId, capability) {
      if (host.get(pluginId) !== undefined) {
        if (!DEMO_PANEL_MANIFEST.permissions.includes(capability)) {
          return { ok: false, issues: ['plugin/capability-undeclared'] };
        }
        const approved = new Set(host.getPolicy().approvedPermissions);
        approved.add(capability);
        host.setPolicy({ ...host.getPolicy(), approvedPermissions: approved });
        syncSandboxFromState();
        return { ok: true };
      }
      const entry = localPlugins.get(pluginId);
      if (entry === undefined) return { ok: false, issues: ['plugin/not-installed'] };
      try {
        sandbox.grantCapability(pluginId, capability);
      } catch (error) {
        return {
          ok: false,
          issues: [error instanceof Error ? error.message : String(error)],
        };
      }
      const nextActive = [...new Set([...entry.activeGrants, capability])];
      const nextRevoked = entry.revokedGrants.filter((c) => c !== capability);
      localPlugins.set(pluginId, {
        ...entry,
        activeGrants: nextActive,
        revokedGrants: nextRevoked,
      });
      registerDefaultContributionStubs(entry.manifest);
      persistExtPlugins();
      return { ok: true };
    },
    revokeCapability(pluginId, capability) {
      if (host.get(pluginId) !== undefined) {
        const approved = new Set(host.getPolicy().approvedPermissions);
        const removed = approved.delete(capability);
        if (!removed) return false;
        host.setPolicy({ ...host.getPolicy(), approvedPermissions: approved });
        if (!host.canMount(pluginId, 'ui')) {
          host.disable(pluginId);
          persist();
        }
        syncSandboxFromState();
        pushDiagnostic(
          'status',
          'plugin/capability-revoked',
          `Revoked capability "${capability}" for "${pluginId}".`,
          pluginId,
        );
        return true;
      }
      const entry = localPlugins.get(pluginId);
      if (entry === undefined) return false;
      sandbox.revokeCapability(pluginId, capability);
      const nextActive = entry.activeGrants.filter((c) => c !== capability);
      const nextRevoked = [...new Set([...entry.revokedGrants, capability])];
      localPlugins.set(pluginId, {
        ...entry,
        activeGrants: nextActive,
        revokedGrants: nextRevoked,
      });
      persistExtPlugins();
      pushDiagnostic(
        'status',
        'plugin/capability-revoked',
        `Revoked capability "${capability}" for "${entry.manifest.name}" immediately.`,
        pluginId,
      );
      return true;
    },
    revokeAllCapabilities(pluginId) {
      if (host.get(pluginId) !== undefined) {
        host.setPolicy({ ...host.getPolicy(), approvedPermissions: new Set() });
        host.disable(pluginId);
        persist();
        syncSandboxFromState();
        pushDiagnostic(
          'status',
          'plugin/all-grants-revoked',
          `Revoked all capabilities for "${pluginId}".`,
          pluginId,
        );
        return true;
      }
      const entry = localPlugins.get(pluginId);
      if (entry === undefined) return false;
      sandbox.revokeAllCapabilities(pluginId);
      localPlugins.set(pluginId, {
        ...entry,
        activeGrants: [],
        revokedGrants: [...entry.manifest.permissions],
      });
      persistExtPlugins();
      pushDiagnostic(
        'status',
        'plugin/all-grants-revoked',
        `Revoked all capabilities for "${entry.manifest.name}" immediately.`,
        pluginId,
      );
      return true;
    },
    registerWorkbenchHandler(pluginId, workbenchId, handler) {
      sandbox.registerWorkbench(pluginId, workbenchId, handler);
    },
    registerCustomElementHandler(pluginId, tagName, handler) {
      sandbox.registerCustomElement(pluginId, tagName, handler);
    },
    registerCommandHandler(pluginId, commandId, handler) {
      sandbox.registerCommand(pluginId, commandId, handler);
    },
    discoverContributions() {
      return sandbox.discoverActiveContributions();
    },
    mountWorkbench<T = unknown>(workbenchId: string): ContributionMountResult<T> {
      const result = sandbox.mountWorkbench<T>(workbenchId);
      if (
        !result.ok &&
        result.reasonCode === 'plugin/execution-fault' &&
        result.pluginId !== undefined
      ) {
        const entry = localPlugins.get(result.pluginId);
        const principal = sandbox.getPrincipal(result.pluginId);
        if (entry !== undefined && principal?.lastFault !== undefined) {
          localPlugins.set(result.pluginId, {
            ...entry,
            enabled: false,
            lastFault: principal.lastFault,
          });
          persistExtPlugins();
        }
        pushDiagnostic('alert', result.reasonCode, result.fallbackMessage, result.pluginId);
      }
      return result;
    },
    renderCustomElement<T = unknown>(tagName: string, props?: unknown): ContributionMountResult<T> {
      const result = sandbox.renderCustomElement<T>(tagName, props);
      if (
        !result.ok &&
        result.reasonCode === 'plugin/execution-fault' &&
        result.pluginId !== undefined
      ) {
        const entry = localPlugins.get(result.pluginId);
        const principal = sandbox.getPrincipal(result.pluginId);
        if (entry !== undefined && principal?.lastFault !== undefined) {
          localPlugins.set(result.pluginId, {
            ...entry,
            enabled: false,
            lastFault: principal.lastFault,
          });
          persistExtPlugins();
        }
        pushDiagnostic('alert', result.reasonCode, result.fallbackMessage, result.pluginId);
      }
      return result;
    },
    async invokeCommand(commandId, payload, cmdOpts) {
      try {
        return await sandbox.invokeCommand(commandId, payload, cmdOpts);
      } catch (error) {
        if (
          error instanceof PluginCapabilityDeniedError &&
          (error.code === 'plugin/execution-fault' || error.code === 'plugin/execution-timeout')
        ) {
          const pluginId = error.principalId.startsWith('principal:')
            ? error.principalId.slice('principal:'.length)
            : error.principalId;
          const entry = localPlugins.get(pluginId);
          const principal = sandbox.getPrincipal(pluginId);
          if (entry !== undefined && principal?.lastFault !== undefined) {
            localPlugins.set(pluginId, {
              ...entry,
              enabled: false,
              lastFault: principal.lastFault,
            });
            persistExtPlugins();
          }
          pushDiagnostic('alert', error.code, error.message, pluginId);
        }
        throw error;
      }
    },
    canMountDemoPanel() {
      refresh();
      return host.canMount(DEMO_PANEL_PLUGIN_ID, 'ui');
    },
    getProjectData(pluginId) {
      refresh();
      return persisted.projectData[pluginId];
    },
    setProjectData(pluginId, value) {
      if (!refresh(true)) return;
      if (!host.canMount(pluginId, 'ui')) return;
      persisted.projectData = { ...persisted.projectData, [pluginId]: value };
      persist();
    },
    getDiagnostics() {
      return [...diagnostics];
    },
    dismissDiagnostic(id) {
      const idx = diagnostics.findIndex((item) => item.id === id);
      if (idx >= 0) diagnostics.splice(idx, 1);
    },
    clearDiagnostics() {
      diagnostics.length = 0;
    },
    listLibraryItems(filter) {
      return libraryCatalog.list(filter);
    },
    previewLibraryItem(id) {
      return libraryCatalog.preview(id);
    },
    installLibraryItem(id) {
      const item = libraryCatalog.install(id);
      persistLibrary();
      pushDiagnostic(
        'status',
        'library/installed',
        `Installed "${item.title}" (${item.attribution.author} · ${item.attribution.license}).`,
      );
      return item;
    },
    uninstallLibraryItem(id) {
      const item = libraryCatalog.get(id);
      const removed = libraryCatalog.uninstall(id);
      if (removed) {
        persistLibrary();
        pushDiagnostic(
          'status',
          'library/uninstalled',
          `Uninstalled "${item?.title ?? id}" cleanly (attribution retained on catalog metadata).`,
        );
      }
      return removed;
    },
    importLibraryPackJson(serialized) {
      try {
        const result = libraryCatalog.importPack(serialized);
        persistLibrary();
        pushDiagnostic(
          'status',
          'library/pack-imported',
          `Verified & imported ${result.imported.length} local asset(s) (SHA-256 ${result.provenanceSha256.slice(0, 12)}).`,
        );
        return result;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        pushDiagnostic('alert', 'library/pack-rejected', `Refused local pack: ${msg}`);
        throw error;
      }
    },
    exportLibraryPackJson(ids) {
      return libraryCatalog.exportPack(ids);
    },
    listCuratedExamples() {
      return DEFAULT_CURATED_PROJECT_EXAMPLES.map((example) => structuredClone(example));
    },
    verifyCuratedExampleSha256(exampleId) {
      const example = DEFAULT_CURATED_PROJECT_EXAMPLES.find((ex) => ex.id === exampleId);
      if (example === undefined) return false;
      return hashCuratedExampleBundle(example.bundle) === example.sourceSha256;
    },
    remixCuratedExample(exampleId, remixOpts) {
      const example = DEFAULT_CURATED_PROJECT_EXAMPLES.find((ex) => ex.id === exampleId);
      if (example === undefined) {
        throw new RangeError(`Curated example "${exampleId}" was not found.`);
      }
      const remixed = remixCuratedProjectExample(example, remixOpts);
      remixedProjects.push(remixed);
      persistRemixes();
      pushDiagnostic(
        'status',
        'library/example-remixed',
        `Created remixed project "${remixed.title}" (${remixed.projectId.slice(0, 8)}) preserving credits to ${remixed.credits.author} (${remixed.credits.license}).`,
      );
      return structuredClone(remixed);
    },
    listRemixedProjects() {
      return remixedProjects.map((entry) => structuredClone(entry));
    },
    getEnabledSkillCatalogue() {
      const reviewedById = new Map(
        REVIEWED_SKILL_PLUGIN_CATALOG.map((entry) => [entry.manifest.id, entry.bundledSkills]),
      );
      const pluginInputs = this.inspectPlugins().map((insp) => ({
        id: insp.manifest.id,
        enabled: insp.state === 'enabled',
        publisher: insp.manifest.publisher,
        contributes: insp.manifest.contributes,
        bundledSkills: reviewedById.get(insp.manifest.id) ?? [],
      }));
      return buildEnabledPluginSkillCatalogue(pluginInputs, { safeMode: this.isSafeMode() });
    },
    updateRemixedProject(projectId, patch) {
      const index = remixedProjects.findIndex((entry) => entry.projectId === projectId);
      if (index < 0) return undefined;
      const current = remixedProjects[index]!;
      const nextTitle =
        patch.title !== undefined && patch.title.trim().length > 0 ? patch.title : current.title;
      const nextBundle = structuredClone(current.bundle);
      (nextBundle.visual as Record<string, unknown>).title = nextTitle;
      if (patch.note !== undefined) {
        const pluginData =
          (nextBundle.visual as { pluginData?: Record<string, unknown> }).pluginData ?? {};
        (nextBundle.visual as Record<string, unknown>).pluginData = {
          ...pluginData,
          'joy.remixNote': patch.note,
        };
      }
      const updated: RemixedProjectResult = {
        ...current,
        title: nextTitle,
        bundle: nextBundle,
      };
      remixedProjects[index] = updated;
      persistRemixes();
      return structuredClone(updated);
    },
  };
}

export type {
  AssetAttribution,
  ContributionMountResult,
  CuratedProjectExampleV1,
  PersonalLibraryCatalogItem,
  PersonalLibraryCategory,
  PersonalLibraryPreviewResult,
  PersonalLibrarySearchFilter,
  PluginDependencyHealth,
  PluginFaultRecord,
  PluginManifestV1,
  PluginPermission,
  RemixedProjectResult,
};
