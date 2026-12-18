import { useMemo, useRef, useState } from 'react';
import {
  REVIEWED_SKILL_PLUGIN_CATALOG,
  parseSkillFile,
  type ReviewedSkillPluginCatalogEntry,
} from '@joy-media/plugin-sdk/browser';
import { useModalKeys } from './AppDialogs.js';
import { ChevronDownIcon, CloseIcon } from './icons.js';
import type { EditorPluginHost } from './plugin-host.js';
import './ExtensionsCatalogModal.css';

export interface ExtensionsCatalogModalProps {
  readonly open: boolean;
  readonly pluginHost: EditorPluginHost;
  readonly onClose: () => void;
  readonly onChange: () => void;
}

export function ExtensionsCatalogModal({
  open,
  pluginHost,
  onClose,
  onChange,
}: ExtensionsCatalogModalProps) {
  const [query, setQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useModalKeys({
    active: open,
    dialogRef,
    initialFocusRef: closeRef,
    onCancel: onClose,
  });

  const installedById = new Map<string, 'enabled' | 'disabled' | 'safe-disabled'>();
  if (open) {
    for (const insp of pluginHost.inspectPlugins()) {
      installedById.set(insp.manifest.id, insp.state);
    }
  }

  const filteredEntries = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return REVIEWED_SKILL_PLUGIN_CATALOG;
    return REVIEWED_SKILL_PLUGIN_CATALOG.filter((entry) => {
      const haystack = [
        entry.manifest.id,
        entry.manifest.name,
        entry.summary,
        entry.manifest.contributes.agentAbout ?? '',
        ...entry.bundledSkills.map((s) => {
          const parsed = parseSkillFile(s.skillMd);
          return `${parsed.fields['name'] ?? s.path} ${parsed.fields['description'] ?? ''}`;
        }),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(needle);
    });
  }, [query]);

  if (!open) return null;

  const safeMode = pluginHost.isSafeMode();

  const handleInstall = (entry: ReviewedSkillPluginCatalogEntry) => {
    setFeedback(null);
    const result = pluginHost.installLocalPlugin(entry.manifest, {
      grants: entry.manifest.permissions,
    });
    if (!result.ok) {
      setFeedback(result.safeDisableReason ?? (result.issues ?? ['Install failed']).join(' '));
    } else {
      setFeedback(`Installed ${entry.manifest.name}.`);
      onChange();
    }
  };

  return (
    <div
      className="joy-ext-catalog-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="joy-ext-catalog-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Extensions and Agent Skills Catalog"
        data-testid="extensions-catalog-modal"
      >
        <div className="joy-ext-catalog-header">
          <div className="joy-ext-catalog-heading">
            <h3>Extensions &amp; Agent Skills</h3>
            <span>
              Offline reviewed packs. Enabled skills automatically appear in Joy Code &amp; ACP
              harnesses.
            </span>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="icon-button"
            aria-label="Close extensions catalog"
            title="Close extensions catalog"
            onClick={onClose}
          >
            <CloseIcon />
          </button>
        </div>

        <div className="joy-ext-catalog-search-row">
          <input
            type="search"
            className="joy-ext-catalog-search"
            aria-label="Search extensions and skills"
            placeholder="Search reviewed extensions & skills…"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
        </div>

        {safeMode && (
          <p className="joy-ext-catalog-notice" role="status">
            Safe mode is active — all plugin skills are hidden from agents until Safe mode is turned
            off.
          </p>
        )}

        {feedback !== null && (
          <p className="joy-ext-catalog-notice" role="status">
            {feedback}
          </p>
        )}

        <div className="joy-ext-catalog-list">
          {filteredEntries.map((entry) => {
            const id = entry.manifest.id;
            const state = installedById.get(id);
            const isOpen = expandedId === id;
            return (
              <div
                key={id}
                className={`joy-ext-catalog-item${isOpen ? ' is-open' : ''}`}
                data-catalog-plugin-id={id}
              >
                <div className="joy-ext-catalog-item-header">
                  <button
                    type="button"
                    className="joy-ext-catalog-trigger"
                    aria-expanded={isOpen}
                    onClick={() => setExpandedId(isOpen ? null : id)}
                  >
                    <span className="joy-ext-catalog-title">{entry.manifest.name}</span>
                    <span className="joy-ext-catalog-meta">
                      {entry.bundledSkills.length} skill
                      {entry.bundledSkills.length === 1 ? '' : 's'}
                    </span>
                    <span className="joy-ext-catalog-chevron">
                      <ChevronDownIcon />
                    </span>
                  </button>

                  <div className="joy-ext-catalog-actions">
                    {state === undefined ? (
                      <button
                        type="button"
                        className="button-secondary joy-ext-catalog-btn"
                        disabled={safeMode}
                        onClick={() => handleInstall(entry)}
                      >
                        Install
                      </button>
                    ) : state === 'enabled' ? (
                      <button
                        type="button"
                        className="button-secondary joy-ext-catalog-btn"
                        onClick={() => {
                          pluginHost.disable(id);
                          setFeedback(`Disabled ${entry.manifest.name}.`);
                          onChange();
                        }}
                      >
                        Disable
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="button-secondary joy-ext-catalog-btn"
                        disabled={safeMode || state === 'safe-disabled'}
                        onClick={() => {
                          pluginHost.enable(id);
                          setFeedback(`Enabled ${entry.manifest.name}.`);
                          onChange();
                        }}
                      >
                        Enable
                      </button>
                    )}
                  </div>
                </div>

                {isOpen && (
                  <div className="joy-ext-catalog-body">
                    <p className="joy-ext-catalog-summary">{entry.summary}</p>
                    {entry.manifest.contributes.agentAbout !== undefined && (
                      <p className="joy-ext-catalog-about">
                        <strong>Agent capability:</strong> {entry.manifest.contributes.agentAbout}
                      </p>
                    )}
                    <ul className="joy-ext-catalog-skills">
                      {entry.bundledSkills.map((skill) => {
                        const parsed = parseSkillFile(skill.skillMd);
                        return (
                          <li key={skill.path}>
                            <code>{parsed.fields['name'] ?? skill.path}</code> —{' '}
                            {parsed.fields['description'] ?? ''}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
