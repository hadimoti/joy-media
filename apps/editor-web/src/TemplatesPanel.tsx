import {
  useState,
  useMemo,
  useCallback,
  useRef,
  useEffect,
  useId,
  type ComponentType,
} from 'react';
import { confirmDialog, confirmDialogRemember, promptDialog } from './app-dialogs.js';
import { loadEditorUiPreferences, updateEditorUiPreferences } from './ui-preferences.js';
import { PanelShell } from './PanelShell.js';
import { panelTabIconUrl } from './panel-tab-icons.js';
import {
  EnhanceIcon,
  LibraryIcon,
  LowerThirdIcon,
  SocialIcon,
  StarIcon,
  TextTabIcon,
  ToolsIcon,
  UserIcon,
} from './icons.js';
import { CONTENT_TEMPLATES, contentTemplateById } from './content-template-catalog.js';
import { listTemplates, type TemplateCatalogEntry } from './template-catalog.js';
import type { BrowserKeyValueStore } from '@joy-media/project-persistence';
import { authorTemplateCopy, deleteTemplateWithConfirmation } from './template-catalog-ui.js';
import { TemplateCatalogCardActions } from './TemplateCatalogCardActions.js';
import { LibraryCard } from './LibraryCard.js';
import { LibraryRail, libraryTabPanelProps, type LibraryRailItem } from './LibraryRail.js';
import { readTemplateFavorites, toggleTemplateFavorite } from './template-favorites.js';
import type {
  SeededContentTemplate,
  ContentTemplateV1,
  FirstPartySceneId,
} from './content-template-types.js';
import {
  TEMPLATE_THUMB_CACHE_VERSION,
  TEMPLATE_THUMB_HEIGHT,
  TEMPLATE_THUMB_WIDTH,
  focusCardTransform,
  getFirstPartySceneThumbUrl,
} from './html-scene-thumbs.js';
import {
  createScenePreviewHost,
  defaultVariablesForScene,
  type ScenePreviewHost,
} from '@joy-media/html-scene-runtime/browser';
import {
  findFirstPartyScene,
  type FirstPartyScenePackage,
} from '@joy-media/html-scene-runtime/first-party';
import './library-panels.css';

interface TemplatesPanelProps {
  readonly onApplyTemplate: (seeded: SeededContentTemplate) => void;
  readonly showToast: (message: string, kind: 'info' | 'success' | 'error') => void;
  /** Supplied by LibraryPanel from the root project-writer gate. */
  readonly storage: BrowserKeyValueStore;
}

type TemplateView =
  'library' | 'mine' | 'favorites' | 'Titles' | 'Lower Thirds' | 'Utility' | 'Effects' | 'Social';

const SIDEBAR_VIEWS: readonly {
  readonly id: TemplateView;
  readonly label: string;
  readonly icon: ComponentType;
}[] = [
  { id: 'library', label: 'Library', icon: LibraryIcon },
  { id: 'mine', label: 'My Templates', icon: UserIcon },
  { id: 'favorites', label: 'Favorites', icon: StarIcon },
  { id: 'Titles', label: 'Titles', icon: TextTabIcon },
  { id: 'Lower Thirds', label: 'Lower Thirds', icon: LowerThirdIcon },
  { id: 'Social', label: 'Social', icon: SocialIcon },
  { id: 'Utility', label: 'Utility', icon: ToolsIcon },
  { id: 'Effects', label: 'Effects', icon: EnhanceIcon },
];

/** The preference key (in `disclosures`) that skips the "add this template?" question. */
export const SKIP_TEMPLATE_APPLY_CONFIRM_KEY = 'templates.skipApplyConfirm';

export function TemplatesPanel({ onApplyTemplate, showToast, storage }: TemplatesPanelProps) {
  const railPanelId = useId();
  const [view, setView] = useState<TemplateView>('library');
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [query, setQuery] = useState('');
  const [favorites, setFavorites] = useState<Set<string>>(() => readTemplateFavorites(storage));
  const catalogStorage = storage;

  useEffect(() => {
    setFavorites(readTemplateFavorites(catalogStorage));
  }, [catalogStorage]);

  // Adding a template puts new elements on the timeline: ask first, unless the owner ticked "Don't ask next time".
  const confirmApply = useCallback(
    async (label: string): Promise<boolean> => {
      if (loadEditorUiPreferences(storage).disclosures[SKIP_TEMPLATE_APPLY_CONFIRM_KEY] === true) {
        return true;
      }
      const answer = await confirmDialogRemember({
        message: `Add "${label}" to the timeline?`,
        confirmLabel: 'Add',
        rememberLabel: "Don't ask next time",
      });
      if (answer.confirmed && answer.remember) {
        updateEditorUiPreferences(storage, (current) => ({
          ...current,
          disclosures: { ...current.disclosures, [SKIP_TEMPLATE_APPLY_CONFIRM_KEY]: true },
        }));
      }
      return answer.confirmed;
    },
    [storage],
  );

  const handleApplyLibraryTemplate = useCallback(
    async (templateId: string) => {
      const template = contentTemplateById(templateId);
      if (template === undefined) return;
      if (!(await confirmApply(template.label))) return;
      const seed = Date.now().toString(36).slice(-5);
      onApplyTemplate({ template, seed, scopeLabel: template.category });
      showToast(`Template "${template.label}" applied`, 'success');
    },
    [confirmApply, onApplyTemplate, showToast],
  );

  const handleApplyCatalogTemplate = useCallback(
    async (entry: TemplateCatalogEntry) => {
      if (!(await confirmApply(entry.label))) return;
      const seed = Date.now().toString(36).slice(-5);
      const template = {
        id: entry.id,
        label: entry.label,
        description: entry.description,
        category: entry.category,
        actions: entry.actions as unknown as Parameters<
          typeof onApplyTemplate
        >[0]['template']['actions'],
      };
      onApplyTemplate({ template, seed, scopeLabel: entry.category });
      showToast(`Template "${entry.label}" applied`, 'success');
    },
    [confirmApply, onApplyTemplate, showToast],
  );

  const handleDeleteTemplate = useCallback(
    async (entry: TemplateCatalogEntry) => {
      const confirmed = await deleteTemplateWithConfirmation(catalogStorage, entry, (message) =>
        confirmDialog({ message, confirmLabel: 'Delete', tone: 'danger' }),
      );
      if (!confirmed) return;
      setCatalogRevision((revision) => revision + 1);
      showToast('Template deleted', 'info');
    },
    [catalogStorage, showToast],
  );

  const handleAuthorTemplate = useCallback(
    async (template: ContentTemplateV1) => {
      const requestedName = await promptDialog({
        message: `Save “${template.label}” to My Templates`,
        defaultValue: `${template.label} Copy`,
        confirmLabel: 'Save',
      });
      if (requestedName === null) return;
      try {
        const entry = authorTemplateCopy(catalogStorage, template, requestedName);
        setCatalogRevision((revision) => revision + 1);
        setView('mine');
        showToast(`Template "${entry.label}" saved`, 'success');
      } catch (error) {
        showToast(error instanceof Error ? error.message : 'Could not save template', 'error');
      }
    },
    [catalogStorage, showToast],
  );

  void catalogRevision;
  const builtInTemplates = CONTENT_TEMPLATES.map((template) => ({ template, isMine: false }));
  const savedTemplates = listTemplates(catalogStorage).map((template) => ({
    template,
    isMine: true,
  }));
  const allTemplates = [...builtInTemplates, ...savedTemplates];
  const needle = query.trim().toLowerCase();
  const inView =
    view === 'favorites'
      ? allTemplates.filter(({ template }) => favorites.has(template.id))
      : needle.length > 0
        ? allTemplates
        : view === 'library'
          ? builtInTemplates
          : view === 'mine'
            ? savedTemplates
            : builtInTemplates.filter(({ template }) => template.category === view);
  const filteredTemplates = inView.filter(({ template }) =>
    needle.length === 0
      ? true
      : [template.id, template.label, template.description, template.category].some((value) =>
          value.toLowerCase().includes(needle),
        ),
  );

  const toggleFavorite = useCallback(
    (templateId: string) => {
      setFavorites((current) => toggleTemplateFavorite(catalogStorage, current, templateId));
    },
    [catalogStorage],
  );

  const railItems: readonly LibraryRailItem[] = SIDEBAR_VIEWS.map((item) => {
    const ViewIcon = item.icon;
    return { id: item.id, label: item.label, icon: <ViewIcon /> };
  });

  const body = useMemo(() => {
    if (filteredTemplates.length === 0) {
      return (
        <p className="empty-hint">
          {view === 'mine' ? 'No saved templates yet.' : 'No templates found.'}
        </p>
      );
    }
    return (
      <div className="templates-grid library-card-grid">
        {filteredTemplates.map(({ template, isMine }) => (
          <LibraryCard
            key={template.id}
            id={template.id}
            name={template.label}
            description={template.description ?? template.category}
            preview={<TemplatePreviewThumb template={template} />}
            isFavorite={favorites.has(template.id)}
            onToggleFavorite={() => toggleFavorite(template.id)}
            onAdd={() => {
              if (isMine) void handleApplyCatalogTemplate(template as TemplateCatalogEntry);
              else void handleApplyLibraryTemplate(template.id);
            }}
            addAriaLabel={`Add ${template.label}`}
            className="template-card"
            title={template.description}
            badges={
              <span className="library-card-badge library-card-category-badge">
                {template.category}
              </span>
            }
            extraActions={
              <TemplateCatalogCardActions
                label={template.label}
                isMine={isMine}
                hideApply={true}
                onApply={() => undefined}
                onSave={() => handleAuthorTemplate(template as ContentTemplateV1)}
                onDelete={() => handleDeleteTemplate(template as TemplateCatalogEntry)}
              />
            }
          />
        ))}
      </div>
    );
  }, [
    filteredTemplates,
    view,
    favorites,
    toggleFavorite,
    handleApplyLibraryTemplate,
    handleApplyCatalogTemplate,
    handleDeleteTemplate,
    handleAuthorTemplate,
  ]);

  return (
    <PanelShell
      title="Templates"
      iconUrl={panelTabIconUrl('templates')}
      className="templates-panel library-panel"
      search={{ value: query, onChange: setQuery, placeholder: 'Search templates…' }}
    >
      <div className="templates-content library-browser">
        <LibraryRail
          label="Template categories"
          panelId={railPanelId}
          selectedId={view}
          onSelect={(id) => setView(id as TemplateView)}
          items={railItems}
        />
        <div
          className="templates-main library-browser-main"
          {...libraryTabPanelProps(railPanelId, view)}
        >
          {body}
        </div>
      </div>
    </PanelShell>
  );
}

/**
 * Canonical 16:9 template card thumbnail height (`320×180`, versioned 16:9 capture).
 */
export const TEMPLATE_THUMB_PX = TEMPLATE_THUMB_HEIGHT;

export function TemplatePreviewThumb({
  template,
}: {
  readonly template: ContentTemplateV1 | TemplateCatalogEntry;
}) {
  const firstSceneId =
    'actions' in template
      ? (
          template.actions.find((a) => a.kind === 'html-scene') as
            { readonly kind: 'html-scene'; readonly sceneId: FirstPartySceneId } | undefined
        )?.sceneId
      : undefined;
  const scene: FirstPartyScenePackage | undefined = firstSceneId
    ? findFirstPartyScene(firstSceneId)
    : undefined;
  const [thumb, setThumb] = useState<
    { readonly sceneId: FirstPartySceneId; readonly url: string } | undefined
  >(undefined);
  const requestSeqRef = useRef(0);
  const [hovering, setHovering] = useState(false);
  const mountRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<ScenePreviewHost | undefined>(undefined);
  const rafRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    const requestSeq = ++requestSeqRef.current;
    if (!firstSceneId) {
      setThumb(undefined);
      return;
    }
    setThumb((current) => (current?.sceneId === firstSceneId ? current : undefined));
    let cancelled = false;
    void getFirstPartySceneThumbUrl(firstSceneId, TEMPLATE_THUMB_PX).then((next) => {
      if (cancelled || requestSeqRef.current !== requestSeq) return;
      setThumb(next === undefined ? undefined : { sceneId: firstSceneId, url: next });
    });
    return () => {
      cancelled = true;
    };
  }, [firstSceneId]);

  useEffect(() => {
    if (!hovering || !scene || !mountRef.current) return;
    const mount = mountRef.current;
    let cancelled = false;
    const variables = defaultVariablesForScene(scene.id);
    const durationUs = scene.manifest.durationUs;
    const viewport = scene.manifest.viewport;

    const host = createScenePreviewHost({
      instanceId: `template-live-${scene.id}-${Date.now()}`,
      scene,
      parent: mount,
      placement: 'inline',
    });
    host.iframe.style.width = `${viewport.width}px`;
    host.iframe.style.height = `${viewport.height}px`;
    host.iframe.style.transformOrigin = '0 0';
    host.iframe.style.border = 'none';
    host.iframe.style.pointerEvents = 'none';
    host.iframe.setAttribute('tabindex', '-1');
    host.iframe.setAttribute('aria-hidden', 'true');

    const applyHoverFraming = () => {
      const rect = mount.getBoundingClientRect();
      const tileW = rect.width > 1 ? rect.width : TEMPLATE_THUMB_WIDTH;
      const tileH = rect.height > 1 ? rect.height : TEMPLATE_THUMB_HEIGHT;
      const { scale, tx, ty } = focusCardTransform(
        viewport.width,
        viewport.height,
        tileW,
        tileH,
        scene.previewFocus,
      );
      host.iframe.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    };
    applyHoverFraming();

    const resizeObserver =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(applyHoverFraming);
    resizeObserver?.observe(mount);

    let start = performance.now();
    const loop = () => {
      if (cancelled) return;
      const elapsed = performance.now() - start;
      const t = (elapsed % 3200) / 3200;
      const timeUs = Math.floor(t * durationUs);
      host.update(timeUs, variables);
      rafRef.current = requestAnimationFrame(loop);
    };

    void host.ready.then(
      () => {
        if (cancelled) {
          host.destroy();
          return;
        }
        hostRef.current = host;
        start = performance.now();
        rafRef.current = requestAnimationFrame(loop);
      },
      () => {
        // The effect cleanup destroys the host, which rejects `ready`. That is
        // an expected teardown, so swallow it here rather than let the derived
        // promise surface as an unhandled rejection.
      },
    );

    return () => {
      cancelled = true;
      resizeObserver?.disconnect();
      if (rafRef.current !== undefined) cancelAnimationFrame(rafRef.current);
      host.destroy();
      hostRef.current = undefined;
    };
  }, [hovering, scene]);

  const showLive = hovering && scene !== undefined;
  const activeUrl =
    firstSceneId !== undefined && thumb?.sceneId === firstSceneId ? thumb.url : undefined;

  return (
    <div
      className="template-card-preview"
      data-thumb-version={TEMPLATE_THUMB_CACHE_VERSION}
      data-thumb-scene-id={firstSceneId}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
    >
      {showLive ? (
        <div
          ref={mountRef}
          className="template-card-preview-live"
          style={{
            position: 'relative',
            width: '100%',
            height: '100%',
            overflow: 'hidden',
            background: '#141416',
          }}
        />
      ) : activeUrl !== undefined ? (
        <img
          src={activeUrl}
          alt=""
          draggable={false}
          width={TEMPLATE_THUMB_WIDTH}
          height={TEMPLATE_THUMB_HEIGHT}
          className="template-card-preview-img"
        />
      ) : null}
    </div>
  );
}
