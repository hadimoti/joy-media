import type { FeatureToolId } from './feature-architecture.js';
import type {
  JoyAgentRunTargetSurface,
  JoyAgentScopedEntityKind,
  JoyAgentTargetDiagnosticCode,
} from './joy-agent/run-events.js';
import type { PanelId } from './workspace.js';

export interface JoyAgentSemanticSurfaceSpec {
  readonly surface: JoyAgentRunTargetSurface;
  readonly label: string;
  readonly panelId: PanelId;
  readonly sectionId: string;
  readonly featureTool?: FeatureToolId;
}

const SEMANTIC_SURFACE_SPECS: Readonly<
  Record<JoyAgentRunTargetSurface, JoyAgentSemanticSurfaceSpec>
> = {
  composer: {
    surface: 'composer',
    label: 'Joy Code',
    panelId: 'agent',
    sectionId: 'composer',
  },
  timeline: {
    surface: 'timeline',
    label: 'Timeline',
    panelId: 'timeline',
    sectionId: 'timeline',
  },
  monitor: {
    surface: 'monitor',
    label: 'Program Monitor',
    panelId: 'monitor',
    sectionId: 'preview',
  },
  captions: {
    surface: 'captions',
    label: 'Captions',
    panelId: 'media',
    sectionId: 'captions',
    featureTool: 'captions',
  },
  inspector: {
    surface: 'inspector',
    label: 'Inspector',
    panelId: 'inspector',
    sectionId: 'visual',
  },
  effects: {
    surface: 'effects',
    label: 'Enhance',
    panelId: 'effects',
    sectionId: 'effects',
  },
  media: {
    surface: 'media',
    label: 'Create',
    panelId: 'media',
    sectionId: 'media',
    featureTool: 'media',
  },
  scene3d: {
    surface: 'scene3d',
    label: '3D Scene',
    panelId: 'scene3d',
    sectionId: 'scene',
  },
  flow: {
    surface: 'flow',
    label: 'Flow',
    panelId: 'flow',
    sectionId: 'flow',
  },
  workflows: {
    surface: 'workflows',
    label: 'Workflows',
    panelId: 'workflows',
    sectionId: 'workflows',
  },
  jobs: {
    surface: 'jobs',
    label: 'Jobs',
    panelId: 'jobs',
    sectionId: 'jobs',
  },
};

export function semanticSurfaceSpec(
  surface: JoyAgentRunTargetSurface,
): JoyAgentSemanticSurfaceSpec {
  return SEMANTIC_SURFACE_SPECS[surface];
}

export interface TargetGeometryCandidate {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly visible?: boolean;
}

export type TargetGeometryVerification =
  | {
      readonly verified: true;
      readonly rect: {
        readonly left: number;
        readonly top: number;
        readonly right: number;
        readonly bottom: number;
        readonly width: number;
        readonly height: number;
      };
    }
  | {
      readonly verified: false;
      readonly diagnosticCode: JoyAgentTargetDiagnosticCode;
      readonly reason: string;
    };

export function isVerifiedTargetRect(
  candidate: TargetGeometryCandidate | null | undefined,
): candidate is TargetGeometryCandidate {
  if (!candidate) return false;
  if (candidate.visible === false) return false;
  return (
    Number.isFinite(candidate.left) &&
    Number.isFinite(candidate.top) &&
    Number.isFinite(candidate.width) &&
    Number.isFinite(candidate.height) &&
    candidate.width > 0 &&
    candidate.height > 0
  );
}

/**
 * Verify resolved target DOM geometry. Refuses unavailable elements and empty
 * zero-size placeholder boxes so synthetic (0, 0) visits are never fabricated.
 */
export function verifyResolvedTargetGeometry(
  candidate: TargetGeometryCandidate | null | undefined,
  surface: JoyAgentRunTargetSurface,
  mountedInCurrentView = true,
): TargetGeometryVerification {
  const label = SEMANTIC_SURFACE_SPECS[surface].label;
  if (!mountedInCurrentView || !candidate) {
    return {
      verified: false,
      diagnosticCode: 'unavailable',
      reason: `${label} surface is not mounted in the active workspace.`,
    };
  }
  if (!isVerifiedTargetRect(candidate)) {
    return {
      verified: false,
      diagnosticCode: 'unverified-target',
      reason: `${label} surface resolved without verified non-zero layout bounds.`,
    };
  }
  return {
    verified: true,
    rect: {
      left: candidate.left,
      top: candidate.top,
      right: candidate.left + candidate.width,
      bottom: candidate.top + candidate.height,
      width: candidate.width,
      height: candidate.height,
    },
  };
}

function escapeAttributeValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * 6E-01: Scoped entity selector contract.
 *
 * - Clips bind strictly through the actual `data-clip-id` contract.
 * - Track lanes and track headers are queried through disjoint selectors so
 *   repeated `data-track-id` values in headers and lanes can never collide.
 */
export function resolveScopedEntitySelectors(entity: {
  readonly kind: JoyAgentScopedEntityKind;
  readonly id: string;
}): readonly string[] {
  const escaped = escapeAttributeValue(entity.id);
  switch (entity.kind) {
    case 'clip':
      return [`[data-clip-id="${escaped}"]`];
    case 'track-lane':
      return [
        `.timeline-track-lane[data-track-id="${escaped}"]`,
        `[data-track-lane-id="${escaped}"]`,
        `[data-timeline-lane="true"][data-track-id="${escaped}"]`,
      ];
    case 'track-header':
      return [
        `.timeline-track-header[data-track-id="${escaped}"]`,
        `[data-track-header-id="${escaped}"]`,
      ];
    case 'section':
      return [`[data-section-id="${escaped}"]`, `[data-agent-section="${escaped}"]`];
    case 'asset':
      return [`[data-asset-id="${escaped}"]`];
    case 'control':
      return [`[data-control-id="${escaped}"]`];
    case 'node':
      return [`[data-node-id="${escaped}"]`];
  }
}

export interface WorkingTargetMigrationSpec {
  readonly surface: JoyAgentRunTargetSurface;
  readonly preferredSelectors: readonly string[];
  readonly fallbackSelectors: readonly string[];
  readonly requiresVisibleBody: boolean;
}

/**
 * 6E-02: Canonical v1.1.6 working target map covering live turn/composer,
 * Timeline clips, CC content, Inspector sections/Color, Audio/Mixer intent,
 * Media/Enhance, Monitor, and 3D.
 */
export const WORKING_TARGET_MIGRATION_SPECS: Readonly<
  Record<JoyAgentRunTargetSurface, WorkingTargetMigrationSpec>
> = Object.freeze({
  composer: {
    surface: 'composer',
    preferredSelectors: [
      '[data-joy-live-turn="true"]',
      '[data-joy-surface="composer"]',
      '.joy-code-composer',
    ],
    fallbackSelectors: ['.panel-tab[data-panel-id="agent"]'],
    requiresVisibleBody: true,
  },
  timeline: {
    surface: 'timeline',
    preferredSelectors: ['[data-joy-surface="timeline"]', '.timeline-panel'],
    fallbackSelectors: ['.panel-tab[data-panel-id="timeline"]'],
    requiresVisibleBody: true,
  },
  captions: {
    surface: 'captions',
    preferredSelectors: [
      '[data-caption-clip-id]',
      '[data-cc-cue]',
      '[data-cc-trigger="true"]',
      '.captions-panel',
    ],
    fallbackSelectors: [
      '[data-joy-surface="timeline"]',
      '.timeline-panel',
      '.panel-tab[data-panel-id="timeline"]',
    ],
    requiresVisibleBody: true,
  },
  inspector: {
    surface: 'inspector',
    preferredSelectors: [
      '[data-joy-surface="inspector"]',
      '.inspector-panel',
      '[data-inspector-tab="color"]',
      '[data-audio-surface="mixer"]',
    ],
    fallbackSelectors: ['.panel-tab[data-panel-id="inspector"]'],
    requiresVisibleBody: true,
  },
  effects: {
    surface: 'effects',
    preferredSelectors: [
      '[data-joy-surface="effects"]',
      '.feature-hub--enhance',
      '[data-audio-surface="enhance"]',
    ],
    fallbackSelectors: ['.panel-tab[data-panel-id="effects"]'],
    requiresVisibleBody: true,
  },
  media: {
    surface: 'media',
    preferredSelectors: [
      '[data-joy-surface="media"]',
      '.feature-hub--create',
      '.asset-library-panel',
    ],
    fallbackSelectors: ['.panel-tab[data-panel-id="media"]'],
    requiresVisibleBody: true,
  },
  monitor: {
    surface: 'monitor',
    preferredSelectors: ['[data-monitor-stage]', '[data-joy-surface="monitor"]', '.monitor-panel'],
    fallbackSelectors: ['.panel-tab[data-panel-id="monitor"]'],
    requiresVisibleBody: true,
  },
  scene3d: {
    surface: 'scene3d',
    preferredSelectors: ['[data-scene3d-stage]', '[data-joy-surface="scene3d"]', '.scene3d-panel'],
    fallbackSelectors: ['.panel-tab[data-panel-id="scene3d"]'],
    requiresVisibleBody: true,
  },
  flow: {
    surface: 'flow',
    preferredSelectors: ['[data-joy-surface="flow"]', '.dual-lens-panel', '.flow-panel'],
    fallbackSelectors: ['.panel-tab[data-panel-id="flow"]'],
    requiresVisibleBody: true,
  },
  workflows: {
    surface: 'workflows',
    preferredSelectors: ['[data-joy-surface="workflows"]', '.workflows-panel'],
    fallbackSelectors: ['.panel-tab[data-panel-id="workflows"]'],
    requiresVisibleBody: true,
  },
  jobs: {
    surface: 'jobs',
    preferredSelectors: ['[data-joy-surface="jobs"]', '.jobs-panel'],
    fallbackSelectors: ['.panel-tab[data-panel-id="jobs"]'],
    requiresVisibleBody: true,
  },
});

export interface LegacyPresenceIntentMigration {
  readonly migrated: boolean;
  readonly surface: JoyAgentRunTargetSurface;
  readonly panelId: PanelId;
  readonly sectionId: string;
  readonly fallbackSurface: JoyAgentRunTargetSurface;
  /** Legacy caption/audio intents are translated without rewriting persisted history. */
  readonly rewrittenHistory: false;
}

/**
 * 6E-02: Translate legacy media/browser caption and audio intents into their
 * v1.1.6 receiving surfaces (Timeline CC, Audio Mixer/Enhance/Inspector) without
 * mutating persisted documents or history.
 */
export function migrateLegacyPresenceIntent(input: {
  readonly panelId: PanelId;
  readonly sectionId?: string;
  readonly operationKind?: string;
  readonly audioIntent?: 'mixer' | 'enhance' | 'inspector';
}): LegacyPresenceIntentMigration {
  const op = input.operationKind ?? '';
  if (
    input.sectionId === 'captions' ||
    input.panelId === 'captions' ||
    op.startsWith('caption.') ||
    op === 'tool.create_captions' ||
    op === 'tool.media_transcript'
  ) {
    return {
      migrated: input.panelId === 'media' || input.panelId === 'captions',
      surface: 'captions',
      panelId: 'timeline',
      sectionId: 'cc',
      fallbackSurface: 'timeline',
      rewrittenHistory: false,
    };
  }
  if (
    input.sectionId === 'audio' ||
    op.startsWith('audio.') ||
    op === 'tool.create_audio' ||
    op === 'tool.inspect_audio'
  ) {
    if (input.audioIntent === 'enhance') {
      return {
        migrated: true,
        surface: 'effects',
        panelId: 'effects',
        sectionId: 'audio-enhance',
        fallbackSurface: 'effects',
        rewrittenHistory: false,
      };
    }
    if (input.audioIntent === 'mixer') {
      return {
        migrated: true,
        surface: 'timeline',
        panelId: 'timeline',
        sectionId: 'mixer',
        fallbackSurface: 'timeline',
        rewrittenHistory: false,
      };
    }
    return {
      migrated: input.panelId === 'media',
      surface: 'inspector',
      panelId: 'inspector',
      sectionId: 'audio',
      fallbackSurface: 'inspector',
      rewrittenHistory: false,
    };
  }
  const panelToSurface: Partial<Record<PanelId, JoyAgentRunTargetSurface>> = {
    agent: 'composer',
    timeline: 'timeline',
    monitor: 'monitor',
    inspector: 'inspector',
    effects: 'effects',
    media: 'media',
    scene3d: 'scene3d',
    flow: 'flow',
    workflows: 'workflows',
    jobs: 'jobs',
  };
  const surface = panelToSurface[input.panelId] ?? 'composer';
  return {
    migrated: false,
    surface,
    panelId: input.panelId,
    sectionId: input.sectionId ?? SEMANTIC_SURFACE_SPECS[surface].sectionId,
    fallbackSurface: surface,
    rewrittenHistory: false,
  };
}

export interface PinnedUserContextDecision {
  readonly allowContextSwitch: boolean;
  readonly retainedWorkingTab: PanelId | undefined;
  readonly reason: string;
}

/**
 * 6E-02: Never switch pinned user context merely to animate the moving badge;
 * retain the last working tab on return.
 */
export function evaluatePresenceContextSwitch(input: {
  readonly pinnedByUser: boolean;
  readonly lastWorkingTab?: PanelId;
  readonly requestedPanel: PanelId;
  readonly autoOpenRequested: boolean;
}): PinnedUserContextDecision {
  if (!input.autoOpenRequested) {
    return {
      allowContextSwitch: false,
      retainedWorkingTab: input.lastWorkingTab,
      reason: 'Auto-open was not requested for this operation.',
    };
  }
  if (input.pinnedByUser) {
    return {
      allowContextSwitch: false,
      retainedWorkingTab: input.lastWorkingTab,
      reason: 'User context is pinned; keep stationary or parent anchor without switching tabs.',
    };
  }
  return {
    allowContextSwitch: true,
    retainedWorkingTab: input.lastWorkingTab ?? input.requestedPanel,
    reason: 'Unpinned workspace may reveal the validated working surface.',
  };
}

export interface SurfaceQualificationEntry {
  readonly surface: JoyAgentRunTargetSurface;
  readonly label: string;
  readonly status: 'qualified' | 'unqualified';
  readonly reason: string;
}

export interface PresenceQualificationMatrixReport {
  readonly allQualified: boolean;
  readonly qualifiedCount: number;
  readonly unqualifiedCount: number;
  readonly entries: readonly SurfaceQualificationEntry[];
}

/**
 * 6E-05: Evaluate presence qualification across migrated surfaces.
 * Missing or zero-sized surfaces are explicitly reported as `'unqualified'`
 * rather than silently skipped or passed.
 */
export function evaluatePresenceQualificationMatrix(
  surfaces: readonly JoyAgentRunTargetSurface[],
  probeSurface: (surface: JoyAgentRunTargetSurface) => {
    readonly verified: boolean;
    readonly reason?: string;
  },
): PresenceQualificationMatrixReport {
  const entries: SurfaceQualificationEntry[] = surfaces.map((surface) => {
    const spec = SEMANTIC_SURFACE_SPECS[surface];
    const result = probeSurface(surface);
    if (result.verified) {
      return {
        surface,
        label: spec.label,
        status: 'qualified',
        reason: `${spec.label} anchor verified with non-zero visible bounds.`,
      };
    }
    return {
      surface,
      label: spec.label,
      status: 'unqualified',
      reason: result.reason ?? `${spec.label} surface is not mounted or has unverified bounds.`,
    };
  });
  const unqualifiedCount = entries.filter((entry) => entry.status === 'unqualified').length;
  return {
    allQualified: unqualifiedCount === 0,
    qualifiedCount: entries.length - unqualifiedCount,
    unqualifiedCount,
    entries,
  };
}
