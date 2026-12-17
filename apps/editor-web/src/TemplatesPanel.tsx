import {
  useState,
  useMemo,
  useCallback,
  useRef,
  useEffect,
  useId,
  type ComponentType,
} from 'react';
import { confirmDialogRemember } from './app-dialogs.js';
import { loadEditorUiPreferences, updateEditorUiPreferences } from './ui-preferences.js';
import { PanelShell } from './PanelShell.js';
import { panelTabIconUrl } from './panel-tab-icons.js';
import {
  EnhanceIcon,
  LibraryIcon,
  LowerThirdIcon,
  SocialIcon,
  TextTabIcon,
  ToolsIcon,
  UserIcon,
} from './icons.js';
import { CONTENT_TEMPLATES, contentTemplateById } from './content-template-catalog.js';
import { listTemplates, type TemplateCatalogEntry } from './template-catalog.js';
import type { BrowserKeyValueStore } from '@joy-media/project-persistence';
import { LibraryCard } from './LibraryCard.js';
import { LibraryRail, libraryTabPanelProps, type LibraryRailItem } from './LibraryRail.js';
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
  /** Supplied from the root project-writer gate. */
  readonly storage: BrowserKeyValueStore;
  /** 1B-08: Direct one-click insertion without blocking confirmation dialog. */
  readonly directInsert?: boolean;
}

type TemplateView =
  | 'library'
  | 'mine'
  | 'Titles'
  | 'Lower Thirds'
  | 'Utility'
  | 'Effects'
  | 'Social';

const SIDEBAR_VIEWS: readonly {
  readonly id: TemplateView;
  readonly label: string;
  readonly icon: ComponentType;
}[] = [
  { id: 'library', label: 'Library', icon: LibraryIcon },
  { id: 'mine', label: 'My Templates', icon: UserIcon },
  { id: 'Titles', label: 'Titles', icon: TextTabIcon },
  { id: 'Lower Thirds', label: 'Lower Thirds', icon: LowerThirdIcon },
  { id: 'Social', label: 'Social', icon: SocialIcon },
  { id: 'Utility', label: 'Utility', icon: ToolsIcon },
  { id: 'Effects', label: 'Effects', icon: EnhanceIcon },
];

/** The preference key (in `disclosures`) that skips the "add this template?" question. */
export const SKIP_TEMPLATE_APPLY_CONFIRM_KEY = 'templates.skipApplyConfirm';

export function TemplatesPanel({
  onApplyTemplate,
  showToast,
  storage,
  directInsert = false,
}: TemplatesPanelProps) {
  const railPanelId = useId();
  const [view, setView] = useState<TemplateView>('library');
  const catalogStorage = storage;

  // Adding a template puts new elements on the timeline: ask first unless directInsert or "Don't ask next time".
  const confirmApply = useCallback(
    async (label: string): Promise<boolean> => {
      if (
        directInsert ||
        loadEditorUiPreferences(storage).disclosures[SKIP_TEMPLATE_APPLY_CONFIRM_KEY] === true
      ) {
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
    [directInsert, storage],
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

  const builtInTemplates = CONTENT_TEMPLATES.map((template) => ({ template, isMine: false }));
  const savedTemplates = listTemplates(catalogStorage).map((template) => ({
    template,
    isMine: true,
  }));
  const filteredTemplates =
    view === 'library'
      ? builtInTemplates
      : view === 'mine'
        ? savedTemplates
        : builtInTemplates.filter(({ template }) => template.category === view);

  const railItems: readonly LibraryRailItem[] = SIDEBAR_VIEWS.filter(
    (item) => item.id !== 'mine' || savedTemplates.length > 0,
  ).map((item) => {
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
        {filteredTemplates.map(({ template, isMine }) => {
          const apply = () => {
            if (isMine) void handleApplyCatalogTemplate(template as TemplateCatalogEntry);
            else void handleApplyLibraryTemplate(template.id);
          };
          return (
            <LibraryCard
              key={template.id}
              id={template.id}
              name={template.label}
              description={template.description ?? template.category}
              preview={<TemplatePreviewThumb template={template} />}
              isFavorite={false}
              onToggleFavorite={() => undefined}
              onAdd={apply}
              hideActions={true}
              onClick={apply}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  apply();
                }
              }}
              className="template-card"
              title={`${template.label} — Click to add to timeline`}
            />
          );
        })}
      </div>
    );
  }, [filteredTemplates, view, handleApplyLibraryTemplate, handleApplyCatalogTemplate]);

  return (
    <PanelShell
      title="Templates"
      iconUrl={panelTabIconUrl('templates')}
      className="templates-panel library-panel"
    >
      <div className="templates-content library-browser" data-templates-panel="true">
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
