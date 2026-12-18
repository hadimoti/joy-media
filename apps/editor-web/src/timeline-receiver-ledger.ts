/**
 * 5E.1-08, 5E.2-01, 5E.2-06, 5E.2-08:
 * - Complete receiver capability & shortcut migration ledger (retiring only qualified routes,
 *   keeping WorkflowGraphEditor and SpatialCanvasEditor strictly distinct from value GraphEditor).
 * - Single-row icon timeline toolbar contract (with gated Rate Stretch guard pre-4C.4).
 * - Consolidated Add menu contract consuming the shared 2B-06 adjustment insertion authority
 *   with zero second mutation authority and zero history entries on menu open/dismiss.
 */

export type TimelineReceiverId =
  | 'timeline-curves-drawer'
  | 'timeline-captions-drawer'
  | 'timeline-range-ruler'
  | 'timeline-toolbar'
  | 'inspector-captions-style'
  | 'workflow-graph-editor'
  | 'spatial-canvas-editor';

export interface TimelineCapabilityLedgerEntry {
  readonly legacyRoute: string;
  readonly shortcut?: string | undefined;
  readonly receiverId: TimelineReceiverId;
  readonly semanticAnchor: string;
  readonly status: 'qualified' | 'preserved-until-qualified';
  readonly preservesSelectionAndFocus: boolean;
  readonly distinctFromValueGraph: boolean;
}

export const TIMELINE_RECEIVER_LEDGER: readonly TimelineCapabilityLedgerEntry[] = Object.freeze([
  {
    legacyRoute: 'motion.dopesheet',
    shortcut: 'Shift+K',
    receiverId: 'timeline-curves-drawer',
    semanticAnchor: 'timeline.curves-drawer',
    status: 'qualified',
    preservesSelectionAndFocus: true,
    distinctFromValueGraph: false,
  },
  {
    legacyRoute: 'motion.value-graph',
    shortcut: 'Shift+G',
    receiverId: 'timeline-curves-drawer',
    semanticAnchor: 'timeline.curves-drawer',
    status: 'qualified',
    preservesSelectionAndFocus: true,
    distinctFromValueGraph: false,
  },
  {
    legacyRoute: 'captions.cues-and-transcript',
    shortcut: 'Shift+C',
    receiverId: 'timeline-captions-drawer',
    semanticAnchor: 'timeline.cc-drawer',
    status: 'qualified',
    preservesSelectionAndFocus: true,
    distinctFromValueGraph: false,
  },
  {
    legacyRoute: 'captions.style',
    receiverId: 'inspector-captions-style',
    semanticAnchor: 'inspector.captions-style',
    status: 'qualified',
    preservesSelectionAndFocus: true,
    distinctFromValueGraph: false,
  },
  {
    legacyRoute: 'monitor.mark-in-out',
    shortcut: 'I / O / Alt+X',
    receiverId: 'timeline-range-ruler',
    semanticAnchor: 'timeline.range-marks',
    status: 'qualified',
    preservesSelectionAndFocus: true,
    distinctFromValueGraph: false,
  },
  {
    legacyRoute: 'flow.workflow-graph',
    receiverId: 'workflow-graph-editor',
    semanticAnchor: 'flow.workflow-graph',
    status: 'preserved-until-qualified',
    preservesSelectionAndFocus: true,
    distinctFromValueGraph: true,
  },
  {
    legacyRoute: 'flow.spatial-canvas',
    receiverId: 'spatial-canvas-editor',
    semanticAnchor: 'flow.spatial-canvas',
    status: 'preserved-until-qualified',
    preservesSelectionAndFocus: true,
    distinctFromValueGraph: true,
  },
]);

export interface TimelineToolbarActionSpec {
  readonly id: string;
  readonly group: 'transport' | 'tools' | 'edit' | 'add' | 'range' | 'zoom' | 'receivers';
  readonly canonical: true;
  readonly iconOnly: boolean;
  readonly publiclyExposed: boolean;
}

export const TIMELINE_TOOLBAR_SPEC: readonly TimelineToolbarActionSpec[] = Object.freeze([
  { id: 'prev-frame', group: 'transport', canonical: true, iconOnly: true, publiclyExposed: true },
  { id: 'play-pause', group: 'transport', canonical: true, iconOnly: true, publiclyExposed: true },
  { id: 'next-frame', group: 'transport', canonical: true, iconOnly: true, publiclyExposed: true },
  {
    id: 'timecode-hhmmssff',
    group: 'transport',
    canonical: true,
    iconOnly: false,
    publiclyExposed: true,
  },
  { id: 'tool-select', group: 'tools', canonical: true, iconOnly: true, publiclyExposed: true },
  { id: 'tool-razor', group: 'tools', canonical: true, iconOnly: true, publiclyExposed: true },
  { id: 'tool-ripple', group: 'tools', canonical: true, iconOnly: true, publiclyExposed: true },
  { id: 'tool-slip', group: 'tools', canonical: true, iconOnly: true, publiclyExposed: true },
  // 5E.2-01: Rate Stretch stays gated until 4C.4 qualification.
  {
    id: 'tool-rate-stretch',
    group: 'tools',
    canonical: true,
    iconOnly: true,
    publiclyExposed: false,
  },
  { id: 'edit-split', group: 'edit', canonical: true, iconOnly: true, publiclyExposed: true },
  { id: 'edit-delete', group: 'edit', canonical: true, iconOnly: true, publiclyExposed: true },
  { id: 'add-menu', group: 'add', canonical: true, iconOnly: false, publiclyExposed: true },
  { id: 'range-in', group: 'range', canonical: true, iconOnly: true, publiclyExposed: true },
  { id: 'range-out', group: 'range', canonical: true, iconOnly: true, publiclyExposed: true },
  { id: 'snap-toggle', group: 'range', canonical: true, iconOnly: true, publiclyExposed: true },
  { id: 'add-marker', group: 'range', canonical: true, iconOnly: true, publiclyExposed: true },
  { id: 'zoom-out', group: 'zoom', canonical: true, iconOnly: true, publiclyExposed: true },
  { id: 'zoom-in', group: 'zoom', canonical: true, iconOnly: true, publiclyExposed: true },
  { id: 'fit-width-svg', group: 'zoom', canonical: true, iconOnly: true, publiclyExposed: true },
  {
    id: 'toggle-curves-drawer',
    group: 'receivers',
    canonical: true,
    iconOnly: false,
    publiclyExposed: true,
  },
  {
    id: 'toggle-cc-drawer',
    group: 'receivers',
    canonical: true,
    iconOnly: false,
    publiclyExposed: true,
  },
]);

export interface TimelineAddMenuAction {
  readonly id: 'video-track' | 'audio-track' | 'adjustment-layer' | 'caption-cue' | 'marker';
  readonly label: string;
  /** Shared command authority consumed by the Add menu (zero duplicate mutation authority). */
  readonly commandAuthority:
    'timeline.addTrack' | 'adjustment.insertShared2B06' | 'caption.addCue' | 'marker.add';
  readonly mutatesHistoryOnNavigateOrDismiss: false;
}

export const TIMELINE_ADD_MENU_ACTIONS: readonly TimelineAddMenuAction[] = Object.freeze([
  {
    id: 'video-track',
    label: 'Video Track',
    commandAuthority: 'timeline.addTrack',
    mutatesHistoryOnNavigateOrDismiss: false,
  },
  {
    id: 'audio-track',
    label: 'Audio Track',
    commandAuthority: 'timeline.addTrack',
    mutatesHistoryOnNavigateOrDismiss: false,
  },
  {
    id: 'adjustment-layer',
    label: 'Adjustment Layer',
    commandAuthority: 'adjustment.insertShared2B06',
    mutatesHistoryOnNavigateOrDismiss: false,
  },
  {
    id: 'caption-cue',
    label: 'Caption Cue',
    commandAuthority: 'caption.addCue',
    mutatesHistoryOnNavigateOrDismiss: false,
  },
  {
    id: 'marker',
    label: 'Timeline Marker',
    commandAuthority: 'marker.add',
    mutatesHistoryOnNavigateOrDismiss: false,
  },
]);

/** Resolve a legacy route against the capability ledger; only qualified entries may retire their legacy shell. */
export function canRetireLegacyTimelineRoute(legacyRoute: string): boolean {
  const entry = TIMELINE_RECEIVER_LEDGER.find((row) => row.legacyRoute === legacyRoute);
  return entry?.status === 'qualified';
}
