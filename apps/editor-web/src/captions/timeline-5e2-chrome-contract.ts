/**
 * Timeline 5E.2 chrome contract: single-row icon toolbar, quiet functional gap selection,
 * range brackets & HH:MM:SS:FF timecode, default-collapsed drawers, resizable CC drawer,
 * shared Add menu (consuming 2B-06 adjustment command), and pointer-to-keyboard Space handoff
 * (5E.2-01..08).
 */

export interface TimelineToolbarActionSpec {
  readonly id: string;
  readonly group: 'tools' | 'edit' | 'add' | 'transport' | 'range' | 'toggles' | 'zoom';
  readonly iconOnly: boolean;
  readonly tooltip: string;
  readonly gatedBehind4C4?: boolean;
}

export const CANONICAL_TIMELINE_5E2_TOOLBAR: readonly TimelineToolbarActionSpec[] = [
  { id: 'tool.select', group: 'tools', iconOnly: true, tooltip: 'Select (V)' },
  { id: 'tool.razor', group: 'tools', iconOnly: true, tooltip: 'Razor (C)' },
  { id: 'tool.ripple', group: 'tools', iconOnly: true, tooltip: 'Ripple Edit' },
  { id: 'tool.slip', group: 'tools', iconOnly: true, tooltip: 'Slip Edit' },
  {
    id: 'tool.rate-stretch',
    group: 'tools',
    iconOnly: true,
    tooltip: 'Rate Stretch (R)',
    gatedBehind4C4: true,
  },
  { id: 'edit.split', group: 'edit', iconOnly: true, tooltip: 'Split at Playhead (S)' },
  { id: 'edit.delete', group: 'edit', iconOnly: true, tooltip: 'Delete Selected' },
  { id: 'add.menu', group: 'add', iconOnly: true, tooltip: 'Add Track or Layer' },
  { id: 'transport.prev', group: 'transport', iconOnly: true, tooltip: 'Previous Frame' },
  { id: 'transport.play', group: 'transport', iconOnly: true, tooltip: 'Play / Pause (Space)' },
  { id: 'transport.next', group: 'transport', iconOnly: true, tooltip: 'Next Frame' },
  { id: 'range.mark-in', group: 'range', iconOnly: true, tooltip: 'Mark In (I)' },
  { id: 'range.mark-out', group: 'range', iconOnly: true, tooltip: 'Mark Out (O)' },
  { id: 'toggle.snap', group: 'toggles', iconOnly: true, tooltip: 'Toggle Snapping (N)' },
  { id: 'toggle.marker', group: 'toggles', iconOnly: true, tooltip: 'Add Marker (M)' },
  { id: 'toggle.curves', group: 'toggles', iconOnly: true, tooltip: 'Toggle Curves Drawer' },
  { id: 'toggle.cc', group: 'toggles', iconOnly: true, tooltip: 'Toggle Captions Drawer' },
  { id: 'zoom.fit', group: 'zoom', iconOnly: true, tooltip: 'Fit Timeline to Window' },
];

export function listVisibleTimelineToolbarActions(options: {
  readonly rateStretch4C4Qualified: boolean;
}): readonly TimelineToolbarActionSpec[] {
  return CANONICAL_TIMELINE_5E2_TOOLBAR.filter(
    (action) => !action.gatedBehind4C4 || options.rateStretch4C4Qualified,
  );
}

/** 5E.2-02: Quiet-at-rest gap selection with single validated Ripple Delete Gap command. */
export interface TimelineGapInterval {
  readonly trackId: string;
  readonly startUs: number;
  readonly endUs: number;
}

export function resolveQuietGapSelection(options: {
  readonly gap: TimelineGapInterval | undefined;
  readonly interaction: 'rest' | 'pointer-select' | 'keyboard-select' | 'context-menu';
  readonly trackLocked?: boolean;
}): {
  readonly showPermanentHatching: false;
  readonly showSubtleAffordance: boolean;
  readonly canRippleDelete: boolean;
  readonly durationUs: number;
} {
  if (options.gap === undefined || options.gap.endUs <= options.gap.startUs) {
    return {
      showPermanentHatching: false,
      showSubtleAffordance: false,
      canRippleDelete: false,
      durationUs: 0,
    };
  }
  const durationUs = options.gap.endUs - options.gap.startUs;
  return {
    showPermanentHatching: false,
    showSubtleAffordance: options.interaction !== 'rest',
    canRippleDelete: options.interaction !== 'rest' && options.trackLocked !== true,
    durationUs,
  };
}

/** 5E.2-03: Editable HH:MM:SS:FF timecode Enter commit / Escape cancel contract. */
export function resolveTimelineTimecodeKey(params: {
  readonly key: string;
  readonly draftText: string;
  readonly currentFormatted: string;
  readonly isComposing?: boolean;
}): {
  readonly action: 'commit' | 'cancel' | 'passthrough';
  readonly nextDraft: string;
} {
  if (params.isComposing === true) {
    return { action: 'passthrough', nextDraft: params.draftText };
  }
  if (params.key === 'Enter') {
    return { action: 'commit', nextDraft: params.draftText.trim() };
  }
  if (params.key === 'Escape') {
    return { action: 'cancel', nextDraft: params.currentFormatted };
  }
  return { action: 'passthrough', nextDraft: params.draftText };
}

/** 5E.2-06: Consolidated Add menu contract reusing 2B-06 shared adjustment insertion authority. */
export const TIMELINE_5E2_ADD_MENU_CONTRACT = {
  items: [
    { id: 'add.video-track', label: 'Video Track', commandAuthority: 'timeline.track.add' },
    { id: 'add.audio-track', label: 'Audio Track', commandAuthority: 'timeline.track.add' },
    {
      id: 'add.adjustment-layer',
      label: 'Adjustment Layer',
      commandAuthority: '2B-06.shared-adjustment-insert',
    },
    { id: 'add.text-layer', label: 'Text Layer', commandAuthority: 'timeline.text.insert' },
    {
      id: 'add.caption-track',
      label: 'Caption Track',
      commandAuthority: 'timeline.caption.create',
    },
  ] as const,
  menuNavigationPushesHistory: false,
  menuDismissalPushesHistory: false,
  secondAdjustmentMutationAuthority: false,
} as const;

/** 5E.2-07: Pointer-to-keyboard Space handoff guard for timeline controls. */
export function resolveTimelinePointerSpaceHandoff(event: {
  readonly key: string;
  readonly repeat?: boolean;
  readonly isComposing?: boolean;
  readonly focusedTag: string;
  readonly insideDialogOrMenu?: boolean;
  readonly focusedViaPointerClick?: boolean;
}): 'toggle-transport-once' | 'native-control' | 'ignore' {
  if (event.isComposing === true || event.insideDialogOrMenu === true) {
    return 'native-control';
  }
  const tag = event.focusedTag.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return 'native-control';
  }
  if (event.key !== ' ') return 'native-control';
  if (event.repeat === true) return 'ignore';
  if (tag === 'BUTTON' && event.focusedViaPointerClick !== true) {
    return 'native-control';
  }
  return 'toggle-transport-once';
}

/** 5E.2-04 & 5E.2-05: Drawer presentation invariants. */
export const TIMELINE_5E2_DRAWER_CONTRACT = {
  curvesClosedByDefault: true,
  captionsClosedByDefault: true,
  captionsStylingOwnedByInspector: true,
  duplicateCaptionStylePanelMounted: false,
  emptyAnimatedPropertiesRowRetired: true,
} as const;
