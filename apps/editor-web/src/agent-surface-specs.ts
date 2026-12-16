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
