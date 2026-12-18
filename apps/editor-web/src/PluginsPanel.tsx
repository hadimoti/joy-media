import { useEffect, useState, type ChangeEvent } from 'react';
import {
  PERSONAL_LIBRARY_CATEGORY_DESCRIPTORS,
  type PersonalLibraryCategory,
} from '@joy-media/plugin-sdk/browser';
import { CheckIcon, CloseIcon, LibraryIcon, LockIcon, PlusIcon, TrashIcon } from './icons.js';
import {
  DEMO_PANEL_PLUGIN_ID,
  type EditorPluginHost,
  type EditorPluginInspection,
} from './plugin-host.js';
import { PanelShell } from './PanelShell.js';
import { SlidingTabFrame } from './SlidingTabFrame.js';
import { ExtensionsCatalogModal } from './ExtensionsCatalogModal.js';
import { panelTabIconUrl } from './panel-tab-icons.js';
import './PluginsPanel.css';

type PluginsPanelTab = 'plugins' | 'library';

export interface PluginsPanelProps {
  readonly pluginHost: EditorPluginHost;
  readonly onChange: () => void;
  readonly initialTab?: PluginsPanelTab;
}

export function PluginsPanel({ pluginHost, onChange, initialTab = 'plugins' }: PluginsPanelProps) {
  const [activeTab, setActiveTab] = useState<PluginsPanelTab>(initialTab);
  const [expandedPluginId, setExpandedPluginId] = useState<string | null>(null);
  const [installDrawerOpen, setInstallDrawerOpen] = useState(false);
  const [catalogModalOpen, setCatalogModalOpen] = useState(false);
  const [manifestJsonInput, setManifestJsonInput] = useState('');
  const [installFeedback, setInstallFeedback] = useState<string | null>(null);

  const [libraryQuery, setLibraryQuery] = useState('');
  const [libraryCategory, setLibraryCategory] = useState<PersonalLibraryCategory | 'all'>('all');
  const [previewItemId, setPreviewItemId] = useState<string | null>(null);
  const [packDrawerOpen, setPackDrawerOpen] = useState(false);
  const [packJsonInput, setPackJsonInput] = useState('');
  const [packStatusMessage, setPackStatusMessage] = useState<string | null>(null);
  const [remixTitleDrafts, setRemixTitleDrafts] = useState<Record<string, string>>({});

  const safeMode = pluginHost.isSafeMode();
  const plugins = pluginHost.list();
  const initialInspections = pluginHost.inspectPlugins();

  // Evaluate declared workbenches and custom elements before rendering plugin rows so
  // any render-time crash immediately surfaces as safe-disabled + Recover in one pass.
  const declaredWorkbenches: { readonly plugin: EditorPluginInspection; readonly id: string }[] =
    [];
  const declaredElements: { readonly plugin: EditorPluginInspection; readonly tag: string }[] = [];
  for (const insp of initialInspections) {
    for (const wb of insp.workbenches) declaredWorkbenches.push({ plugin: insp, id: wb });
    for (const tag of insp.customElements) declaredElements.push({ plugin: insp, tag });
  }
  const workbenchMounts = declaredWorkbenches.map((entry) => ({
    ...entry,
    mount: pluginHost.mountWorkbench(entry.id),
  }));
  const elementRenders = declaredElements.map((entry) => ({
    ...entry,
    rendered: pluginHost.renderCustomElement(entry.tag),
  }));
  const executionFaultTriggered =
    workbenchMounts.some((m) => !m.mount.ok && m.mount.reasonCode === 'plugin/execution-fault') ||
    elementRenders.some(
      (e) => !e.rendered.ok && e.rendered.reasonCode === 'plugin/execution-fault',
    );

  useEffect(() => {
    if (executionFaultTriggered) {
      onChange();
    }
  }, [executionFaultTriggered, onChange]);

  const inspections = executionFaultTriggered ? pluginHost.inspectPlugins() : initialInspections;
  const inspectionById = new Map<string, EditorPluginInspection>(
    inspections.map((entry) => [entry.manifest.id, entry]),
  );
  const demoMounted = pluginHost.canMountDemoPanel();
  const projectData = pluginHost.getProjectData(DEMO_PANEL_PLUGIN_ID);
  const diagnostics = pluginHost.getDiagnostics();
  const activeContributions = pluginHost.discoverContributions();

  const libraryItems = pluginHost.listLibraryItems({
    category: libraryCategory,
    query: libraryQuery,
  });
  const previewResult =
    previewItemId === null ? undefined : pluginHost.previewLibraryItem(previewItemId);
  const curatedExamples = pluginHost.listCuratedExamples();
  const remixedProjects = pluginHost.listRemixedProjects();

  const handleInstallManifest = () => {
    setInstallFeedback(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(manifestJsonInput);
    } catch {
      setInstallFeedback('Manifest input must be valid JSON.');
      return;
    }
    const result = pluginHost.installLocalPlugin(parsed);
    if (!result.ok) {
      setInstallFeedback(
        result.safeDisableReason ?? (result.issues ?? ['Rejected manifest']).join(' '),
      );
    } else {
      setManifestJsonInput('');
      setInstallDrawerOpen(false);
      setInstallFeedback(null);
    }
    onChange();
  };

  const handleImportPack = () => {
    setPackStatusMessage(null);
    try {
      const imported = pluginHost.importLibraryPackJson(packJsonInput);
      setPackStatusMessage(
        `Verified & imported ${imported.imported.length} item(s) (SHA-256 ${imported.provenanceSha256.slice(0, 12)}).`,
      );
      setPackJsonInput('');
      onChange();
    } catch (error) {
      setPackStatusMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const handleExportPack = () => {
    const exported = pluginHost.exportLibraryPackJson();
    setPackJsonInput(exported);
    setPackStatusMessage('Exported verified offline pack JSON below.');
  };

  return (
    <PanelShell
      title="Plugins"
      iconUrl={panelTabIconUrl('plugins')}
      className="plugins-panel"
      note={
        safeMode
          ? 'Safe mode is on; UI plugin inputs stay disabled.'
          : 'Safe mode is off. Plugin UI inputs are available.'
      }
      actions={
        <button
          type="button"
          className="icon-button"
          aria-label={safeMode ? 'Disable safe mode' : 'Enable safe mode'}
          title={safeMode ? 'Safe mode on — click to allow enabling plugins' : 'Safe mode off'}
          aria-pressed={safeMode}
          onClick={() => {
            pluginHost.setSafeMode(!safeMode);
            onChange();
          }}
        >
          <LockIcon />
        </button>
      }
    >
      <div className="plugins-panel-canvas" dir="ltr">
        <div
          className="plugins-section-tabs"
          role="tablist"
          aria-label="Plugins and personal library"
        >
          <SlidingTabFrame activeKey={activeTab} />
          <button
            type="button"
            role="tab"
            className="plugins-section-tab"
            data-plugins-tab="plugins"
            aria-selected={activeTab === 'plugins'}
            onClick={() => setActiveTab('plugins')}
          >
            <LockIcon />
            <span>Plugins ({inspections.length})</span>
          </button>
          <button
            type="button"
            role="tab"
            className="plugins-section-tab"
            data-plugins-tab="library"
            aria-selected={activeTab === 'library'}
            onClick={() => setActiveTab('library')}
          >
            <LibraryIcon />
            <span>Personal Library ({libraryItems.length})</span>
          </button>
        </div>

        {diagnostics.length > 0 && (
          <div className="plugins-diagnostics" aria-label="Plugin diagnostics">
            {diagnostics.slice(0, 3).map((notice) => (
              <div
                key={notice.id}
                role={notice.severity === 'alert' ? 'alert' : 'status'}
                aria-live={notice.severity === 'alert' ? 'assertive' : 'polite'}
                className={`plugins-diagnostic-banner ${notice.severity === 'alert' ? 'is-alert' : 'is-status'}`}
              >
                <span className="plugins-bilingual-text" dir="auto">
                  {notice.message}
                </span>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Dismiss diagnostic"
                  title="Dismiss diagnostic"
                  onClick={() => {
                    pluginHost.dismissDiagnostic(notice.id);
                    onChange();
                  }}
                >
                  <CloseIcon />
                </button>
              </div>
            ))}
          </div>
        )}

        {activeTab === 'plugins' ? (
          <>
            <div className="plugins-card">
              <div className="plugins-card-header">
                <h4 className="plugins-card-title">Installed Plugins (Offline &amp; Sandboxed)</h4>
                <div style={{ display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
                  <button
                    type="button"
                    className="plugins-btn"
                    data-testid="plugins-open-catalog-btn"
                    onClick={() => setCatalogModalOpen(true)}
                  >
                    <LibraryIcon />
                    <span>Browse Catalog</span>
                  </button>
                  <button
                    type="button"
                    className="plugins-btn"
                    aria-expanded={installDrawerOpen}
                    onClick={() => setInstallDrawerOpen((prev) => !prev)}
                  >
                    <PlusIcon />
                    <span>{installDrawerOpen ? 'Close installer' : 'Install local plugin'}</span>
                  </button>
                </div>
              </div>
              <ExtensionsCatalogModal
                open={catalogModalOpen}
                pluginHost={pluginHost}
                onClose={() => setCatalogModalOpen(false)}
                onChange={onChange}
              />

              {installDrawerOpen && (
                <div className="plugins-row-details">
                  <label htmlFor="joy-plugin-manifest-input">
                    Local Plugin Manifest JSON (zero cloud login):
                  </label>
                  <textarea
                    id="joy-plugin-manifest-input"
                    className="plugins-textarea"
                    aria-label="Plugin manifest JSON"
                    value={manifestJsonInput}
                    onChange={(event: ChangeEvent<HTMLTextAreaElement>) =>
                      setManifestJsonInput(event.currentTarget.value)
                    }
                    placeholder='{"manifestVersion":1,"id":"example.wb","name":"Workbench","version":"1.0.0","publisher":"Local","joyApi":">=1.0.0 <2.0.0","joyEngineRange":">=1.1.4 <2.0.0","contributes":{"workbenches":["example.wb"]},"permissions":["ui.workbench"]}'
                  />
                  {installFeedback !== null && (
                    <p role="alert" className="plugins-diagnostic-banner is-alert">
                      {installFeedback}
                    </p>
                  )}
                  <div className="plugins-toolbar-row">
                    <button
                      type="button"
                      className="plugins-btn is-primary"
                      onClick={handleInstallManifest}
                    >
                      Install manifest
                    </button>
                  </div>
                </div>
              )}

              <ul className="plugin-list">
                {inspections.map((insp) => {
                  const pluginId = insp.manifest.id;
                  const enabled = insp.state === 'enabled';
                  const safeDisabled = insp.state === 'safe-disabled';
                  const expanded = expandedPluginId === pluginId;
                  const depIssues = insp.dependencyHealth?.issues ?? [];
                  const legacyRow = plugins.find((p) => p.manifest.id === pluginId);
                  const displayState = legacyRow?.state ?? insp.state;

                  return (
                    <li key={pluginId} className="plugin-row" style={{ display: 'block' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                        <div className="plugin-row-main">
                          <strong dir="auto">{insp.manifest.name}</strong>
                          <span>v{insp.manifest.version}</span>
                          <span
                            className={`plugin-state-badge ${
                              safeDisabled ? 'is-danger' : enabled ? 'is-ok' : ''
                            }`}
                          >
                            {safeDisabled ? 'safe-disabled' : displayState}
                          </span>
                        </div>
                        <div className="plugin-row-actions">
                          <button
                            type="button"
                            className="plugins-btn"
                            aria-expanded={expanded}
                            aria-label={`Capabilities for ${insp.manifest.name}`}
                            onClick={() => setExpandedPluginId(expanded ? null : pluginId)}
                          >
                            Grants ({insp.activeGrants.length}/{insp.declaredCapabilities.length})
                          </button>
                          {safeDisabled && !insp.firstParty && insp.lastFault !== undefined && (
                            <button
                              type="button"
                              className="plugins-btn is-primary"
                              aria-label={`Recover ${insp.manifest.name}`}
                              onClick={() => {
                                pluginHost.recoverPlugin(pluginId);
                                onChange();
                              }}
                            >
                              Recover
                            </button>
                          )}
                          {enabled ? (
                            <button
                              type="button"
                              className="icon-button"
                              aria-label={`Disable ${insp.manifest.name}`}
                              title={`Disable ${insp.manifest.name}`}
                              onClick={() => {
                                pluginHost.disable(pluginId);
                                onChange();
                              }}
                            >
                              <CloseIcon />
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="icon-button"
                              aria-label={`Enable ${insp.manifest.name}`}
                              title={`Enable ${insp.manifest.name}`}
                              disabled={safeMode || safeDisabled}
                              onClick={() => {
                                pluginHost.enable(pluginId);
                                onChange();
                              }}
                            >
                              <CheckIcon />
                            </button>
                          )}
                          {!insp.firstParty && (
                            <button
                              type="button"
                              className="icon-button"
                              aria-label={`Uninstall ${insp.manifest.name}`}
                              title={`Uninstall ${insp.manifest.name}`}
                              onClick={() => {
                                pluginHost.uninstallLocalPlugin(pluginId);
                                onChange();
                              }}
                            >
                              <TrashIcon />
                            </button>
                          )}
                        </div>
                      </div>

                      {(depIssues.length > 0 || insp.lastFault !== undefined) && (
                        <div className="plugins-fallback-card is-alert" role="alert">
                          {insp.lastFault?.message ?? insp.dependencyHealth?.safeDisableReason}
                        </div>
                      )}

                      {expanded && (
                        <div className="plugins-row-details">
                          <div className="plugins-meta-line">
                            <span className="plugins-pill">Principal: {insp.principalId}</span>
                            <span className="plugins-pill">API: {insp.manifest.joyApi}</span>
                            {insp.manifest.joyEngineRange !== undefined && (
                              <span
                                className={`plugins-pill ${
                                  insp.compatibility.engineCompatible ? 'is-ok' : 'is-danger'
                                }`}
                              >
                                Engine: {insp.manifest.joyEngineRange}
                              </span>
                            )}
                            {(insp.manifest.dependencies?.length ?? 0) > 0 && (
                              <span className="plugins-pill">
                                Deps:{' '}
                                {insp.manifest
                                  .dependencies!.map((d) => `${d.id} (${d.versionRange})`)
                                  .join(', ')}
                              </span>
                            )}
                          </div>

                          <div
                            className="plugins-cap-list"
                            aria-label={`Capabilities of ${insp.manifest.name}`}
                          >
                            {insp.declaredCapabilities.map((cap) => {
                              const granted = insp.activeGrants.includes(cap);
                              return (
                                <span key={cap} className="plugins-cap-item">
                                  <span>{cap}</span>
                                  {granted ? (
                                    <button
                                      type="button"
                                      className="plugins-btn is-danger"
                                      aria-label={`Revoke ${cap} for ${insp.manifest.name}`}
                                      onClick={() => {
                                        pluginHost.revokeCapability(pluginId, cap);
                                        onChange();
                                      }}
                                    >
                                      Revoke
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      className="plugins-btn"
                                      aria-label={`Grant ${cap} for ${insp.manifest.name}`}
                                      onClick={() => {
                                        pluginHost.grantCapability(pluginId, cap);
                                        onChange();
                                      }}
                                    >
                                      Grant
                                    </button>
                                  )}
                                </span>
                              );
                            })}
                          </div>

                          {insp.activeGrants.length > 0 && (
                            <div className="plugins-toolbar-row">
                              <button
                                type="button"
                                className="plugins-btn is-danger"
                                aria-label={`Revoke all grants for ${insp.manifest.name}`}
                                onClick={() => {
                                  pluginHost.revokeAllCapabilities(pluginId);
                                  onChange();
                                }}
                              >
                                Revoke all grants
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>

            <section className="plugin-contribution plugins-card">
              <h4 className="plugins-card-title">Demo contribution</h4>
              {demoMounted ? (
                <div className="plugin-demo-surface">
                  <p>
                    SDK host is active · <bdi>ui.panel</bdi> capability supported:
                    <bdi>{String(pluginHost.sdk.supports('ui.panel'))}</bdi>
                  </p>
                  <p dir="ltr">
                    Project data:{' '}
                    {projectData === undefined ? '(empty)' : JSON.stringify(projectData)}
                  </p>
                  <button
                    type="button"
                    className="icon-button icon-button-labeled"
                    title="Write demo project data"
                    aria-label="Write demo project data"
                    onClick={() => {
                      pluginHost.setProjectData(DEMO_PANEL_PLUGIN_ID, {
                        note: 'demo-panel-data',
                        at: 'local',
                      });
                      onChange();
                    }}
                  >
                    <CheckIcon />
                    Write data
                  </button>
                </div>
              ) : (
                <p className="empty-hint" role="status">
                  Turn safe mode off and enable Demo Panel to show this section.
                </p>
              )}
            </section>

            <section className="plugins-card" aria-label="Registered plugin contributions">
              <h4 className="plugins-card-title">
                Workbenches, Custom Elements &amp; CLI Commands
              </h4>
              <div className="plugins-meta-line">
                <span className="plugins-pill">
                  Active workbenches: {activeContributions.workbenches.length}
                </span>
                <span className="plugins-pill">
                  Active elements: {activeContributions.customElements.length}
                </span>
                <span className="plugins-pill">
                  Active commands: {activeContributions.commands.length}
                </span>
              </div>

              {workbenchMounts.length === 0 && elementRenders.length === 0 ? (
                <div className="plugins-fallback-card" role="status">
                  No third-party plugin workbench or custom element installed. Accessible core JOY
                  workspaces remain active.
                </div>
              ) : (
                <>
                  {workbenchMounts.map(({ plugin, id, mount }) => {
                    const insp = inspectionById.get(plugin.manifest.id);
                    if (!mount.ok) {
                      return (
                        <div
                          key={`wb-${plugin.manifest.id}-${id}`}
                          className={`plugins-fallback-card ${
                            mount.accessibleRole === 'alert' ? 'is-alert' : ''
                          }`}
                          role={mount.accessibleRole}
                        >
                          <strong>{mount.fallbackTitle}</strong>: {mount.fallbackMessage}
                        </div>
                      );
                    }
                    return (
                      <div
                        key={`wb-${plugin.manifest.id}-${id}`}
                        className="plugins-row-details"
                        role="region"
                        aria-label={`Workbench ${id}`}
                      >
                        <strong>Workbench active: {id}</strong>
                        <span>
                          Owner: {mount.pluginId} ({mount.principalId}) · Grants:{' '}
                          {insp?.activeGrants.join(', ')}
                        </span>
                      </div>
                    );
                  })}

                  {elementRenders.map(({ plugin, tag, rendered }) => {
                    if (!rendered.ok) {
                      return (
                        <div
                          key={`el-${plugin.manifest.id}-${tag}`}
                          className={`plugins-fallback-card ${
                            rendered.accessibleRole === 'alert' ? 'is-alert' : ''
                          }`}
                          role={rendered.accessibleRole}
                        >
                          <strong>{rendered.fallbackTitle}</strong>: {rendered.fallbackMessage}
                        </div>
                      );
                    }
                    return (
                      <div
                        key={`el-${plugin.manifest.id}-${tag}`}
                        className="plugins-row-details"
                        role="region"
                        aria-label={`Element ${tag}`}
                      >
                        <strong>Custom element mounted: &lt;{tag}&gt;</strong>
                        <span>Owner: {rendered.pluginId}</span>
                      </div>
                    );
                  })}
                </>
              )}
            </section>
          </>
        ) : (
          <>
            <section className="plugins-card" aria-label="Offline Personal Library">
              <div className="plugins-card-header">
                <h4 className="plugins-card-title">Local Personal Library (100% Offline)</h4>
                <button
                  type="button"
                  className="plugins-btn"
                  aria-expanded={packDrawerOpen}
                  onClick={() => setPackDrawerOpen((prev) => !prev)}
                >
                  {packDrawerOpen ? 'Close pack I/O' : 'Import / Export Pack'}
                </button>
              </div>

              <div className="plugins-toolbar-row">
                <input
                  type="search"
                  className="plugins-input"
                  dir="auto"
                  aria-label="Search Personal Library"
                  placeholder="Search English or فارسی (e.g. تیزر‌معرفی, film grain, LUT)…"
                  value={libraryQuery}
                  onChange={(event: ChangeEvent<HTMLInputElement>) =>
                    setLibraryQuery(event.currentTarget.value)
                  }
                />
              </div>

              <div className="plugins-category-bar" role="group" aria-label="Library categories">
                <button
                  type="button"
                  className="plugins-category-chip"
                  data-library-category="all"
                  aria-pressed={libraryCategory === 'all'}
                  onClick={() => setLibraryCategory('all')}
                >
                  All
                </button>
                {PERSONAL_LIBRARY_CATEGORY_DESCRIPTORS.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    className="plugins-category-chip"
                    data-library-category={cat.id}
                    aria-pressed={libraryCategory === cat.id}
                    onClick={() => setLibraryCategory(cat.id)}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>

              {packDrawerOpen && (
                <div className="plugins-row-details">
                  <label htmlFor="joy-personal-pack-input">
                    Local Personal Library Pack JSON (SHA-256 provenance checked):
                  </label>
                  <textarea
                    id="joy-personal-pack-input"
                    className="plugins-textarea"
                    aria-label="Personal library pack JSON"
                    value={packJsonInput}
                    onChange={(event: ChangeEvent<HTMLTextAreaElement>) =>
                      setPackJsonInput(event.currentTarget.value)
                    }
                    placeholder="Paste exported PersonalLibraryPackV1 JSON..."
                  />
                  {packStatusMessage !== null && (
                    <p role="status" className="plugins-diagnostic-banner is-status">
                      {packStatusMessage}
                    </p>
                  )}
                  <div className="plugins-toolbar-row">
                    <button
                      type="button"
                      className="plugins-btn is-primary"
                      onClick={handleImportPack}
                    >
                      Import verified pack
                    </button>
                    <button type="button" className="plugins-btn" onClick={handleExportPack}>
                      Export installed pack
                    </button>
                  </div>
                </div>
              )}

              {libraryItems.length === 0 ? (
                <div className="plugins-fallback-card" role="status">
                  No local personal library items match your search.
                </div>
              ) : (
                <ul className="plugins-library-list">
                  {libraryItems.map((item) => (
                    <li
                      key={item.id}
                      className="plugins-library-item"
                      data-library-item-id={item.id}
                    >
                      <div className="plugins-library-item-top">
                        <div className="plugins-library-item-titles">
                          <strong className="plugins-bilingual-text" dir="auto">
                            {item.title}
                            {item.titleFa !== undefined ? ` · ${item.titleFa}` : ''}
                          </strong>
                          <span className="plugins-bilingual-text" dir="auto">
                            {item.descriptionFa ?? item.description}
                          </span>
                        </div>
                        <div className="plugins-toolbar-row">
                          <button
                            type="button"
                            className="plugins-btn"
                            aria-label={`Preview ${item.title}`}
                            onClick={() =>
                              setPreviewItemId((curr) => (curr === item.id ? null : item.id))
                            }
                          >
                            {previewItemId === item.id ? 'Hide preview' : 'Preview'}
                          </button>
                          {item.installed ? (
                            <button
                              type="button"
                              className="plugins-btn is-danger"
                              aria-label={`Uninstall ${item.title}`}
                              onClick={() => {
                                pluginHost.uninstallLibraryItem(item.id);
                                onChange();
                              }}
                            >
                              Uninstall
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="plugins-btn is-primary"
                              aria-label={`Install ${item.title}`}
                              onClick={() => {
                                pluginHost.installLibraryItem(item.id);
                                onChange();
                              }}
                            >
                              Install
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="plugins-meta-line">
                        <span className="plugins-pill">{item.category}</span>
                        <span className={`plugins-pill ${item.installed ? 'is-ok' : ''}`}>
                          {item.installed ? 'installed' : 'catalog'}
                        </span>
                        <span className="plugins-pill">
                          {item.attribution.author} · {item.attribution.license}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}

              {previewResult !== undefined && (
                <div className="plugins-row-details" role="region" aria-label="Asset preview">
                  <strong className="plugins-bilingual-text" dir="auto">
                    Preview: {previewResult.item.title}
                    {previewResult.item.titleFa !== undefined
                      ? ` (${previewResult.item.titleFa})`
                      : ''}
                  </strong>
                  <span className="plugins-bilingual-text" dir="auto">
                    {previewResult.preview.summary}
                    {previewResult.preview.summaryFa !== undefined
                      ? ` · ${previewResult.preview.summaryFa}`
                      : ''}
                  </span>
                  {previewResult.preview.swatchHex !== undefined && (
                    <div className="plugins-swatch-row" aria-label="Color preview swatches">
                      {previewResult.preview.swatchHex.map((hex) => (
                        <span
                          key={hex}
                          className="plugins-swatch"
                          style={{ background: hex }}
                          title={hex}
                        />
                      ))}
                    </div>
                  )}
                  <div className="plugins-meta-line">
                    <span className="plugins-pill">
                      Attribution: {previewResult.attribution.author} (
                      {previewResult.attribution.license})
                    </span>
                    <span className="plugins-pill">
                      SHA-256: {previewResult.sha256.slice(0, 16)}
                    </span>
                  </div>
                </div>
              )}
            </section>

            <section className="plugins-card" aria-label="Curated Examples Remix">
              <h4 className="plugins-card-title">Curated Examples &amp; Project Remix</h4>
              <ul className="plugins-library-list">
                {curatedExamples.map((example) => (
                  <li key={example.id} className="plugins-library-item">
                    <div className="plugins-library-item-top">
                      <div className="plugins-library-item-titles">
                        <strong className="plugins-bilingual-text" dir="auto">
                          {example.title}
                          {example.titleFa !== undefined ? ` · ${example.titleFa}` : ''}
                        </strong>
                        <span className="plugins-bilingual-text" dir="auto">
                          {example.descriptionFa ?? example.description}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="plugins-btn is-primary"
                        aria-label={`Remix ${example.title}`}
                        onClick={() => {
                          pluginHost.remixCuratedExample(example.id);
                          onChange();
                        }}
                      >
                        Remix into New Project
                      </button>
                    </div>
                    <div className="plugins-meta-line">
                      <span className="plugins-pill">
                        Credits: {example.attribution.author} · {example.attribution.license}
                      </span>
                      <span className="plugins-pill">
                        Source SHA-256: {example.sourceSha256.slice(0, 12)}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>

              {remixedProjects.length > 0 && (
                <div className="plugins-row-details" role="region" aria-label="Remixed projects">
                  <strong>Remixed Projects ({remixedProjects.length})</strong>
                  {remixedProjects.map((remix) => {
                    const draft = remixTitleDrafts[remix.projectId] ?? remix.title;
                    return (
                      <div key={remix.projectId} className="plugins-library-item">
                        <div className="plugins-meta-line">
                          <span className="plugins-pill is-ok">Project ID: {remix.projectId}</span>
                          <span className="plugins-pill">
                            Credits: {remix.credits.author} ({remix.credits.license})
                          </span>
                        </div>
                        <div className="plugins-toolbar-row">
                          <input
                            type="text"
                            className="plugins-input"
                            dir="auto"
                            aria-label={`Title for remix ${remix.projectId}`}
                            value={draft}
                            onChange={(event: ChangeEvent<HTMLInputElement>) => {
                              const next = event.currentTarget.value;
                              setRemixTitleDrafts((prev) => ({ ...prev, [remix.projectId]: next }));
                            }}
                          />
                          <button
                            type="button"
                            className="plugins-btn"
                            aria-label={`Save remix ${remix.projectId}`}
                            onClick={() => {
                              pluginHost.updateRemixedProject(remix.projectId, { title: draft });
                              onChange();
                            }}
                          >
                            Save edit
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </PanelShell>
  );
}
