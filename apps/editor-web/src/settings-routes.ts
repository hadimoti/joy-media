import type { LocalRuntimeId } from './local-runtime-registry.js';

/**
 * The five canonical sections of the unified Settings host (`7C-01`).
 * Consolidates AI Models/Providers, Agent Safety/Harness, Media/Stock APIs,
 * Local Models & Runtimes, and Diagnostics behind one route & draft authority.
 */
export const UNIFIED_SETTINGS_SECTIONS = [
  'ai-models',
  'agent-safety',
  'media-stock',
  'local-runtimes',
  'diagnostics',
] as const;

export type UnifiedSettingsSectionId = (typeof UNIFIED_SETTINGS_SECTIONS)[number];

/** All historical and new entry points that open unified Settings while preserving intent. */
export type SettingsEntryPoint =
  | 'header-settings'
  | 'file-settings'
  | 'keyboard-shortcut'
  | 'agent-settings'
  | 'agent-models'
  | 'composer-model-settings'
  | 'agent-safety'
  | 'agent-execution'
  | 'agent-permissions'
  | 'agent-live-preview'
  | 'library-gear'
  | 'asset-library-folders'
  | 'asset-library-stock'
  | 'stock-setup'
  | 'local-runtimes'
  | 'runtime-whisper'
  | 'runtime-voices'
  | 'runtime-audio-enhance'
  | 'runtime-upscale'
  | 'runtime-mask'
  | 'diagnostics'
  | 'media-support-check';

export interface ResolvedSettingsRoute {
  readonly entry: SettingsEntryPoint;
  readonly section: UnifiedSettingsSectionId;
  readonly subSection?:
    | 'slots'
    | 'connections'
    | 'execution'
    | 'permissions'
    | 'live-preview'
    | 'folders'
    | 'stock'
    | 'media-check'
    | undefined;
  readonly runtimeId?: LocalRuntimeId | undefined;
  readonly pendingTaskIntent?: string | undefined;
  /** Accessible landmark label of the target section for focus landing and screen readers. */
  readonly accessibleSectionLabel: string;
}

const SECTION_LABELS: Readonly<Record<UnifiedSettingsSectionId, string>> = Object.freeze({
  'ai-models': 'AI Models & Providers',
  'agent-safety': 'Agent Safety & Harness',
  'media-stock': 'Media & Stock APIs',
  'local-runtimes': 'Local Models & Runtimes',
  diagnostics: 'Diagnostics & Media Check',
});

export function unifiedSettingsSectionLabel(section: UnifiedSettingsSectionId): string {
  return SECTION_LABELS[section];
}

/**
 * Resolves any legacy or new Settings entry point into its unified destination
 * section, sub-section anchor, optional runtime target, and preserved task intent.
 */
export function resolveSettingsEntryRoute(
  entry: SettingsEntryPoint,
  options?: { readonly pendingTaskIntent?: string | undefined },
): ResolvedSettingsRoute {
  const pendingTaskIntent =
    typeof options?.pendingTaskIntent === 'string' && options.pendingTaskIntent.trim().length > 0
      ? options.pendingTaskIntent.trim()
      : undefined;

  const base = (
    section: UnifiedSettingsSectionId,
    extra?: {
      readonly subSection?: ResolvedSettingsRoute['subSection'];
      readonly runtimeId?: LocalRuntimeId;
    },
  ): ResolvedSettingsRoute =>
    Object.freeze({
      entry,
      section,
      ...(extra?.subSection === undefined ? {} : { subSection: extra.subSection }),
      ...(extra?.runtimeId === undefined ? {} : { runtimeId: extra.runtimeId }),
      ...(pendingTaskIntent === undefined ? {} : { pendingTaskIntent }),
      accessibleSectionLabel: SECTION_LABELS[section],
    });

  switch (entry) {
    case 'header-settings':
    case 'file-settings':
    case 'keyboard-shortcut':
    case 'agent-settings':
    case 'agent-models':
    case 'composer-model-settings':
      return base('ai-models', { subSection: 'slots' });
    case 'agent-safety':
    case 'agent-execution':
      return base('agent-safety', { subSection: 'execution' });
    case 'agent-permissions':
      return base('agent-safety', { subSection: 'permissions' });
    case 'agent-live-preview':
      return base('agent-safety', { subSection: 'live-preview' });
    case 'library-gear':
    case 'asset-library-folders':
      return base('media-stock', { subSection: 'folders' });
    case 'asset-library-stock':
    case 'stock-setup':
      return base('media-stock', { subSection: 'stock' });
    case 'local-runtimes':
      return base('local-runtimes');
    case 'runtime-whisper':
      return base('local-runtimes', { runtimeId: 'whisper' });
    case 'runtime-voices':
      return base('local-runtimes', { runtimeId: 'voices' });
    case 'runtime-audio-enhance':
      return base('local-runtimes', { runtimeId: 'audio-enhance' });
    case 'runtime-upscale':
      return base('local-runtimes', { runtimeId: 'video-upscale' });
    case 'runtime-mask':
      return base('local-runtimes', { runtimeId: 'mask-track' });
    case 'diagnostics':
    case 'media-support-check':
      return base('diagnostics', { subSection: 'media-check' });
  }
}

export interface UnifiedSettingsDraftValues {
  /** Safe public preferences only; private API keys & OAuth tokens stay in desktop vault authority. */
  readonly aiModels: Readonly<Record<string, unknown>>;
  readonly agentSafety: Readonly<Record<string, unknown>>;
  readonly mediaStock: Readonly<Record<string, unknown>>;
  readonly localRuntimes: Readonly<Record<string, unknown>>;
  readonly diagnostics: Readonly<Record<string, unknown>>;
}

export type UnifiedSettingsDraftSectionKey = keyof UnifiedSettingsDraftValues;

const SECTION_TO_DRAFT_KEY: Readonly<
  Record<UnifiedSettingsSectionId, UnifiedSettingsDraftSectionKey>
> = Object.freeze({
  'ai-models': 'aiModels',
  'agent-safety': 'agentSafety',
  'media-stock': 'mediaStock',
  'local-runtimes': 'localRuntimes',
  diagnostics: 'diagnostics',
});

/** Keys that must never enter renderer draft snapshots (secrets remain in secure vault authority). */
const FORBIDDEN_SECRET_KEY_PATTERN = /(apiKey|secret|token|password|credential|refreshToken)/i;

function sanitizeDraftPatch(
  patch: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (FORBIDDEN_SECRET_KEY_PATTERN.test(key)) continue;
    safe[key] = value;
  }
  return Object.freeze(safe);
}

export interface UnifiedSettingsDraftSnapshot {
  readonly saved: UnifiedSettingsDraftValues;
  readonly draft: UnifiedSettingsDraftValues;
  readonly dirtySections: readonly UnifiedSettingsSectionId[];
  readonly isDirty: boolean;
}

const EMPTY_VALUES: UnifiedSettingsDraftValues = Object.freeze({
  aiModels: Object.freeze({}),
  agentSafety: Object.freeze({}),
  mediaStock: Object.freeze({}),
  localRuntimes: Object.freeze({}),
  diagnostics: Object.freeze({}),
});

/**
 * Shared draft controller for the unified Settings host (`7C-01`).
 * - Preserves saved vs unsaved draft boundaries across cancel, save, reopen, and restart.
 * - Editing or cancelling one section never resets unrelated saved preferences.
 * - Strips secret/credential fields so private keys remain strictly in secure vault authority.
 * - Captures and restores return-focus targets cleanly on close.
 */
export class UnifiedSettingsDraftStore {
  private saved: UnifiedSettingsDraftValues;
  private draft: UnifiedSettingsDraftValues;
  private returnFocusTarget: HTMLElement | null = null;

  constructor(initialSaved?: Partial<UnifiedSettingsDraftValues>) {
    this.saved = Object.freeze({
      aiModels: sanitizeDraftPatch(initialSaved?.aiModels ?? EMPTY_VALUES.aiModels),
      agentSafety: sanitizeDraftPatch(initialSaved?.agentSafety ?? EMPTY_VALUES.agentSafety),
      mediaStock: sanitizeDraftPatch(initialSaved?.mediaStock ?? EMPTY_VALUES.mediaStock),
      localRuntimes: sanitizeDraftPatch(initialSaved?.localRuntimes ?? EMPTY_VALUES.localRuntimes),
      diagnostics: sanitizeDraftPatch(initialSaved?.diagnostics ?? EMPTY_VALUES.diagnostics),
    });
    this.draft = this.cloneValues(this.saved);
  }

  private cloneValues(source: UnifiedSettingsDraftValues): UnifiedSettingsDraftValues {
    return Object.freeze({
      aiModels: Object.freeze({ ...source.aiModels }),
      agentSafety: Object.freeze({ ...source.agentSafety }),
      mediaStock: Object.freeze({ ...source.mediaStock }),
      localRuntimes: Object.freeze({ ...source.localRuntimes }),
      diagnostics: Object.freeze({ ...source.diagnostics }),
    });
  }

  captureReturnFocus(element: HTMLElement | null): void {
    this.returnFocusTarget = element;
  }

  restoreReturnFocus(): boolean {
    const target = this.returnFocusTarget;
    this.returnFocusTarget = null;
    if (target !== null && target.isConnected && typeof target.focus === 'function') {
      target.focus();
      return true;
    }
    return false;
  }

  updateSectionDraft(
    section: UnifiedSettingsSectionId,
    patch: Readonly<Record<string, unknown>>,
  ): UnifiedSettingsDraftSnapshot {
    const key = SECTION_TO_DRAFT_KEY[section];
    const safePatch = sanitizeDraftPatch(patch);
    this.draft = Object.freeze({
      ...this.draft,
      [key]: Object.freeze({
        ...this.draft[key],
        ...safePatch,
      }),
    });
    return this.snapshot();
  }

  /** Commits a single section draft without touching unrelated sections. */
  commitSection(section: UnifiedSettingsSectionId): UnifiedSettingsDraftSnapshot {
    const key = SECTION_TO_DRAFT_KEY[section];
    this.saved = Object.freeze({
      ...this.saved,
      [key]: Object.freeze({ ...this.draft[key] }),
    });
    return this.snapshot();
  }

  /** Commits all dirty section drafts into the saved baseline. */
  commitAll(): UnifiedSettingsDraftSnapshot {
    this.saved = this.cloneValues(this.draft);
    return this.snapshot();
  }

  /** Discards unsaved drafts and restores the saved baseline without altering saved preferences. */
  discardDrafts(): UnifiedSettingsDraftSnapshot {
    this.draft = this.cloneValues(this.saved);
    return this.snapshot();
  }

  snapshot(): UnifiedSettingsDraftSnapshot {
    const dirtySections: UnifiedSettingsSectionId[] = [];
    for (const section of UNIFIED_SETTINGS_SECTIONS) {
      const key = SECTION_TO_DRAFT_KEY[section];
      if (JSON.stringify(this.saved[key]) !== JSON.stringify(this.draft[key])) {
        dirtySections.push(section);
      }
    }
    return Object.freeze({
      saved: this.saved,
      draft: this.draft,
      dirtySections: Object.freeze(dirtySections),
      isDirty: dirtySections.length > 0,
    });
  }
}
