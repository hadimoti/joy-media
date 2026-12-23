/**
 * Timeline Command Registry (P14.S3)
 * Central registry driving toolbar, shortcuts, and context menus.
 */

import {
  normalizePlaybackRate,
  frameIndexAtUs,
  frameStartUs,
  isUnresolvedImportAssetId,
  type AssetRecordV1,
  type JoyProjectV1,
  type Rational,
  readVideoMaskSourceMap,
  type SpikeProject,
  type Clip,
  type Track,
} from '@joy-media/project-schema';
import {
  CommandError,
  findSavedMediaOverrun,
  type CommandTransaction,
  type SpikeCommand,
  type TrimSourceAuthority,
} from '@joy-media/commands';
import { occurrenceTrimAsset, resolveOrdinaryTrim } from '../timeline-feasible-trim.js';
import { trimSourceAuthority } from '../timeline-trim-authority.js';
import {
  applyMulticamAngleSwitch,
  applyRationalClipRate,
  applyRationalFreezeFrame,
  applyRippleTrim,
  applyRollEdit,
  applySlideEdit,
  applySlipEdit,
  type MulticamGroup,
  type RationalTrimEdge,
} from '@joy-media/timeline-engine';
import { nextProfessionalTrackId } from '../timeline-track-family.js';

export interface CommandContext {
  readonly project: SpikeProject;
  readonly compositionId: string;
  readonly playheadUs: number;
  readonly selectedClip: { readonly track: Track; readonly clip: Clip } | undefined;
  readonly selectedTrackIds: readonly string[];
}

export interface CommandSpec {
  readonly id: string;
  readonly label: string;
  readonly icon?: React.ComponentType<{ className?: string }>;
  readonly shortcut?: string;
  readonly group: 'playback' | 'tracks' | 'tools' | 'edit' | 'zoom';
  readonly canExecute: (ctx: CommandContext) => boolean;
  readonly execute: (ctx: CommandContext) => SpikeCommand | null;
  readonly toggleState?: (ctx: CommandContext) => boolean;
}

export type CommandGroup = CommandSpec['group'];

// --- Toolbar button icon components (inline SVG to avoid extra imports) ---
export function PlayIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" width="16" height="16">
      <path d="M8 5v14l11-7z" />
    </svg>
  );
}
export function PauseIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" width="16" height="16">
      <rect x="6" y="4" width="4" height="16" />
      <rect x="14" y="4" width="4" height="16" />
    </svg>
  );
}
export function SkipBackIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" width="16" height="16">
      <polygon points="11,18 11,6 6,12" />
      <rect x="13" y="6" width="4" height="12" />
    </svg>
  );
}
export function SkipForwardIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" width="16" height="16">
      <polygon points="13,18 13,6 18,12" />
      <rect x="6" y="6" width="4" height="12" />
    </svg>
  );
}
export function TrackAddIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      width="16"
      height="16"
    >
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <line x1="12" y1="8" x2="12" y2="16" />
      <line x1="8" y1="12" x2="16" y2="12" />
    </svg>
  );
}
export function MarkerIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" width="16" height="16">
      <path d="M17 12V3.5L21 7.5V20.5L17 16.5V8H7V3.5L3 7.5V16.5L7 12.5V17H17Z" />
    </svg>
  );
}
export function SelectIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      width="16"
      height="16"
    >
      <path d="M3 3l18 18" />
      <path d="M13.73 13.73A9 9 0 1 0 10.27 10.27" />
    </svg>
  );
}
export function ScissorsIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      width="16"
      height="16"
    >
      <circle cx="6" cy="6" r="3" />
      <path d="M8.12 8.12 20 20" />
      <path d="M20 4 8.12 15.88" />
      <circle cx="18" cy="18" r="3" />
    </svg>
  );
}
export function DuplicateIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      width="16"
      height="16"
    >
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}
export function ReverseIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      width="16"
      height="16"
    >
      <path d="M7 7h10l-3-3" />
      <path d="M17 17H7l3 3" />
      <path d="M17 7a7 7 0 0 0-7 7" />
      <path d="M7 17a7 7 0 0 0 7-7" />
    </svg>
  );
}
export function TrashIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      width="16"
      height="16"
    >
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    </svg>
  );
}
export function ZoomInIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      width="16"
      height="16"
    >
      <circle cx="11" cy="11" r="8" />
      <line x1="21" y1="21" x2="16.65" y2="16.65" />
      <line x1="11" y1="8" x2="11" y2="14" />
      <line x1="8" y1="11" x2="14" y2="11" />
    </svg>
  );
}
export function ZoomOutIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      width="16"
      height="16"
    >
      <circle cx="11" cy="11" r="8" />
      <line x1="21" y1="21" x2="16.65" y2="16.65" />
      <line x1="8" y1="11" x2="14" y2="11" />
    </svg>
  );
}
import { CopyIcon, CutIcon, PasteIcon, FitWidthIcon } from '../icons.js';
import { copyTimelineClips } from '../timeline-clip-clipboard.js';
export { CopyIcon, CutIcon, PasteIcon, FitWidthIcon };

export function MagnetIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 32 32"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeMiterlimit="10"
      width="16"
      height="16"
    >
      <path d="M13.3,7.7l8.1,8.1c1.5,1.5,1.5,3.9,0,5.4c-1.5,1.5-3.9,1.5-5.4,0l-8.1-8.1l-4.7,4.7l8.1,8.1c4.1,4.1,10.7,4.1,14.8,0s4.1-10.7,0-14.8L18,3L13.3,7.7z" />
      <rect
        x="3.6"
        y="14.9"
        transform="matrix(0.7071 -0.7071 0.7071 0.7071 -9.8477 9.8015)"
        width="6.7"
        height="3.8"
      />
      <rect
        x="13.7"
        y="4.8"
        transform="matrix(0.7071 -0.7071 0.7071 0.7071 0.2609 13.9887)"
        width="6.7"
        height="3.8"
      />
    </svg>
  );
}

// --- Command Registry ---
export const TIMELINE_COMMANDS: readonly CommandSpec[] = [
  // PLAYBACK GROUP
  {
    id: 'playback.toggle',
    label: 'Play/Pause',
    icon: PlayIcon,
    shortcut: 'Space',
    group: 'playback',
    canExecute: () => true,
    execute: () => null, // handled by App-level togglePlayback
  },
  {
    id: 'playback.back1s',
    label: 'Back 1 second',
    icon: SkipBackIcon,
    shortcut: '←',
    group: 'playback',
    canExecute: () => true,
    execute: () => null, // handled by App-level seek
  },
  {
    id: 'playback.forward1s',
    label: 'Forward 1 second',
    icon: SkipForwardIcon,
    shortcut: '→',
    group: 'playback',
    canExecute: () => true,
    execute: () => null, // handled by App-level seek
  },

  // TRACKS GROUP
  {
    id: 'track.addVideo',
    label: 'Add visual track',
    icon: TrackAddIcon,
    shortcut: 'T',
    group: 'tracks',
    canExecute: (ctx) => !!ctx.project.compositions[ctx.compositionId],
    execute: (ctx) => {
      const comp = ctx.project.compositions[ctx.compositionId];
      if (!comp) return null;
      const order = comp.tracks.reduce((highest, track) => Math.max(highest, track.order), -1) + 1;
      const familyIndex = comp.tracks.filter((track) => track.family !== 'audio').length + 1;
      const trackId = nextProfessionalTrackId(comp.tracks, 'visual');
      return {
        type: 'timeline.addTrack',
        payload: {
          compositionId: ctx.compositionId,
          track: {
            id: trackId,
            kind: 'video',
            family: 'visual',
            name: `Visual ${familyIndex}`,
            order,
            enabled: true,
            clips: [],
          },
        },
      };
    },
  },
  {
    id: 'marker.add',
    label: 'Add marker at playhead',
    icon: MarkerIcon,
    shortcut: 'M',
    group: 'tracks',
    canExecute: (ctx) => !!ctx.project.compositions[ctx.compositionId],
    execute: () => null, // handled by App-level onAddMarker
  },

  // TOOLS GROUP
  {
    id: 'tool.select',
    label: 'Select tool',
    icon: SelectIcon,
    shortcut: 'V',
    group: 'tools',
    canExecute: () => true,
    execute: () => null, // handled by toolbar state toggle
    toggleState: () => false, // handled by toolbar state
  },
  {
    id: 'tool.split',
    label: 'Split tool (razor)',
    icon: ScissorsIcon,
    shortcut: 'S',
    group: 'tools',
    canExecute: (ctx) => !!ctx.selectedClip,
    execute: (ctx) => {
      const clip = ctx.selectedClip?.clip;
      const track = ctx.selectedClip?.track;
      if (!clip || !track) return null;
      return {
        type: 'timeline.splitClip',
        payload: {
          compositionId: ctx.compositionId,
          trackId: track.id,
          clipId: clip.id,
          atUs: ctx.playheadUs,
          newClipId: `${clip.id}-split-${ctx.playheadUs}`,
        },
      };
    },
    toggleState: () => false, // handled by toolbar state
  },
  {
    id: 'tool.snapping',
    label: 'Toggle snapping',
    icon: MagnetIcon,
    shortcut: 'N',
    group: 'tools',
    canExecute: () => true,
    execute: () => null,
    toggleState: () => false,
  },

  // EDIT GROUP
  {
    id: 'clip.copy',
    label: 'Copy clip',
    icon: CopyIcon,
    shortcut: 'Ctrl+C',
    group: 'edit',
    canExecute: (ctx) => !!ctx.selectedClip,
    execute: () => null,
  },
  {
    id: 'clip.cut',
    label: 'Cut clip',
    icon: CutIcon,
    shortcut: 'Ctrl+X',
    group: 'edit',
    canExecute: (ctx) => !!ctx.selectedClip,
    execute: (ctx) => {
      const clip = ctx.selectedClip?.clip;
      const track = ctx.selectedClip?.track;
      if (!clip || !track) return null;
      return {
        type: 'timeline.removeClip',
        payload: {
          compositionId: ctx.compositionId,
          trackId: track.id,
          clipId: clip.id,
        },
      };
    },
  },
  {
    id: 'clip.paste',
    label: 'Paste clip',
    icon: PasteIcon,
    shortcut: 'Ctrl+V',
    group: 'edit',
    canExecute: (ctx) => !!ctx.project.compositions[ctx.compositionId],
    execute: () => null,
  },
  {
    id: 'clip.duplicate',
    label: 'Duplicate clip',
    icon: DuplicateIcon,
    shortcut: 'Cmd/Ctrl+D',
    group: 'edit',
    canExecute: (ctx) => !!ctx.selectedClip,
    execute: (ctx) => {
      const clip = ctx.selectedClip?.clip;
      const track = ctx.selectedClip?.track;
      if (!clip || !track) return null;
      return {
        type: 'timeline.duplicateClip',
        payload: {
          compositionId: ctx.compositionId,
          trackId: track.id,
          clipId: clip.id,
          newClipId: `${clip.id}-dup-${Date.now()}`,
          newStartUs: clip.startUs + clip.durationUs,
        },
      };
    },
  },
  {
    id: 'clip.delete',
    label: 'Ripple delete',
    icon: TrashIcon,
    shortcut: 'Shift+Del',
    group: 'edit',
    canExecute: (ctx) => !!ctx.selectedClip,
    execute: (ctx) => {
      const clip = ctx.selectedClip?.clip;
      const track = ctx.selectedClip?.track;
      if (!clip || !track) return null;
      return {
        type: 'timeline.removeClip',
        payload: {
          compositionId: ctx.compositionId,
          trackId: track.id,
          clipId: clip.id,
        },
      };
    },
  },
  {
    id: 'clip.freezeFrame',
    label: 'Freeze frame at playhead',
    icon: ScissorsIcon,
    shortcut: 'Shift+F',
    group: 'edit',
    canExecute: (ctx) => {
      const clip = ctx.selectedClip?.clip;
      return (
        clip?.kind === 'video' &&
        ctx.playheadUs > clip.startUs &&
        ctx.playheadUs < clip.startUs + clip.durationUs
      );
    },
    execute: (ctx) => {
      const clip = ctx.selectedClip?.clip;
      const track = ctx.selectedClip?.track;
      if (!clip || !track || clip.kind !== 'video') return null;
      const holdUs = 2_000_000; // 2 seconds default
      return {
        type: 'timeline.freezeFrame',
        payload: {
          compositionId: ctx.compositionId,
          trackId: track.id,
          clipId: clip.id,
          atUs: ctx.playheadUs,
          holdUs,
          freezeClipId: `${clip.id}-freeze-${ctx.playheadUs}`,
          rightClipId: `${clip.id}-right-${ctx.playheadUs}`,
        },
      };
    },
  },
  {
    id: 'clip.reverse',
    label: 'Reverse clip',
    icon: ReverseIcon,
    shortcut: 'Shift+R',
    group: 'edit',
    canExecute: (ctx) => {
      const clip = ctx.selectedClip?.clip;
      return clip?.kind === 'video' && normalizePlaybackRate(clip.playbackRate) !== 0;
    },
    execute: (ctx) => {
      const clip = ctx.selectedClip?.clip;
      const track = ctx.selectedClip?.track;
      if (
        !clip ||
        !track ||
        clip.kind !== 'video' ||
        normalizePlaybackRate(clip.playbackRate) === 0
      )
        return null;
      return {
        type: 'timeline.toggleClipReverse',
        payload: {
          compositionId: ctx.compositionId,
          trackId: track.id,
          clipId: clip.id,
        },
      };
    },
  },
  {
    id: 'clip.setRate',
    label: 'Set playback rate',
    icon: ZoomInIcon,
    group: 'edit',
    canExecute: (ctx) => {
      const clip = ctx.selectedClip?.clip;
      return clip?.kind === 'video' && normalizePlaybackRate(clip.playbackRate) !== 0;
    },
    execute: (ctx) => {
      const clip = ctx.selectedClip?.clip;
      const track = ctx.selectedClip?.track;
      if (
        !clip ||
        !track ||
        clip.kind !== 'video' ||
        normalizePlaybackRate(clip.playbackRate) === 0
      )
        return null;
      // Return a rate of 0.5x as example - actual rate chosen via submenu
      return {
        type: 'timeline.setClipRate',
        payload: {
          compositionId: ctx.compositionId,
          trackId: track.id,
          clipId: clip.id,
          playbackRate: 0.5,
          preserveSourceRange: true,
        },
      };
    },
  },

  // ZOOM GROUP
  {
    id: 'zoom.out',
    label: 'Zoom out',
    icon: ZoomOutIcon,
    shortcut: '-',
    group: 'zoom',
    canExecute: () => true,
    execute: () => null, // handled by applyZoom
  },
  {
    id: 'zoom.in',
    label: 'Zoom in',
    icon: ZoomInIcon,
    shortcut: '=',
    group: 'zoom',
    canExecute: () => true,
    execute: () => null, // handled by applyZoom
  },
  {
    id: 'zoom.fit',
    label: 'Fit timeline to width',
    icon: FitWidthIcon,
    shortcut: 'Shift+Z',
    group: 'zoom',
    canExecute: () => true,
    execute: () => null, // handled by fitToWidth
    toggleState: () => false, // handled by toolbar state
  },
];

// --- Helper: filter commands by group ---
export function getCommandsByGroup(group: CommandGroup): readonly CommandSpec[] {
  return TIMELINE_COMMANDS.filter((c) => c.group === group);
}

// --- Context menu generators ---
export interface ContextMenuItem {
  readonly label: string;
  readonly icon?: React.ComponentType<{ className?: string }>;
  readonly action?: () => void;
  readonly shortcut?: string;
  readonly disabled?: boolean;
  readonly dividerBefore?: boolean;
}

/**
 * Copy and Cut from the clip menu. The panel passes callbacks that act on the whole
 * selection; without them, Copy copies the one clip and Cut is shown disabled (a
 * cut is a multi-clip transaction, which a single command cannot carry).
 */
export interface ClipContextClipboardActions {
  readonly copy: () => void;
  readonly cut: () => void;
}

export function buildClipContextMenu(
  ctx: CommandContext,
  onExecute: (cmd: SpikeCommand) => void,
  trackLocked = false,
  clipboardActions?: ClipContextClipboardActions,
  onDetachAudio?: () => void,
): readonly ContextMenuItem[] {
  const items: ContextMenuItem[] = [];

  // Split
  const splitCmd = TIMELINE_COMMANDS.find((c) => c.id === 'tool.split')!;
  if (splitCmd.canExecute(ctx)) {
    const result = splitCmd.execute(ctx);
    if (result) {
      items.push({
        label: 'Split at playhead',
        icon: ScissorsIcon,
        shortcut: 'S',
        disabled: trackLocked,
        action: () => onExecute(result),
      });
    }
  }

  // Duplicate
  const dupCmd = TIMELINE_COMMANDS.find((c) => c.id === 'clip.duplicate')!;
  if (dupCmd.canExecute(ctx)) {
    const result = dupCmd.execute(ctx);
    if (result) {
      items.push({
        label: 'Duplicate',
        icon: DuplicateIcon,
        shortcut: 'Cmd/Ctrl+D',
        disabled: trackLocked,
        action: () => onExecute(result),
      });
    }
  }

  // Copy
  const copyCmd = TIMELINE_COMMANDS.find((c) => c.id === 'clip.copy')!;
  if (copyCmd.canExecute(ctx)) {
    const clip = ctx.selectedClip?.clip;
    const comp = ctx.project.compositions[ctx.compositionId];
    items.push({
      label: 'Copy clip',
      icon: CopyIcon,
      shortcut: 'Ctrl+C',
      disabled: trackLocked,
      action: () => {
        if (clipboardActions) clipboardActions.copy();
        else if (comp && clip) copyTimelineClips(comp, [clip.id]);
      },
    });
  }

  // Cut
  const cutCmd = TIMELINE_COMMANDS.find((c) => c.id === 'clip.cut')!;
  if (cutCmd.canExecute(ctx)) {
    items.push({
      label: 'Cut clip',
      icon: CutIcon,
      shortcut: 'Ctrl+X',
      disabled: trackLocked || clipboardActions === undefined,
      action: () => clipboardActions?.cut(),
    });
  }

  items.push({ label: '', action: () => {}, dividerBefore: true });

  // Freeze frame
  const freezeCmd = TIMELINE_COMMANDS.find((c) => c.id === 'clip.freezeFrame')!;
  if (freezeCmd.canExecute(ctx)) {
    const result = freezeCmd.execute(ctx);
    if (result) {
      items.push({
        label: 'Freeze frame at playhead',
        icon: ScissorsIcon,
        shortcut: 'Shift+F',
        disabled: trackLocked,
        action: () => onExecute(result),
      });
    }
  }

  // Reverse / restore forward direction. Freeze clips deliberately omit this:
  // a locked frame has no direction and the command layer rejects it too.
  const reverseCmd = TIMELINE_COMMANDS.find((c) => c.id === 'clip.reverse')!;
  if (reverseCmd.canExecute(ctx)) {
    const result = reverseCmd.execute(ctx);
    if (result) {
      const clip = ctx.selectedClip?.clip;
      items.push({
        label:
          clip?.kind === 'video' && clip.reversed === true
            ? 'Restore forward playback'
            : 'Reverse clip',
        icon: ReverseIcon,
        shortcut: 'Shift+R',
        disabled: trackLocked,
        action: () => onExecute(result),
      });
    }
  }

  // Set playback rate
  const rateCmd = TIMELINE_COMMANDS.find((c) => c.id === 'clip.setRate')!;
  if (rateCmd.canExecute(ctx)) {
    const result = rateCmd.execute(ctx);
    if (result) {
      items.push({
        label: 'Set playback rate…',
        icon: ZoomInIcon,
        disabled: trackLocked,
        action: () => onExecute(result),
      });
    }
  }

  // Delete
  const delCmd = TIMELINE_COMMANDS.find((c) => c.id === 'clip.delete')!;
  if (delCmd.canExecute(ctx)) {
    const result = delCmd.execute(ctx);
    if (result) {
      items.push({
        label: 'Ripple delete',
        icon: TrashIcon,
        shortcut: 'Shift+Del',
        disabled: trackLocked,
        action: () => onExecute(result),
      });
    }
  }

  if (ctx.selectedClip?.clip.kind === 'video' && onDetachAudio !== undefined) {
    items.push({
      label: 'Detach embedded audio',
      disabled: trackLocked,
      action: onDetachAudio,
    });
  }

  return items;
}

export function buildEmptyCanvasContextMenu(
  onImportClick: () => void,
  onAddFromLibrary: () => void,
  onPaste?: () => void,
): readonly ContextMenuItem[] {
  const items: ContextMenuItem[] = [
    {
      label: 'Import Media...',
      shortcut: 'Cmd/Ctrl+I',
      action: onImportClick,
    },
    {
      label: 'Add from Library...',
      action: onAddFromLibrary,
    },
  ];
  if (onPaste) {
    items.push({
      label: 'Paste at playhead',
      shortcut: 'Ctrl+V',
      action: onPaste,
    });
  }
  return items;
}

export function buildTrackHeaderContextMenu(
  _onAddTrack: () => void,
  onRemoveTrack: () => void,
  onToggleVisibility: (visible: boolean) => void,
  currentVisible: boolean,
  canRemoveTrack = false,
): readonly ContextMenuItem[] {
  return [
    {
      label: 'Remove Track',
      icon: TrashIcon,
      action: onRemoveTrack,
      disabled: !canRemoveTrack,
    },
    {
      label: currentVisible ? 'Hide Track' : 'Show Track',
      action: () => onToggleVisibility(!currentVisible),
    },
  ];
}

export function buildRulerContextMenu(
  onAddMarker: (timeUs: number) => void,
  timeUs: number,
): readonly ContextMenuItem[] {
  return [
    {
      label: `Add Marker at ${formatTimecode(timeUs)}`,
      shortcut: 'M',
      action: () => onAddMarker(timeUs),
    },
  ];
}

function formatTimecode(us: number): string {
  const totalSec = Math.floor(us / 1_000_000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const frames = Math.floor((us % 1_000_000) / 33333); // ~30fps
  return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}:${frames.toString().padStart(2, '0')}`;
}

// ---------- EDIT-01-T3: timeline edit gestures on the shared OPS-01 Undo stack ----------

/** Frame-exact timeline gestures. Frame indices are on the composition's rational grid. */
export type TimelineEditGesture =
  | {
      readonly kind: 'rippleTrim';
      readonly trackId: string;
      readonly clipId: string;
      readonly edge: RationalTrimEdge;
      readonly frameIndex: number;
    }
  | {
      readonly kind: 'roll';
      readonly trackId: string;
      readonly leftClipId: string;
      readonly rightClipId: string;
      readonly frameIndex: number;
    }
  | {
      readonly kind: 'slip';
      readonly trackId: string;
      readonly clipId: string;
      readonly deltaFrames: number;
    }
  | {
      readonly kind: 'slide';
      readonly trackId: string;
      readonly clipId: string;
      readonly deltaFrames: number;
    }
  | {
      readonly kind: 'speed';
      readonly trackId: string;
      readonly clipId: string;
      readonly playbackRate: number;
    }
  | {
      readonly kind: 'freeze';
      readonly trackId: string;
      readonly clipId: string;
      readonly frameIndex: number;
      readonly holdFrames: number;
      readonly freezeClipId: string;
      readonly rightClipId: string;
    }
  | {
      readonly kind: 'multicamAngle';
      readonly trackId: string;
      readonly clipId: string;
      readonly frameIndex: number;
      readonly group: MulticamGroup;
      readonly angleCompositionId: string;
      readonly newClipId: string;
    };

function resolveCompoundSourceAuthority(
  project: SpikeProject,
  visual: Pick<JoyProjectV1, 'pluginData' | 'transitions'> | JoyProjectV1 | undefined,
  offlineAssets?: ReadonlySet<string>,
): TrimSourceAuthority | undefined {
  if (visual !== undefined && 'schemaVersion' in visual) {
    return trimSourceAuthority(visual, offlineAssets, project);
  }
  if (!offlineAssets || offlineAssets.size === 0) return undefined;
  const masks = visual && readVideoMaskSourceMap(visual);
  return (target, clip) => {
    const mask = masks?.[target.clipId];
    if (offlineAssets.has(clip.assetId) || (typeof mask === 'string' && offlineAssets.has(mask)))
      return 'unverified';
    return undefined;
  };
}

/** Shared preview clamp for interactive ripple & roll drag ghosts, matching commit bounds. */
export function resolveCompoundPreviewEdge(options: {
  readonly mode: 'ripple' | 'roll';
  readonly project: SpikeProject;
  readonly compositionId: string;
  readonly trackId: string;
  readonly clip: Clip;
  readonly edge: RationalTrimEdge;
  readonly requestedUs: number;
  readonly snapping: boolean;
  readonly assets?: Readonly<Record<string, AssetRecordV1>> | undefined;
  readonly visual?: Pick<JoyProjectV1, 'pluginData' | 'transitions'> | JoyProjectV1 | undefined;
  readonly offlineAssets?: ReadonlySet<string> | undefined;
}): number {
  const {
    mode,
    project,
    compositionId,
    trackId,
    clip,
    edge,
    requestedUs,
    snapping,
    assets,
    visual,
    offlineAssets,
  } = options;
  const current = edge === 'start' ? clip.startUs : clip.startUs + clip.durationUs;
  const composition = project.compositions[compositionId];
  const track = composition?.tracks.find((row) => row.id === trackId);
  if (!composition || !track || track.locked || !Number.isSafeInteger(requestedUs)) return current;
  const masks = visual && readVideoMaskSourceMap(visual);
  const authority = resolveCompoundSourceAuthority(project, visual, offlineAssets);
  const rate = composition.frameRate;
  const resolveEdge = (subject: Clip, subjectEdge: RationalTrimEdge, targetUs: number) =>
    resolveOrdinaryTrim({
      source:
        subject.kind === 'video'
          ? (authority?.({ compositionId, trackId, clipId: subject.id }, subject) ??
            (assets ? 'paired' : undefined))
          : undefined,
      clip: subject,
      edge: subjectEdge,
      requestedUs: targetUs,
      frameRate: rate,
      snapping,
      asset: occurrenceTrimAsset(subject, assets, masks),
      childDurationUs:
        subject.kind === 'composition'
          ? project.compositions[subject.compositionId]?.durationUs
          : undefined,
    });
  if (mode === 'ripple') {
    return resolveEdge(clip, edge, requestedUs);
  }
  const neighbour = track.clips.find(
    (item) =>
      item.id !== clip.id &&
      (edge === 'start'
        ? item.startUs + item.durationUs === clip.startUs
        : item.startUs === clip.startUs + clip.durationUs),
  );
  if (!neighbour) return current;
  const left = edge === 'start' ? neighbour : clip;
  const right = edge === 'start' ? clip : neighbour;
  const cutUs = right.startUs;
  let candidate = requestedUs;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const leftBound = resolveEdge(left, 'end', candidate);
    if (leftBound === cutUs) return cutUs;
    const rightBound = resolveEdge(right, 'start', leftBound);
    if (rightBound === cutUs) return cutUs;
    if (rightBound === leftBound && resolveEdge(left, 'end', rightBound) === rightBound) {
      return rightBound;
    }
    candidate = rightBound;
  }
  return cutUs;
}

/** Bound an interactive edit before constructing the replayable transaction.
 * Moving neighbours do not cap a ripple. Roll and slide share one frame delta. */
function boundCompoundGesture(
  project: SpikeProject,
  compositionId: string,
  gesture: TimelineEditGesture,
  assets: Readonly<Record<string, AssetRecordV1>> | undefined,
  visual?: Pick<JoyProjectV1, 'pluginData' | 'transitions'> | JoyProjectV1,
  authority?: TrimSourceAuthority,
): TimelineEditGesture {
  if (
    !assets ||
    (gesture.kind !== 'roll' &&
      gesture.kind !== 'rippleTrim' &&
      gesture.kind !== 'slide' &&
      gesture.kind !== 'slip')
  )
    return gesture;
  const composition = project.compositions[compositionId];
  const track = composition?.tracks.find((row) => row.id === gesture.trackId);
  if (!composition || !track || track.locked) return gesture;
  const masks = visual && readVideoMaskSourceMap(visual);
  const rate = composition.frameRate;
  const frame = (us: number) => frameIndexAtUs(us, rate);
  const at = (index: number) => frameStartUs(index, rate);
  const fail = (): never => {
    throw new CommandError(
      'COMMAND_VALIDATION_SOURCE_BOUNDARY',
      'No usable source frames remain in that direction.',
    );
  };
  const resolve = (clip: Clip, edge: RationalTrimEdge, index: number) => {
    const current = edge === 'end' ? clip.startUs + clip.durationUs : clip.startUs;
    const requestedUs = at(index);
    const source =
      clip.kind === 'video'
        ? (authority?.({ compositionId, trackId: gesture.trackId, clipId: clip.id }, clip) ??
          'paired')
        : 'paired';
    const resolved = resolveOrdinaryTrim({
      source,
      clip,
      edge,
      requestedUs,
      frameRate: rate,
      snapping: true,
      asset: occurrenceTrimAsset(clip, assets, masks),
      childDurationUs:
        clip.kind === 'composition'
          ? project.compositions[clip.compositionId]?.durationUs
          : undefined,
    });
    if (resolved === current && requestedUs !== current) return fail();
    return frame(resolved);
  };
  if (gesture.kind === 'roll') {
    const left = track.clips.find((c) => c.id === gesture.leftClipId);
    const right = track.clips.find((c) => c.id === gesture.rightClipId);
    if (
      !left ||
      !right ||
      left.startUs + left.durationUs !== right.startUs ||
      !Number.isSafeInteger(gesture.frameIndex) ||
      gesture.frameIndex < 0
    )
      return gesture;
    const cutFrame = frame(right.startUs);
    if (gesture.frameIndex === cutFrame) return gesture;
    let candidate = gesture.frameIndex;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const leftCut = resolve(left, 'end', candidate);
      const rightCut = resolve(right, 'start', leftCut);
      if (rightCut === cutFrame) return fail();
      if (rightCut === leftCut && resolve(left, 'end', rightCut) === rightCut) {
        return { ...gesture, frameIndex: rightCut };
      }
      candidate = rightCut;
    }
    return fail();
  }
  const clip = track.clips.find((c) => c.id === gesture.clipId);
  if (!clip) return gesture;
  if (gesture.kind === 'rippleTrim') {
    if (!Number.isSafeInteger(gesture.frameIndex) || gesture.frameIndex < 0) return gesture;
    return { ...gesture, frameIndex: resolve(clip, gesture.edge, gesture.frameIndex) };
  }
  const delta = gesture.deltaFrames;
  if (!Number.isSafeInteger(delta) || !delta) return gesture;
  if (gesture.kind === 'slide') {
    const end = clip.startUs + clip.durationUs;
    const left = track.clips.find((c) => c.startUs + c.durationUs === clip.startUs);
    const right = track.clips.find((c) => c.startUs === end);
    if (!left || !right) return gesture;
    const startFrame = frame(clip.startUs),
      endFrame = frame(end);
    let candidateDelta = delta;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (candidateDelta === 0) return fail();
      const leftDelta = resolve(left, 'end', Math.max(0, startFrame + candidateDelta)) - startFrame;
      if (leftDelta === 0) return fail();
      const rightDelta = resolve(right, 'start', Math.max(0, endFrame + leftDelta)) - endFrame;
      if (rightDelta === 0) return fail();
      if (
        rightDelta === leftDelta &&
        resolve(left, 'end', startFrame + rightDelta) === startFrame + rightDelta
      ) {
        return { ...gesture, deltaFrames: rightDelta };
      }
      candidateDelta = rightDelta;
    }
    return fail();
  }
  const asset = occurrenceTrimAsset(clip, assets, masks);
  if (clip.kind === 'video' && (clip.timeRemap || clip.reversed || (clip.playbackRate ?? 1) !== 1))
    return gesture;
  if (
    clip.kind === 'video' &&
    (authority?.({ compositionId, trackId: gesture.trackId, clipId: clip.id }, clip) ===
      'unverified' ||
      !asset ||
      asset.id !== clip.assetId ||
      asset.originalIdentity !== undefined ||
      isUnresolvedImportAssetId(clip.assetId) ||
      (asset.kind !== 'video' && asset.kind !== 'audio'))
  )
    return fail();
  const duration =
    clip.kind === 'composition'
      ? project.compositions[clip.compositionId]?.durationUs
      : asset?.descriptor?.durationUs;
  if (duration === undefined || !Number.isSafeInteger(duration) || duration <= 0) return fail();
  // Preserve the subframe remainder used by applySlipEdit.
  const sourceUs = clip.kind === 'video' ? clip.sourceInUs : clip.childOffsetUs;
  const sourceFrame = frame(sourceUs);
  const remainder = sourceUs - at(sourceFrame);
  const max = duration - clip.durationUs - remainder;
  if (max < 0) return fail();
  const next = Math.max(0, Math.min(frame(max), sourceFrame + delta));
  if ((next - sourceFrame) * Math.sign(delta) <= 0) return fail();
  return { ...gesture, deltaFrames: next - sourceFrame };
}

type FramePhaseBound = {
  readonly kind: 'shift' | 'ripple-head';
  readonly startFrame: number;
  readonly endFrame: number;
};
type ResidueInterval = readonly [bigint, bigint];

function modulo(value: bigint, modulus: bigint): bigint {
  const residue = value % modulus;
  return residue < 0n ? residue + modulus : residue;
}

/** Sum floor((i * step + offset) / period) for 0 <= i < count. */
function floorSum(count: bigint, period: bigint, step: bigint, offset: bigint): bigint {
  let sum = 0n;
  for (;;) {
    sum += ((count * (count - 1n)) / 2n) * (step / period) + count * (offset / period);
    step %= period;
    offset %= period;
    const top = count * step + offset;
    if (top < period) return sum;
    count = top / period;
    offset = top % period;
    [period, step] = [step, period];
  }
}

/**
 * Find the closest nonzero displacement toward zero where all constrained
 * spans take their shorter phase. Ripple heads need the shorter sum of their
 * source-head frame and displaced tail frame instead of the shorter difference.
 */
export function nearestFramePhaseShift(
  rate: Rational,
  requestedDelta: number,
  bounds: readonly FramePhaseBound[],
): number | undefined {
  if (!requestedDelta) return;
  if (bounds.length === 0) return requestedDelta;
  const period = BigInt(rate.num);
  const step = BigInt(rate.den) * 1_000_000n;
  let allowed: ResidueInterval[] = [[0n, period]];
  for (const bound of bounds) {
    const start = BigInt(bound.startFrame);
    const end = BigInt(bound.endFrame);
    let first: bigint;
    let width: bigint;
    if (bound.kind === 'shift') {
      // Difference of two ceils: the shorter span does not carry into
      // the next microsecond at the shifted start phase.
      first = modulo(1n - start * step, period);
      width = period - modulo((end - start) * step, period);
    } else {
      // Sum of two ceils with a constant exact sum: the shorter sum is
      // possible at residue zero or at/above the residue of that sum.
      const remainder = modulo((start + end) * step, period);
      first = modulo(remainder - end * step, period);
      width = remainder === 0n ? 1n : period - remainder + 1n;
    }
    const last = first + width;
    const parts: ResidueInterval[] =
      last <= period
        ? [[first, last]]
        : [
            [first, period],
            [0n, last - period],
          ];
    allowed = allowed.flatMap(([low, high]) =>
      parts.flatMap(([left, right]) => {
        const from = low > left ? low : left;
        const to = high < right ? high : right;
        return from < to ? [[from, to] as const] : [];
      }),
    );
    if (allowed.length === 0) return;
  }

  const direction = Math.sign(requestedDelta);
  const stride = modulo(BigInt(direction) * step, period);
  // Count visits to the allowed residue intervals before a magnitude.
  // The difference of two floor sums counts visits to a half-open interval.
  const countBefore = (count: bigint) =>
    allowed.reduce(
      (sum, [from, to]) =>
        sum +
        floorSum(count, period, stride, period - from) -
        floorSum(count, period, stride, period - to),
      0n,
    );
  let low = 1n;
  let high = BigInt(Math.abs(requestedDelta));
  const rank = countBefore(high + 1n);
  if (rank === countBefore(low)) return;
  while (low < high) {
    const middle = (low + high + 1n) / 2n;
    if (countBefore(middle) < rank) low = middle;
    else high = middle - 1n;
  }
  return Number(low) * direction;
}

function displacedPhaseBound(
  prior: Clip,
  next: Clip,
  kind: FramePhaseBound['kind'],
  rate: Rational,
): FramePhaseBound | undefined {
  const oldSource = prior.kind === 'video' ? prior.sourceInUs : prior.childOffsetUs;
  const newSource = next.kind === 'video' ? next.sourceInUs : next.childOffsetUs;
  if (
    newSource < 0 ||
    newSource + next.durationUs !== oldSource + prior.durationUs + 1 ||
    (kind === 'shift' && oldSource !== newSource)
  )
    return;
  return {
    kind,
    startFrame: frameIndexAtUs(prior.startUs, rate),
    endFrame: frameIndexAtUs(prior.startUs + prior.durationUs, rate),
  };
}

/**
 * Compile one gesture into one replayable transaction. It keeps no history of its
 * own: the caller dispatches the result on the shared editor stack.
 */
export function compileTimelineEditGesture(
  project: SpikeProject,
  compositionId: string,
  requested: TimelineEditGesture,
  assets?: Readonly<Record<string, AssetRecordV1>>,
  visual?: Pick<JoyProjectV1, 'pluginData' | 'transitions'> | JoyProjectV1,
  offlineAssets?: ReadonlySet<string>,
): CommandTransaction {
  const target = { compositionId, trackId: requested.trackId };
  const authority = resolveCompoundSourceAuthority(project, visual, offlineAssets);
  const compile = (gesture: TimelineEditGesture) => {
    switch (gesture.kind) {
      case 'rippleTrim':
        return applyRippleTrim(
          project,
          target,
          gesture.clipId,
          gesture.edge,
          gesture.frameIndex,
          assets,
          authority,
        );
      case 'roll':
        return applyRollEdit(
          project,
          target,
          gesture.leftClipId,
          gesture.rightClipId,
          gesture.frameIndex,
          assets,
          authority,
        );
      case 'slip':
        return applySlipEdit(
          project,
          target,
          gesture.clipId,
          gesture.deltaFrames,
          assets,
          authority,
        );
      case 'slide':
        return applySlideEdit(
          project,
          target,
          gesture.clipId,
          gesture.deltaFrames,
          assets,
          authority,
        );
      case 'speed':
        return applyRationalClipRate(project, target, gesture.clipId, gesture.playbackRate, assets);
      case 'freeze':
        return applyRationalFreezeFrame(
          project,
          target,
          gesture.clipId,
          gesture.frameIndex,
          gesture.holdFrames,
          {
            freezeClipId: gesture.freezeClipId,
            rightClipId: gesture.rightClipId,
          },
        );
      case 'multicamAngle':
        return applyMulticamAngleSwitch(
          project,
          target,
          gesture.group,
          gesture.clipId,
          gesture.frameIndex,
          gesture.angleCompositionId,
          gesture.newClipId,
        );
    }
  };
  let candidate = boundCompoundGesture(
    project,
    compositionId,
    requested,
    assets,
    visual,
    authority,
  );
  const phaseBounds = new Map<string, FramePhaseBound>();
  const masks = visual && readVideoMaskSourceMap(visual);
  let conservativeAttempts = 0;
  for (;;) {
    const { record, project: after } = compile(candidate);
    if (
      !assets ||
      (candidate.kind !== 'rippleTrim' &&
        candidate.kind !== 'slide' &&
        candidate.kind !== 'roll' &&
        candidate.kind !== 'slip')
    )
      return { label: record.label, commands: record.commands };
    if (candidate.kind === 'roll' || candidate.kind === 'slip') {
      const overrun = findSavedMediaOverrun(
        { timeline: project, assets, visual },
        { timeline: after, assets, visual },
      );
      if (overrun) {
        throw new CommandError(
          'COMMAND_VALIDATION_SOURCE_BOUNDARY',
          'No usable source frames remain in that direction.',
        );
      }
      return { label: record.label, commands: record.commands };
    }
    const row = after.compositions[compositionId]!.tracks.find((t) => t.id === target.trackId)!;
    const composition = project.compositions[compositionId]!;
    const originalRow = composition.tracks.find((t) => t.id === target.trackId)!;
    const nestedOverrun = row.clips.find((c) => {
      if (c.kind !== 'composition') return false;
      const end = c.childOffsetUs + c.durationUs;
      if (end <= (after.compositions[c.compositionId]?.durationUs ?? 0)) return false;
      const prior = originalRow.clips.find((other) => other.id === c.id);
      return (
        prior?.kind !== 'composition' ||
        prior.compositionId !== c.compositionId ||
        end > prior.childOffsetUs + prior.durationUs
      );
    });
    const measuredOverrun =
      nestedOverrun === undefined &&
      findSavedMediaOverrun(
        { timeline: project, assets, visual },
        { timeline: after, assets, visual },
      );
    if (!nestedOverrun && !measuredOverrun)
      return { label: record.label, commands: record.commands };

    const clipId = candidate.clipId;
    const clip = originalRow.clips.find((c) => c.id === clipId)!;
    const isHead = candidate.kind === 'rippleTrim' && candidate.edge === 'start';
    const rate = composition.frameRate;
    const originalFrame = frameIndexAtUs(clip.startUs + (isHead ? 0 : clip.durationUs), rate);
    const sign = isHead ? -1 : 1;
    const delta =
      candidate.kind === 'slide'
        ? candidate.deltaFrames
        : sign * (candidate.frameIndex - originalFrame);

    // Use the exact validator's failing clip. Length changes by one microsecond
    // are phase-only for a shifted clip or the compensated ripple head, unless
    // an incoming transition can change the set of requested source samples.
    const blocked =
      nestedOverrun ??
      (measuredOverrun && measuredOverrun.compositionId === compositionId
        ? row.clips.find((c) => c.id === measuredOverrun.clipId)
        : undefined);
    const prior = blocked && originalRow.clips.find((c) => c.id === blocked.id);
    let phase: FramePhaseBound | undefined;
    if (prior && blocked && prior.kind === blocked.kind) {
      const moved = candidate.kind === 'slide' ? prior.id === clip.id : prior.id !== clip.id;
      const head = isHead && prior.id === clip.id;
      const asset = occurrenceTrimAsset(prior, assets, masks);
      const duration = asset?.descriptor?.durationUs;
      const measured =
        prior.kind === 'video' &&
        asset?.id === prior.assetId &&
        (asset.kind === 'video' || asset.kind === 'audio') &&
        asset.originalIdentity === undefined &&
        !isUnresolvedImportAssetId(prior.assetId) &&
        duration !== undefined &&
        Number.isSafeInteger(duration) &&
        duration > 0 &&
        !prior.timeRemap &&
        !visual?.transitions?.some((transition) => transition.rightClipId === prior.id);
      if ((moved || head) && (nestedOverrun || measured))
        phase = displacedPhaseBound(prior, blocked, head ? 'ripple-head' : 'shift', rate);
    }
    const key = phase && `${phase.kind}:${phase.startFrame}:${phase.endFrame}`;
    if (phase && key && !phaseBounds.has(key)) phaseBounds.set(key, phase);
    else if (++conservativeAttempts >= 8) break;

    const nextDelta = nearestFramePhaseShift(rate, delta - Math.sign(delta), [
      ...phaseBounds.values(),
    ]);
    if (nextDelta === undefined) break;
    candidate =
      candidate.kind === 'slide'
        ? { ...candidate, deltaFrames: nextDelta }
        : { ...candidate, frameIndex: originalFrame + sign * nextDelta };
  }
  throw new CommandError(
    'COMMAND_VALIDATION_SOURCE_BOUNDARY',
    'No legal frame was found for the displaced clips.',
  );
}

/**
 * The OPS-01 editor session surface a gesture needs. `EditorSession` satisfies it,
 * so gestures land on the same Undo/Redo stack, durable log and project revision
 * as every other edit.
 */
export interface TimelineEditSink {
  readonly timelineProject: SpikeProject;
  readonly visualProject?: Pick<JoyProjectV1, 'assets' | 'transitions'> &
    Partial<Pick<JoyProjectV1, 'pluginData' | 'schemaVersion'>>;
  readonly projectRevisionId: string;
  readonly offlineAssets?: ReadonlySet<string> | undefined;
  dispatchTimeline(transaction: CommandTransaction): SpikeProject;
}

export class TimelineGestureConflictError extends Error {
  readonly code = 'PROJECT_REVISION_CONFLICT';
  constructor(expected: string, actual: string) {
    super(`timeline gesture expected revision ${expected} but the project is at ${actual}`);
    this.name = 'TimelineGestureConflictError';
  }
}

/** Compile against the live project and dispatch as one shared history step. */
export function dispatchTimelineEditGesture(
  sink: TimelineEditSink,
  compositionId: string,
  gesture: TimelineEditGesture,
  expectedRevisionId?: string,
): SpikeProject {
  if (expectedRevisionId !== undefined && expectedRevisionId !== sink.projectRevisionId) {
    throw new TimelineGestureConflictError(expectedRevisionId, sink.projectRevisionId);
  }
  return sink.dispatchTimeline(
    compileTimelineEditGesture(
      sink.timelineProject,
      compositionId,
      gesture,
      sink.visualProject?.assets,
      sink.visualProject
        ? { ...sink.visualProject, pluginData: sink.visualProject.pluginData ?? {} }
        : undefined,
      sink.offlineAssets,
    ),
  );
}

export interface TimelineMarquee {
  readonly startUs: number;
  readonly endUs: number;
  readonly trackIds: readonly string[];
}

/**
 * Clips a marquee touches, in track then time order. `add` unions with the current
 * selection and `toggle` flips membership. Selection is view state; the edits it
 * feeds (delete, nudge, gestures) go through the shared stack.
 */
export function marqueeSelectClipIds(
  composition: SpikeProject['compositions'][string],
  marquee: TimelineMarquee,
  current: readonly string[] = [],
  mode: 'replace' | 'add' | 'toggle' = 'replace',
): string[] {
  const startUs = Math.min(marquee.startUs, marquee.endUs);
  const endUs = Math.max(marquee.startUs, marquee.endUs);
  const rows = new Set(marquee.trackIds);
  const hit = [...composition.tracks]
    .filter((track) => rows.has(track.id))
    .sort((left, right) => left.order - right.order)
    .flatMap((track) =>
      [...track.clips]
        .filter((clip) => clip.startUs < endUs && clip.startUs + clip.durationUs > startUs)
        .sort((left, right) => left.startUs - right.startUs)
        .map((clip) => clip.id),
    );
  if (mode === 'replace') return hit;
  if (mode === 'add') return [...current, ...hit.filter((id) => !current.includes(id))];
  const hitSet = new Set(hit);
  return [...current.filter((id) => !hitSet.has(id)), ...hit.filter((id) => !current.includes(id))];
}
