import type { ReactNode } from 'react';
import { UI_ICONS } from './ui-icons.js';

/** Shared inline SVG icon set for common editor buttons (WP-16 UI pass). */

function Svg({ children, size = 14 }: { readonly children: ReactNode; readonly size?: number }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

/** Grip for a draggable item. */
export function GripIcon() {
  return (
    <Svg>
      <circle cx="5" cy="4" r="0.7" fill="currentColor" stroke="none" />
      <circle cx="11" cy="4" r="0.7" fill="currentColor" stroke="none" />
      <circle cx="5" cy="8" r="0.7" fill="currentColor" stroke="none" />
      <circle cx="11" cy="8" r="0.7" fill="currentColor" stroke="none" />
      <circle cx="5" cy="12" r="0.7" fill="currentColor" stroke="none" />
      <circle cx="11" cy="12" r="0.7" fill="currentColor" stroke="none" />
    </Svg>
  );
}

/** 24×24 PNG masked to currentColor (matches dockview panel tabs). */
export function PngMaskIcon({ src, size = 14 }: { readonly src: string; readonly size?: number }) {
  return (
    <span
      className="png-mask-icon"
      style={{
        width: size,
        height: size,
        WebkitMaskImage: `url(${src})`,
        maskImage: `url(${src})`,
      }}
      aria-hidden="true"
    />
  );
}

/** The transport controls are drawn like the rest of the set: an outline,
 *  not a filled shape, so every glyph in the app has the same weight. */
export function PlayIcon() {
  return (
    <Svg>
      <path d="M5.25 3.25 12 8l-6.75 4.75Z" />
    </Svg>
  );
}

export function PauseIcon() {
  return (
    <Svg>
      <rect x="3.75" y="2.75" width="2.75" height="10.5" rx="0.75" />
      <rect x="9.5" y="2.75" width="2.75" height="10.5" rx="0.75" />
    </Svg>
  );
}

export function SkipBackIcon() {
  return (
    <Svg>
      <path d="M4 3v10" />
      <path d="M13 3.5 6 8l7 4.5Z" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function SkipForwardIcon() {
  return (
    <Svg>
      <path d="M12 3v10" />
      <path d="M3 3.5 10 8l-7 4.5Z" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function UndoIcon() {
  return (
    <Svg>
      <path d="M6.5 3 3 6.5 6.5 10" />
      <path d="M3 6.5h6a4 4 0 0 1 0 8H7" />
    </Svg>
  );
}

export function RedoIcon() {
  return (
    <Svg>
      <path d="M9.5 3 13 6.5 9.5 10" />
      <path d="M13 6.5H7a4 4 0 0 0 0 8h2" />
    </Svg>
  );
}

export function ScissorsIcon() {
  return (
    <Svg>
      <circle cx="4" cy="4" r="1.8" />
      <circle cx="4" cy="12" r="1.8" />
      <path d="m5.5 5.2 8 7.3M5.5 10.8l8-7.3" />
    </Svg>
  );
}

export function TrashIcon() {
  return (
    <Svg>
      <path d="M2.5 4.5h11M6.5 2.5h3M4 4.5l.8 9h6.4l.8-9" />
      <path d="M6.5 7v4M9.5 7v4" />
    </Svg>
  );
}

export function FolderIcon() {
  return (
    <Svg>
      <path d="M2 3.5a1 1 0 0 1 1-1h3.5l1.5 2H13a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-9Z" />
    </Svg>
  );
}

export function FolderPlusIcon() {
  return (
    <Svg>
      <path d="M2 3.5a1 1 0 0 1 1-1h3.5l1.5 2H13a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-9Z" />
      <path d="M8 7.25v3.5M6.25 9h3.5" />
    </Svg>
  );
}

/** Local media import: media frame with a + badge (distinct from web upload/export arrows). */
export function ImportMediaIcon() {
  return (
    <Svg>
      <path d="M8.5 13H3.5a1.5 1.5 0 0 1-1.5-1.5v-7A1.5 1.5 0 0 1 3.5 3h9A1.5 1.5 0 0 1 14 4.5V8" />
      <path d="m2.3 10.7 2.8-2.8a1 1 0 0 1 1.4 0l1.7 1.7" />
      <circle cx="5.75" cy="5.75" r="0.9" fill="currentColor" stroke="none" />
      <path d="M12.25 9.75v4.5M10 12h4.5" />
    </Svg>
  );
}

/** Open a local folder in the operating system's file explorer. */
export function ExternalOpenIcon() {
  return (
    <Svg>
      <path d="M9.5 2.5h4v4" />
      <path d="M13.5 2.5 8 8" />
      <path d="M12.5 9v3a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 12V5A1.5 1.5 0 0 1 4 3.5h3" />
    </Svg>
  );
}

export function TrimIcon() {
  return (
    <Svg>
      <path d="M13 2.5v11" />
      <rect x="2.5" y="5.5" width="8" height="5" rx="0.5" />
      <path d="m10.5 8 2.5 0" />
    </Svg>
  );
}

export function ExportIcon() {
  return (
    <Svg>
      <path d="M8 10V2.5M5 5l3-3 3 3" />
      <path d="M2.5 9.5v4h11v-4" />
    </Svg>
  );
}

export function CommandIcon() {
  return (
    <Svg>
      <path d="M5.5 5.5h5v5h-5Z" />
      <path d="M5.5 5.5H4a1.5 1.5 0 1 1 1.5-1.5Zm5 0H12a1.5 1.5 0 1 0-1.5-1.5Zm0 5H12a1.5 1.5 0 1 1-1.5 1.5Zm-5 0H4a1.5 1.5 0 1 0 1.5 1.5Z" />
    </Svg>
  );
}

/** Platform-neutral Command Palette icon (`>_`) used in top chrome instead of macOS `⌘`. */
export function CommandPaletteIcon() {
  return (
    <Svg>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="m5 6.5 2 1.75L5 10" />
      <path d="M8.5 10H11" />
    </Svg>
  );
}

/** Crisp Joy Code toggle icon replacing raw `JC` shorthand in top chrome. */
export function JoyCodeToggleIcon() {
  return (
    <Svg>
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M10 2.5v11" />
      <path d="M6.2 5.4c.25 1.05.75 1.55 1.8 1.8-1.05.25-1.55.75-1.8 1.8-.25-1.05-.75-1.55-1.8-1.8 1.05-.25 1.55-.75 1.8-1.8Z" />
    </Svg>
  );
}

export function LockIcon() {
  return (
    <Svg>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
    </Svg>
  );
}

export function MuteIcon() {
  return (
    <Svg>
      <path d="M2.5 6.2h2.2L8.2 3.5v9L4.7 9.8H2.5Z" />
      <path d="m10.2 6.2 4.1 4.1M14.3 6.2l-4.1 4.1" />
    </Svg>
  );
}

export function SpeakerOnIcon() {
  return (
    <Svg>
      <path d="M2.5 6.2h2.2L8.2 3.5v9L4.7 9.8H2.5Z" />
      <path d="M10.5 6.2a2.6 2.6 0 0 1 0 3.6" />
      <path d="M12.2 4.6a4.8 4.8 0 0 1 0 6.8" />
    </Svg>
  );
}

/**
 * Classic timeline mark: staggered clips with the playhead scrubbing over them.
 *
 * Used by the main Timeline dock tab and Motion Studio's timeline toggle.
 * Drawn on the 16px grid rather than downsampled from raster art — at tab size
 * a resampled bitmap turns 1px strokes to mush, which is why the tab strip
 * prefers inline SVG over the PNG masks.
 */
export function TimelineClassicIcon() {
  return (
    <Svg>
      <rect x="1.6" y="2.6" width="7.6" height="3" rx="0.9" />
      <rect x="5" y="6.5" width="9.4" height="3" rx="0.9" />
      <rect x="2.6" y="10.4" width="7.8" height="3" rx="0.9" />
      <path d="M8 1.2v13.6" />
    </Svg>
  );
}

/** Minimal outlined T for the native editable text panel. */
export function TextTabIcon() {
  return (
    <Svg size={16}>
      <path d="M3 3.5h10M8 3.5v9" />
      <path d="M5.5 12.5h5" />
    </Svg>
  );
}

export function SoloIcon({ active = false }: { readonly active?: boolean } = {}) {
  return (
    <Svg>
      {active && (
        <rect x="1" y="1" width="14" height="14" rx="3" fill="currentColor" stroke="none" />
      )}
      <path
        d="M10.8 4.7C10.2 4.2 9.2 4 8.2 4c-1.6 0-2.7.7-2.7 1.9C5.5 9 11 6.7 11 10c0 1.3-1.3 2-3 2-1.2 0-2.3-.4-3-1"
        stroke={active ? 'var(--joy-bg-inset, #191919)' : 'currentColor'}
      />
    </Svg>
  );
}

export function SaveIcon() {
  return (
    <Svg>
      <path d="M2.5 2.5h9l2 2v9h-11Z" />
      <path d="M5 2.5V6h6V2.5M5 13.5V9.5h6v4" />
    </Svg>
  );
}

export function CheckIcon() {
  return (
    <Svg>
      <path d="m2.5 8.5 3.5 3.5 7.5-8" />
    </Svg>
  );
}

export function CloseIcon() {
  return (
    <Svg>
      <path d="m3.5 3.5 9 9M12.5 3.5l-9 9" />
    </Svg>
  );
}

export function InfoIcon() {
  return (
    <Svg>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 7.2V11.5" />
      <circle cx="8" cy="5" r="0.7" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function PlusIcon() {
  return <PngMaskIcon src={UI_ICONS.add} />;
}

/** Crisp 16px stroke plus matching FolderIcon on Projects Library action tiles (V122-05). */
export function PlusLargeIcon() {
  return (
    <Svg>
      <path d="M8 2.75v10.5M2.75 8h10.5" />
    </Svg>
  );
}

/** Saved project document icon distinguishing Open saved project from Open project folder (V122-05). */
export function OpenFileIcon() {
  return (
    <Svg>
      <path d="M4 2.5h5.25L12.5 5.75v7.75a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" />
      <path d="M9 2.5V6h3.5" />
      <path d="M6 9.5h4M8.25 7.75 10 9.5l-1.75 1.75" />
    </Svg>
  );
}

/** Layout toggle glyph for Compact layout (never an ambiguous bare + sign, V122-12). */
export function CompactLayoutIcon({ active }: { readonly active: boolean }) {
  return (
    <Svg>
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.5" />
      <path d={active ? 'M5.5 2.75v10.5M2.25 8h11.5' : 'M2.25 9.25h11.5'} />
    </Svg>
  );
}

/** A shelf of books — the Library panel. Drawn on the app's 16 px grid with
 *  a 1.5 px stroke, like the rest of the set. */
export function LibraryIcon() {
  return (
    <Svg size={16}>
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.25" />
      <path d="M6 2.75v10.5M10 2.75v10.5M2.25 6.5h11.5" />
    </Svg>
  );
}

export function DownloadIcon() {
  return (
    <Svg>
      <path d="M8 2.5V10M5 7l3 3 3-3" />
      <path d="M2.5 11.5v2h11v-2" />
    </Svg>
  );
}

export function UploadIcon() {
  return (
    <Svg>
      <path d="M8 10.5V3M5 6l3-3 3 3" />
      <path d="M2.5 11.5v2h11v-2" />
    </Svg>
  );
}

export function MicIcon() {
  return (
    <Svg>
      <rect x="5.75" y="2" width="4.5" height="7" rx="2.25" />
      <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0" />
      <path d="M8 12v2.25M5.5 14.25h5" />
    </Svg>
  );
}

export function VoiceIcon() {
  return <SpeakerOnIcon />;
}

export function EffectsUiIcon() {
  return <PngMaskIcon src={UI_ICONS.effects} />;
}

export function TransitionUiIcon() {
  return <PngMaskIcon src={UI_ICONS.transition} />;
}

export function AiEffectIcon() {
  return <PngMaskIcon src={UI_ICONS.agentAi} />;
}

/** The real gear for "settings". Sized like the 16 px vector icons it sits beside. */
/** A true vector gear: eight teeth around a centre hole, drawn in the same 16-unit stroke style as the other icons. */
export function SettingsGearIcon({ size = 16 }: { readonly size?: number }) {
  return (
    <Svg size={size}>
      <path d="M7.06 3.09 7.22 1.45H8.78L8.94 3.09 10.81 3.86 12.09 2.82 13.18 3.91 12.14 5.19 12.91 7.06 14.55 7.22V8.78L12.91 8.94 12.14 10.81 13.18 12.09 12.09 13.18 10.81 12.14 8.94 12.91 8.78 14.55H7.22L7.06 12.91 5.19 12.14 3.91 13.18 2.82 12.09 3.86 10.81 3.09 8.94 1.45 8.78V7.22L3.09 7.06 3.86 5.19 2.82 3.91 3.91 2.82 5.19 3.86Z" />
      <circle cx="8" cy="8" r="2.1" />
    </Svg>
  );
}

/** Three small controls — a crisp vector affordance for runtime tuning. */
export function TuningIcon() {
  return (
    <Svg size={16}>
      <path d="M3 2.5v11M8 2.5v11M13 2.5v11" />
      <path d="M1.75 5.25h2.5M6.75 9.25h2.5M11.75 6.75h2.5" />
      <circle cx="3" cy="5.25" r="1.25" />
      <circle cx="8" cy="9.25" r="1.25" />
      <circle cx="13" cy="6.75" r="1.25" />
    </Svg>
  );
}

export function CameraUiIcon() {
  return <PngMaskIcon src={UI_ICONS.camera} />;
}

export function GridUiIcon() {
  return <PngMaskIcon src={UI_ICONS.grid} />;
}

/** Four squares: large previews (the Projects page Grid view). */
export function GridLargeIcon() {
  return (
    <Svg>
      <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="0.5" />
      <rect x="9" y="2.5" width="4.5" height="4.5" rx="0.5" />
      <rect x="2.5" y="9" width="4.5" height="4.5" rx="0.5" />
      <rect x="9" y="9" width="4.5" height="4.5" rx="0.5" />
    </Svg>
  );
}

/** Nine small squares: the compact grid. */
export function GridDenseIcon() {
  return (
    <Svg>
      <rect x="2.5" y="2.5" width="3" height="3" />
      <rect x="6.5" y="2.5" width="3" height="3" />
      <rect x="10.5" y="2.5" width="3" height="3" />
      <rect x="2.5" y="6.5" width="3" height="3" />
      <rect x="6.5" y="6.5" width="3" height="3" />
      <rect x="10.5" y="6.5" width="3" height="3" />
      <rect x="2.5" y="10.5" width="3" height="3" />
      <rect x="6.5" y="10.5" width="3" height="3" />
      <rect x="10.5" y="10.5" width="3" height="3" />
    </Svg>
  );
}

export function ImageIcon() {
  return (
    <Svg>
      <rect x="2.5" y="3" width="11" height="10" rx="1" />
      <circle cx="5.7" cy="6.2" r="1.1" />
      <path d="m2.5 11 3.3-3 2.7 2.5L11 8l2.5 3" />
    </Svg>
  );
}

export function VideoIcon() {
  return (
    <Svg>
      <rect x="2.5" y="3.5" width="8" height="9" rx="1" />
      <path d="M10.5 6.5 13.5 4.5v7L10.5 9.5Z" />
    </Svg>
  );
}

/** Speaker cone + waves — used for Audio category / audio affordances. */
export function AudioIcon() {
  return <SpeakerOnIcon />;
}

/** Beamed eighth-notes — distinguishes audio track headers from the Mute speaker control. */
export function MusicNoteIcon() {
  return (
    <Svg>
      <path d="M6 12.25V4.25l7-1.5v8" />
      <circle cx="4.25" cy="12.25" r="1.75" />
      <circle cx="11.25" cy="10.75" r="1.75" />
    </Svg>
  );
}

/** Framed waveform/processor — used for the local audio Worker status. */
export function AudioWorkerIcon() {
  return (
    <Svg size={16}>
      <rect x="1.75" y="2.5" width="12.5" height="11" rx="1.25" />
      <path d="M3.25 8h1.3l1.1-2.7L7 11.4l1.45-6.7 1.4 5 1-1.7h1.55" />
    </Svg>
  );
}

/** Connected path nodes — used for choosing an ordered workflow. */
export function WorkflowPathIcon() {
  return (
    <Svg size={16}>
      <circle cx="3" cy="8" r="1.5" />
      <circle cx="8" cy="8" r="1.5" />
      <circle cx="13" cy="8" r="1.5" />
      <path d="M4.5 8h2M9.5 8h2M8 3.25v3.25M8 9.5v3.25" />
    </Svg>
  );
}

/** Rectangular compute card — used for the editable runtime device. */
export function DeviceProcessorIcon() {
  return (
    <Svg size={16}>
      <rect x="2.5" y="2.75" width="11" height="10.5" rx="1.25" />
      <path d="M5 2.75V1.5M8 2.75V1.5M11 2.75V1.5M5 13.25v1.25M8 13.25v1.25M11 13.25v1.25" />
      <rect x="4.25" y="5" width="4.5" height="4.5" rx="0.6" />
      <path d="M10.25 5.25H12M10.25 7.25H12M10.25 9.25H12M4.25 11.25h4.5" />
      <circle cx="10.75" cy="11.25" r="0.55" fill="currentColor" stroke="none" />
    </Svg>
  );
}

/** Open folder/storage — used for runtime settings and the model cache. */
export function StorageFolderIcon() {
  return (
    <Svg size={16}>
      <path d="M2 5.5V4h4l1.4 1.5H14v8.5H2Z" />
      <path d="M2 6.25h12" />
    </Svg>
  );
}

export function RefreshIcon() {
  return (
    <Svg>
      <path d="M13 8a5 5 0 1 1-1.5-3.6" />
      <path d="M13 2.5V5h-2.5" />
    </Svg>
  );
}

export function SearchIcon() {
  return (
    <Svg>
      <circle cx="7" cy="7" r="4.25" />
      <path d="m10.2 10.2 3.3 3.3" />
    </Svg>
  );
}

export function FilterIcon() {
  return (
    <Svg>
      <path d="M2.5 3.5h11l-4 4.5V12.5l-3 1.5V8Z" />
    </Svg>
  );
}

export function UserIcon() {
  return (
    <Svg>
      <circle cx="8" cy="5" r="2.8" />
      <path d="M2.8 13.5a5.2 5.2 0 0 1 10.4 0" />
    </Svg>
  );
}

export function LogoutIcon() {
  return (
    <Svg>
      <path d="M6.5 2.5H3v11h3.5" />
      <path d="M10 5l3 3-3 3M13 8H6" />
    </Svg>
  );
}

export function ListIcon() {
  return (
    <Svg>
      <path d="M5.5 4h8M5.5 8h8M5.5 12h8" />
      <path d="M2.5 4h.01M2.5 8h.01M2.5 12h.01" strokeWidth="2" />
    </Svg>
  );
}

export function CloudIcon() {
  return (
    <Svg>
      <path d="M4.5 12.5a3 3 0 0 1-.4-6A4 4 0 0 1 12 7.6a2.5 2.5 0 0 1-.5 4.9Z" />
    </Svg>
  );
}

export function BadgeIcon() {
  return (
    <Svg>
      <path d="M13.5 2.5H2.5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2Z" />
      <path d="M5.5 5h5M5.5 8h5M5.5 11h5" />
    </Svg>
  );
}

export function ZoomInIcon() {
  return (
    <Svg>
      <circle cx="7" cy="7" r="4.5" />
      <path d="m10.5 10.5 3 3M7 5v4M5 7h4" />
    </Svg>
  );
}

export function ZoomOutIcon() {
  return (
    <Svg>
      <circle cx="7" cy="7" r="4.5" />
      <path d="m10.5 10.5 3 3M5 7h4" />
    </Svg>
  );
}

/** Frame proportions — used by the Program Monitor canvas-aspect selector. */
export function AspectRatioIcon() {
  return (
    <Svg>
      <rect x="2" y="4" width="12" height="8" rx="1" />
      <path d="M5 6.5h6M5 9.5h3" />
    </Svg>
  );
}

export function FitWidthIcon() {
  return <PngMaskIcon src={UI_ICONS.timelineFitWidth} size={16} />;
}

export function DuplicateIcon() {
  return (
    <Svg>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1" />
      <path d="M10.5 5.5V3.5H2.5v8h2" />
    </Svg>
  );
}

export function MoreVerticalIcon() {
  return (
    <Svg>
      <circle cx="8" cy="3.5" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="12.5" r="1.1" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function SpeedIcon() {
  return (
    <Svg>
      <path d="M3 12.5a6.5 6.5 0 1 1 10 0" />
      <path d="M8 12.5 10.5 7" />
      <circle cx="8" cy="12.5" r="1" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function FreezeIcon() {
  return (
    <Svg>
      <path d="M8 2.5v11M4.5 4.5 8 8l3.5-3.5M4.5 11.5 8 8l3.5 3.5M2.5 8h11" />
    </Svg>
  );
}

export function SelectIcon() {
  return (
    <Svg>
      <path d="M3.5 2.5 7 13.5l2-4 4-2Z" />
    </Svg>
  );
}

export function ProjectsIcon() {
  return <PngMaskIcon src={UI_ICONS.assets} />;
}

export function MarkerIcon() {
  return <PngMaskIcon src={UI_ICONS.marker} />;
}

export function TimelineMarkerIcon() {
  return <PngMaskIcon src={UI_ICONS.markerTimeline} size={16} />;
}

export function FlowProvenanceIcon() {
  return <PngMaskIcon src={UI_ICONS.flow} size={12} />;
}

export function ProgramOutputIcon() {
  return <PngMaskIcon src={UI_ICONS.programOutput} size={12} />;
}

export function TimelineVideoTrackIcon({ size = 14 }: { readonly size?: number } = {}) {
  return <PngMaskIcon src={UI_ICONS.timelineVideo} size={size} />;
}

export function TimelineAudioTrackIcon() {
  return <PngMaskIcon src={UI_ICONS.timelineAudio} size={14} />;
}

export function TimelineScriptTrackIcon() {
  return <PngMaskIcon src={UI_ICONS.timelineScript} size={14} />;
}

export function CopyIcon() {
  return (
    <Svg>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1" />
      <path d="M10.5 5.5V3.5H2.5v8h2" />
    </Svg>
  );
}

export function PasteIcon() {
  return (
    <Svg>
      <path d="M5.5 3.5h5v2h-5Z" />
      <path d="M4 4.5h8v10H4Z" />
      <path d="M6.5 8.5h3M6.5 11h3" />
    </Svg>
  );
}

/** Cut: two clip blocks pulled apart over a dashed seam. Not the Split scissors. */
export function CutIcon() {
  return (
    <Svg>
      <rect x="2" y="4" width="4.5" height="8" rx="1" />
      <rect x="9.5" y="4" width="4.5" height="8" rx="1" />
      <path d="M8 2.5v1.5M8 12v1.5" />
    </Svg>
  );
}

export function KeyPrevIcon() {
  return (
    <Svg>
      <path d="M13 8H5.5M8 4.5 4.5 8 8 11.5" />
      <rect
        x="2"
        y="6.5"
        width="2.2"
        height="3"
        transform="rotate(45 3.1 8)"
        fill="currentColor"
        stroke="none"
      />
    </Svg>
  );
}

export function KeyNextIcon() {
  return (
    <Svg>
      <path d="M3 8h7.5M8 4.5 11.5 8 8 11.5" />
      <rect
        x="11.5"
        y="6.5"
        width="2.2"
        height="3"
        transform="rotate(45 12.6 8)"
        fill="currentColor"
        stroke="none"
      />
    </Svg>
  );
}

export function InterpHoldIcon() {
  return (
    <Svg>
      <path d="M2.5 11.5h5V4.5h5.5" />
    </Svg>
  );
}

export function InterpLinearIcon() {
  return (
    <Svg>
      <path d="M2.5 12.5 13.5 3.5" />
      <circle cx="2.5" cy="12.5" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="13.5" cy="3.5" r="1.2" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function InterpEasedIcon() {
  return (
    <Svg>
      <path d="M2.5 12.5C5 12.5 5 3.5 8 3.5s3 9 5.5 9" />
      <circle cx="2.5" cy="12.5" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="13.5" cy="12.5" r="1.1" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function InterpBezierIcon() {
  return (
    <Svg>
      <path d="M2.5 12.5C5 4 11 12 13.5 3.5" />
      <path d="M2.5 12.5 5 6M13.5 3.5 11 9" />
      <circle cx="2.5" cy="12.5" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="13.5" cy="3.5" r="1.1" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function GainIcon() {
  return <PngMaskIcon src={UI_ICONS.gain} />;
}

export function LiftIcon() {
  return <PngMaskIcon src={UI_ICONS.lift} />;
}

export function GammaIcon() {
  return <PngMaskIcon src={UI_ICONS.gamma} />;
}

export function BrightnessIcon() {
  return <PngMaskIcon src={UI_ICONS.brightness} />;
}

export function SaturationIcon() {
  return <PngMaskIcon src={UI_ICONS.saturation} />;
}

export function ContrastIcon() {
  return <PngMaskIcon src={UI_ICONS.contrast} />;
}

export function InvertColorIcon() {
  return <PngMaskIcon src={UI_ICONS.invertColor} />;
}

export function BlendIcon() {
  return <PngMaskIcon src={UI_ICONS.blend} />;
}

export function CropIcon() {
  return (
    <Svg>
      <path d="M4 1.5v9a1.5 1.5 0 0 0 1.5 1.5h9M1.5 4h9A1.5 1.5 0 0 1 12 5.5v9" />
    </Svg>
  );
}

export function FullscreenIcon() {
  return <PngMaskIcon src={UI_ICONS.fullscreen} />;
}

export function EditIcon() {
  return <PngMaskIcon src={UI_ICONS.edit} />;
}

export function PanIcon() {
  return (
    <Svg>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 8h5.5M8 2.5v5.5" />
      <circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function FadeInIcon() {
  return (
    <Svg>
      <path
        d="M2.5 12.5 13.5 12.5 13.5 3.5Z"
        fill="currentColor"
        fillOpacity="0.35"
        stroke="currentColor"
      />
    </Svg>
  );
}

export function FadeOutIcon() {
  return (
    <Svg>
      <path
        d="M13.5 12.5 2.5 12.5 2.5 3.5Z"
        fill="currentColor"
        fillOpacity="0.35"
        stroke="currentColor"
      />
    </Svg>
  );
}

export function BlurIcon() {
  return <PngMaskIcon src={UI_ICONS.blur} />;
}

export function GlowIcon() {
  return (
    <Svg>
      <circle cx="8" cy="8" r="2.2" fill="currentColor" stroke="none" />
      <path d="M8 2.5v2M8 11.5v2M2.5 8h2M11.5 8h2M4.2 4.2l1.4 1.4M10.4 10.4l1.4 1.4M11.8 4.2l-1.4 1.4M5.6 10.4l-1.4 1.4" />
    </Svg>
  );
}

export function ShadowIcon() {
  return (
    <Svg>
      <rect x="3" y="3" width="7" height="7" rx="1" />
      <path d="M7 10.5h5.5v5.5H7Z" opacity="0.45" />
    </Svg>
  );
}

export function VignetteIcon() {
  return (
    <Svg>
      <rect x="2.5" y="3" width="11" height="10" rx="1" />
      <ellipse cx="8" cy="8" rx="3.2" ry="2.6" />
    </Svg>
  );
}

export function SharpenIcon() {
  return (
    <Svg>
      <path d="M8 2.5 13.5 13.5h-11Z" />
      <path d="M8 6.5v4" />
    </Svg>
  );
}

export function GrainIcon() {
  return (
    <Svg>
      <path
        d="M3.5 4.5h.01M6.5 5.5h.01M10 4h.01M13 5.5h.01M4.5 8h.01M8 8.5h.01M11.5 7.5h.01M3.5 11.5h.01M7 12h.01M10.5 11h.01M13 12.5h.01"
        strokeWidth="2"
      />
    </Svg>
  );
}

export function ColorWheelIcon() {
  return (
    <Svg>
      <circle cx="8" cy="8" r="5.25" />
      <path d="M8 2.75v3.6M3.45 10.625l3.1-1.8M12.55 10.625l-3.1-1.8" />
      <circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none" />
    </Svg>
  );
}

/** A speaker with a plus: add an audio track. */
export function AudioTrackAddIcon() {
  return (
    <Svg>
      <path d="M1.8 6.2H4L7.2 3.6v8.8L4 9.8H1.8Z" />
      <path d="M11.5 5.5v5M9 8h5" />
    </Svg>
  );
}

export function TrackAddIcon() {
  return (
    <Svg>
      <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h7" />
      <path d="M12 10v4M10 12h4" />
    </Svg>
  );
}

export function AutoCaptionIcon() {
  return (
    <Svg>
      <rect x="2.5" y="4" width="11" height="7" rx="1" />
      <path d="M5 7.5h6M5.5 10h3" />
      <path d="M6 13.5 8 11l2 2.5" />
    </Svg>
  );
}

/** Burn-in captions into program/export frames. */
export function BurnInIcon() {
  return (
    <Svg>
      <rect x="2.5" y="3" width="11" height="8" rx="1" />
      <path d="M4.5 12.5h7" />
      <path d="M5 6.5h6M5.5 9h4" />
    </Svg>
  );
}

/** JOY Clean caption preset. */
export function CaptionCleanIcon() {
  return (
    <Svg>
      <path d="M3 11.5h10" />
      <path d="M5 8.5h6" />
    </Svg>
  );
}

/** JOY Karaoke Pop caption preset. */
export function CaptionKaraokeIcon() {
  return (
    <Svg>
      <path d="M3 11.5h10" />
      <path d="M5 8.5h3.5" strokeWidth="2" />
      <path d="M9 8.5h2" />
    </Svg>
  );
}

/** JOY RTL Classic caption preset. */
export function CaptionRtlIcon() {
  return (
    <Svg>
      <path d="M13 11.5H3" />
      <path d="M11 8.5H5" />
      <path d="M12.5 5.5 10 8l2.5 2.5" />
    </Svg>
  );
}

export function LanguageIcon({ label }: { readonly label: string }) {
  return (
    <Svg>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M3.5 8h9M8 2.5c1.8 1.8 2.7 3.6 2.7 5.5S9.8 11.7 8 13.5C6.2 11.7 5.3 9.9 5.3 8S6.2 4.3 8 2.5Z" />
      <title>{label}</title>
    </Svg>
  );
}

export function ReelsIcon() {
  return (
    <Svg>
      <rect x="5" y="2.5" width="6" height="11" rx="1" />
      <path d="M6.5 4.5h3M6.5 11.5h3" />
    </Svg>
  );
}

export function YoutubeIcon() {
  return (
    <Svg>
      <rect x="2.5" y="4.5" width="11" height="7" rx="1.5" />
      <path d="M7 6.5 10.5 8 7 9.5Z" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function HighBitrateIcon() {
  return (
    <Svg>
      <path d="M2.5 11.5 5.5 4.5 8 11.5 10.5 4.5 13.5 11.5" />
    </Svg>
  );
}

export function MasterBusIcon() {
  return (
    <Svg>
      <path d="M8 2.5v6.5" />
      <circle cx="8" cy="11.5" r="2" />
      <path d="M4 5.5h8" />
    </Svg>
  );
}

export function DissolveIcon() {
  return (
    <Svg>
      <path d="M2.5 13.5 7 3.5h4.5L13.5 13.5Z" />
    </Svg>
  );
}

export function WipeIcon() {
  return (
    <Svg>
      <path d="M2.5 3.5h9v9h-9Z" />
      <path
        d="M13.5 3.5v9h-3.5l3.5-9Z"
        fill="currentColor"
        fillOpacity="0.35"
        stroke="currentColor"
      />
    </Svg>
  );
}

export function SlideIcon() {
  return (
    <Svg>
      <path d="M2.5 8h9M8 2.5v9" />
      <path d="M7 4.5 4.5 7 7 9.5ZM11 10.5 13.5 8 11 5.5Z" />
    </Svg>
  );
}

export function KeyframeNoneIcon() {
  return (
    <Svg size={14}>
      <path d="M8 3 13 8 8 13 3 8Z" />
    </Svg>
  );
}

export function KeyframeActiveIcon() {
  return (
    <Svg size={14}>
      <path d="M8 3 13 8 8 13 3 8Z" fill="currentColor" stroke="currentColor" strokeWidth="1" />
    </Svg>
  );
}

export function KeyframeBetweenIcon() {
  return (
    <Svg size={14}>
      <path d="M8 3 13 8 8 13 3 8Z" />
    </Svg>
  );
}

export function StarIcon() {
  return (
    <Svg size={14}>
      <path d="M8 1.5 10.2 6l5 .7-3.6 3.5.9 5L8 12.5 3.5 15.2l.9-5L.8 6.7l5-.7Z" />
    </Svg>
  );
}

export function StarFilledIcon() {
  return (
    <Svg size={14}>
      <path
        d="M8 1.5 10.2 6l5 .7-3.6 3.5.9 5L8 12.5 3.5 15.2l.9-5L.8 6.7l5-.7Z"
        fill="currentColor"
      />
    </Svg>
  );
}

export function ChevronLeftIcon() {
  return (
    <Svg size={16}>
      <path d="M10.5 3.5 5 8l5.5 4.5" />
    </Svg>
  );
}

export function ChevronRightIcon() {
  return (
    <Svg size={16}>
      <path d="M5.5 3.5 11 8l-5.5 4.5" />
    </Svg>
  );
}

export function EyeIcon() {
  return (
    <Svg size={14}>
      <path d="M1.5 8s2.5-4.5 6.5-4.5 6.5 4.5 6.5 4.5-2.5 4.5-6.5 4.5S1.5 8 1.5 8Z" />
      <circle cx="8" cy="8" r="1.5" />
    </Svg>
  );
}

export function EyeOffIcon() {
  return (
    <Svg size={14}>
      <path d="M2.5 2.5 13.5 13.5M6 6l.5-.5a3 3 0 0 1 4.7 3.7" />
      <path d="M1.5 8s2.5-4.5 6.5-4.5h.5m4 1.5.5.5s-2.5 4.5-6.5 4.5h-.5m-1-1.5-.5-.5" />
    </Svg>
  );
}

export function UnlockIcon() {
  return (
    <Svg size={14}>
      <rect x="3.5" y="6.5" width="9" height="7" rx="1" />
      <path d="M5.5 6.5v-2a2.5 2.5 0 0 1 5 0v1M9.5 10.5v-1" />
    </Svg>
  );
}

export function LayersIcon() {
  return <PngMaskIcon src={UI_ICONS.layers} size={16} />;
}

export function VerticalViewIcon() {
  return (
    <span style={{ display: 'inline-flex', transform: 'rotate(90deg)' }}>
      <PngMaskIcon src={UI_ICONS.wideView} size={14} />
    </span>
  );
}

export function WideViewIcon() {
  return <PngMaskIcon src={UI_ICONS.wideView} size={14} />;
}

export function SlidersIcon() {
  return <PngMaskIcon src={UI_ICONS.inspect} size={16} />;
}

/** Program Monitor view options; a true SVG, independent of the dock-tab mask. */
export function MonitorViewIcon() {
  return (
    <Svg>
      <path d="M2 4h3m3 0h6M2 8h7m3 0h2M2 12h2m3 0h7" />
      <path d="M5 2.5h3v3H5zM9 6.5h3v3H9zM4 10.5h3v3H4z" />
    </Svg>
  );
}

export function CanvasIcon() {
  return (
    <Svg size={14}>
      <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" />
      <path d="M2.5 8h5l3.5 5.5" />
      <circle cx="10" cy="5.5" r="1" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function MaskIcon() {
  return (
    <Svg size={14}>
      <path d="M8 1.75c3 0 5.25 2.1 5.25 5.1 0 3.7-2.35 6.8-5.25 7.4-2.9-.6-5.25-3.7-5.25-7.4 0-3 2.25-5.1 5.25-5.1Z" />
      <path d="M5.2 7.1c.7-.55 1.5-.8 2.8-.8s2.1.25 2.8.8M6 9.5h4" />
    </Svg>
  );
}

export function SubjectIcon() {
  return (
    <Svg size={14}>
      <circle cx="8" cy="5" r="2.2" />
      <path d="M3.5 13c.45-2.5 2-3.75 4.5-3.75S12.05 10.5 12.5 13" />
      <path d="M2 4V2h2M12 2h2v2M2 12v2h2M12 14h2v-2" />
    </Svg>
  );
}

export function PointAddIcon() {
  return (
    <Svg size={14}>
      <circle cx="6" cy="8" r="2.5" />
      <path d="M11.5 3v5M9 5.5h5" />
    </Svg>
  );
}

export function PointSubtractIcon() {
  return (
    <Svg size={14}>
      <circle cx="6" cy="8" r="2.5" />
      <path d="M9 5.5h5" />
    </Svg>
  );
}

export function SelectionBoxIcon() {
  return (
    <Svg size={14}>
      <path d="M2.5 5V2.5H5M11 2.5h2.5V5M13.5 11v2.5H11M5 13.5H2.5V11" />
      <rect x="5" y="5" width="6" height="6" rx="1" />
    </Svg>
  );
}

export function TrackMaskIcon() {
  return (
    <Svg size={14}>
      <path d="M2 8h9M8.5 4.5 12 8l-3.5 3.5" />
      <circle cx="3" cy="8" r="1.25" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function SubjectMaskIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect
        x="2.25"
        y="2.25"
        width="19.5"
        height="19.5"
        rx="3.2"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <rect x="4" y="4" width="3.2" height="3.2" fill="currentColor" fillOpacity="0.34" />
      <rect x="10.4" y="4" width="3.2" height="3.2" fill="currentColor" fillOpacity="0.34" />
      <rect x="16.8" y="4" width="3.2" height="3.2" fill="currentColor" fillOpacity="0.34" />
      <rect x="7.2" y="7.2" width="3.2" height="3.2" fill="currentColor" fillOpacity="0.34" />
      <rect x="13.6" y="7.2" width="3.2" height="3.2" fill="currentColor" fillOpacity="0.34" />
      <rect x="4" y="10.4" width="3.2" height="3.2" fill="currentColor" fillOpacity="0.34" />
      <rect x="16.8" y="10.4" width="3.2" height="3.2" fill="currentColor" fillOpacity="0.34" />
      <rect x="4" y="16.8" width="3.2" height="3.2" fill="currentColor" fillOpacity="0.34" />
      <rect x="16.8" y="16.8" width="3.2" height="3.2" fill="currentColor" fillOpacity="0.34" />
      <circle cx="12" cy="8.9" r="3.1" fill="currentColor" />
      <path d="M6.8 20.6v-1.7a5.2 5.2 0 0 1 10.4 0v1.7H6.8Z" fill="currentColor" />
    </svg>
  );
}

/** Isometric scene glyph shared by Joy Code and both timeline lenses. */
export function CubeIcon() {
  return (
    <Svg size={16}>
      <path d="M8 1.75 13.5 4.8v6.4L8 14.25 2.5 11.2V4.8Z" />
      <path d="m2.75 4.95 5.25 3 5.25-3M8 7.95v6" />
    </Svg>
  );
}

export function TimelineIcon() {
  // Same glyph as the main editor Timeline dock tab.
  return <TimelineClassicIcon />;
}

export function CodeIcon() {
  return (
    <Svg size={14}>
      <path d="M4.5 4.5 1 8l3.5 3.5M11.5 4.5 15 8l-3.5 3.5M9.5 3 6 13" />
    </Svg>
  );
}

export function ChevronUpIcon() {
  return (
    <Svg size={12}>
      <path d="M3.5 10.5 8 6l4.5 4.5" />
    </Svg>
  );
}

export function ChevronDownIcon() {
  return (
    <Svg size={12}>
      <path d="M3.5 5.5 8 10l4.5-4.5" />
    </Svg>
  );
}

/**
 * Outline glyphs for the Joy Code Settings dialog (T-P06). They replace the
 * colour emoji the dialog used to show in its left list and in its accordions,
 * so the dialog reads in the app's one icon set. Same 16 px box and 1.5 px
 * stroke as the rest of the set.
 */

/** A bolt — the active model and the AI models page. */
export function BoltIcon() {
  return (
    <Svg size={16}>
      <path d="M9 1.5 3.5 9h3.75L7 14.5 12.5 7H8.75Z" />
    </Svg>
  );
}

/** A shield — execution and safety. */
export function ShieldIcon() {
  return (
    <Svg size={16}>
      <path d="M8 1.75 13.25 4v4c0 3.1-2.1 5.3-5.25 6.25C4.85 13.3 2.75 11.1 2.75 8V4Z" />
      <path d="m5.75 8 1.6 1.6L10.5 6.5" />
    </Svg>
  );
}

/** A shield with an exclamation mark — auto-approve toggle. */
export function ShieldAlertIcon({ size = 16 }: { readonly size?: number } = {}) {
  return (
    <Svg size={size}>
      <path d="M8 1.75 13.25 4v4c0 3.1-2.1 5.3-5.25 6.25C4.85 13.3 2.75 11.1 2.75 8V4Z" />
      <path d="M8 5.15v3.6" />
      <circle cx="8" cy="11.15" r="0.85" fill="currentColor" stroke="none" />
    </Svg>
  );
}

/** A spanner — tools and permissions. */
export function WrenchIcon() {
  return (
    <Svg size={16}>
      <path d="M10.4 2.2a3.6 3.6 0 0 0-4.2 4.5L2 10.9a1.35 1.35 0 0 0 1.9 1.9l4.2-4.2a3.6 3.6 0 0 0 4.5-4.2l-2 2-1.9-.5-.5-1.9Z" />
    </Svg>
  );
}

/** A test tube — the media diagnostics page. */
export function FlaskIcon() {
  return (
    <Svg size={16}>
      <path d="M6.25 1.75h3.5M7 1.75v4.1L3.6 11.4a1.4 1.4 0 0 0 1.15 2.25h6.5a1.4 1.4 0 0 0 1.15-2.25L9 5.85V1.75" />
      <path d="M4.9 9.75h6.2" />
    </Svg>
  );
}

/** A plug — the API connection accordion. */
export function PlugIcon() {
  return (
    <Svg size={16}>
      <path d="M6 1.75v3M10 1.75v3" />
      <path d="M4.25 4.75h7.5v2.5a3.75 3.75 0 0 1-3.75 3.75A3.75 3.75 0 0 1 4.25 7.25Z" />
      <path d="M8 11v3.25" />
    </Svg>
  );
}

/** A palette — the model discovery accordion. */
export function PaletteIcon() {
  return (
    <Svg size={16}>
      <path d="M8 1.75a6.25 6.25 0 0 0 0 12.5c.8 0 1.3-.5 1.3-1.2 0-.35-.15-.6-.35-.85-.2-.25-.3-.5-.3-.8 0-.7.55-1.2 1.25-1.2h1.15a3.2 3.2 0 0 0 3.2-3.2c0-2.9-2.7-5.25-6.25-5.25Z" />
      <circle cx="5.4" cy="6.4" r=".85" fill="currentColor" stroke="none" />
      <circle cx="8.2" cy="4.9" r=".85" fill="currentColor" stroke="none" />
      <circle cx="10.9" cy="6.2" r=".85" fill="currentColor" stroke="none" />
    </Svg>
  );
}

/** A coin — the cost and budget accordion. */
export function CoinIcon() {
  return (
    <Svg size={16}>
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 4.25v7.5M9.75 6.1c-.35-.6-1-.95-1.85-.95-1.05 0-1.75.5-1.75 1.3 0 .75.6 1.1 1.85 1.35 1.2.25 1.8.6 1.8 1.4 0 .85-.75 1.35-1.9 1.35-.9 0-1.6-.35-1.95-1" />
    </Svg>
  );
}

/** A hammer and wrench — the custom BYOK preset. */
export function ToolsIcon() {
  return (
    <Svg size={16}>
      <path d="M9.9 2.1a3.1 3.1 0 0 0-3.6 3.9L2 10.3a1.25 1.25 0 0 0 1.75 1.75l4.3-4.3a3.1 3.1 0 0 0 3.9-3.6l-1.8 1.8-1.6-.4-.4-1.6Z" />
      <path d="m10.6 9.4 4 4M13.2 6.8l-3.4 3.4" />
    </Svg>
  );
}

/* ────────────────────────────────────────────────────────────────────────────
   The panel glyph set (T-D09).

   One outline set: 16 px on a 16 px grid, a 1.5 px stroke, round caps and
   joins, drawn in the secondary text colour and gold only when the panel is
   the active one. Every panel gets its own glyph, so two panels in the same
   dock group never show the same picture.
   ──────────────────────────────────────────────────────────────────────────── */

/** Four tiles — the Create panel. */
export function MediaGridIcon() {
  return (
    <Svg size={16}>
      <rect x="2.5" y="2.5" width="4.75" height="4.75" rx="1" />
      <rect x="8.75" y="2.5" width="4.75" height="4.75" rx="1" />
      <rect x="2.5" y="8.75" width="4.75" height="4.75" rx="1" />
      <rect x="8.75" y="8.75" width="4.75" height="4.75" rx="1" />
    </Svg>
  );
}

/** A screen on a stand — the Program Monitor panel. */
export function MonitorIcon() {
  return (
    <Svg size={16}>
      <rect x="1.75" y="2.75" width="12.5" height="8.5" rx="1.25" />
      <path d="M8 11.25v2.5M5.5 13.75h5" />
    </Svg>
  );
}

/** Three nodes and their links — the Flow panel. */
export function FlowGraphIcon() {
  return (
    <Svg size={16}>
      <circle cx="3.75" cy="4" r="1.75" />
      <circle cx="12.25" cy="4" r="1.75" />
      <circle cx="8" cy="11.75" r="1.75" />
      <path d="M5.5 4h5M3.75 5.75 6.75 10.5M12.25 5.75 9.25 10.5" />
    </Svg>
  );
}

/** Three sliders — the Inspector panel. */
export function InspectorIcon() {
  return (
    <Svg size={16}>
      <path d="M2.25 4.25h11.5M2.25 8h11.5M2.25 11.75h11.5" />
      <circle cx="5.75" cy="4.25" r="1.6" />
      <circle cx="10.25" cy="8" r="1.6" />
      <circle cx="6.75" cy="11.75" r="1.6" />
    </Svg>
  );
}

/** A curve with a keyframe on it — the Animate panel. */
export function MotionPathIcon() {
  return (
    <Svg size={16}>
      <path d="M2 12c2.75 0 3.25-7 6-7s3.25 7 6 7" />
      <circle cx="8" cy="5" r="1.6" />
    </Svg>
  );
}

/** A camera body and its lens — the Camera panel. */
export function CameraIcon() {
  return (
    <Svg size={16}>
      <path d="M2 6.25h2.5l1.1-2h4.8l1.1 2H14v6.5H2Z" />
      <circle cx="8" cy="9.5" r="2.25" />
    </Svg>
  );
}

/** A four-point sparkle — the Enhance panel. */
export function EnhanceIcon() {
  return (
    <Svg size={16}>
      <path d="M7 2.25 8.35 5.9l3.65 1.35L8.35 8.6 7 12.25 5.65 8.6 2 7.25 5.65 5.9Z" />
      <path d="M12.25 9.75 12.85 11.4l1.65.6-1.65.6-.6 1.65-.6-1.65-1.65-.6 1.65-.6Z" />
    </Svg>
  );
}

/** A dial split down the middle — the Color panel. */
export function ColorAdjustIcon() {
  return (
    <Svg size={16}>
      <circle cx="8" cy="8" r="5.75" />
      <path d="M8 2.25v11.5" />
    </Svg>
  );
}

/** A clock with an arrow going back — the History panel. */
export function HistoryIcon() {
  return (
    <Svg size={16}>
      <path d="M3 8a5 5 0 1 0 1.6-3.65" />
      <path d="M2.5 2.75v2.5H5" />
      <path d="M8 5.25V8l2 1.25" />
    </Svg>
  );
}

/** A pulse line — the Diagnostics panel. */
export function DiagnosticsIcon() {
  return (
    <Svg size={16}>
      <path d="M1.75 8h2.75l1.5-3.75 2.5 7.5 1.5-3.75h4.25" />
    </Svg>
  );
}

/** A queue of three rows — the Jobs panel. */
export function JobsIcon() {
  return (
    <Svg size={16}>
      <circle cx="3.75" cy="4" r="1.25" />
      <circle cx="3.75" cy="8" r="1.25" />
      <circle cx="3.75" cy="12" r="1.25" />
      <path d="M7 4h6.25M7 8h6.25M7 12h4" />
    </Svg>
  );
}

/** A terminal — the Joy Code panel. */
export function AgentIcon() {
  return (
    <Svg size={16}>
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" />
      <path d="M4.75 6.25 6.75 8.25l-2 2M8.5 10.5h2.75" />
    </Svg>
  );
}

/** A film strip — the glyph of a video clip. */
export function FilmIcon() {
  return (
    <Svg size={16}>
      <rect x="1.75" y="3.25" width="12.5" height="9.5" rx="1.25" />
      <path d="M5.25 3.25v9.5M10.75 3.25v9.5" />
      <path d="M3.5 6.25h.01M3.5 9.75h.01M12.5 6.25h.01M12.5 9.75h.01" />
    </Svg>
  );
}

/** A stack of sheets — the "All" section of the Asset Library. */
export function BrowseIcon() {
  return (
    <Svg size={16}>
      <path d="M8 1.75 14.25 5 8 8.25 1.75 5Z" />
      <path d="m1.75 8 6.25 3.25L14.25 8" />
      <path d="m1.75 11 6.25 3.25L14.25 11" />
    </Svg>
  );
}

/** A framed page — the Scenes section of the Animate panel. */
export function ScenesIcon() {
  return (
    <Svg size={16}>
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" />
      <path d="M1.75 6.25h12.5" />
      <circle cx="4" cy="4.5" r=".75" fill="currentColor" stroke="none" />
    </Svg>
  );
}

/** Three axes from one point — the Spatial section of the Animate panel. */
export function SpatialIcon() {
  return (
    <Svg size={16}>
      <circle cx="8" cy="8" r="1.5" />
      <path d="M8 6.5V2.25M8 8 3 11.75M8 8l5 3.75" />
    </Svg>
  );
}

/** A caption band under a picture — the Lower Thirds view. */
export function LowerThirdIcon() {
  return (
    <Svg size={16}>
      <rect x="1.75" y="3.25" width="12.5" height="9.5" rx="1.25" />
      <path d="M4.5 9.75h7" />
    </Svg>
  );
}

/** A globe — the Social view. */
export function SocialIcon() {
  return (
    <Svg size={16}>
      <circle cx="8" cy="8" r="6.25" />
      <path d="M1.75 8h12.5" />
      <path d="M8 1.75c1.85 2 2.8 4 2.8 6.25S9.85 12.25 8 14.25C6.15 12.25 5.2 10.25 5.2 8s.95-4.25 2.8-6.25Z" />
    </Svg>
  );
}

/** A triangle with a bang — a warning. */
export function WarningIcon() {
  return (
    <Svg size={16}>
      <path d="M8 2.25 14.5 13.5h-13Z" />
      <path d="M8 6.75v3" />
      <circle cx="8" cy="11.6" r=".65" fill="currentColor" stroke="none" />
    </Svg>
  );
}

/** A cloud with a magnifying glass — cloud stock media search. */
export function CloudSearchIcon({ size = 14 }: { readonly size?: number }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M13.5 14.5l1 1M14 12.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM8.4 19C5.42 19 3 16.6 3 13.65 3 11.2 4.8 8.94 7.5 8.5 8.35 6.49 10.35 5 12.69 5c2.99 0 5.44 2.32 5.61 5.25 1.59.69 2.7 2.4 2.7 4.25A4.5 4.5 0 0 1 16.5 19Z" />
    </svg>
  );
}

/** Captions speech-bubble glyph for the Timeline toolbar CC toggle (captions-bubble-.svg). */
export function CaptionsBubbleIcon({ size = 14 }: { readonly size?: number }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox="0 0 56 56"
      fill="currentColor"
    >
      <path d="M 16.5860 52.2461 C 17.7579 52.2461 18.5548 51.6367 19.9610 50.3711 L 28.0704 43.1758 L 43.0938 43.1758 C 50.0783 43.1758 53.8280 39.3086 53.8280 32.4414 L 53.8280 14.4883 C 53.8280 7.6211 50.0783 3.7539 43.0938 3.7539 L 12.9064 3.7539 C 5.9454 3.7539 2.1720 7.5976 2.1720 14.4883 L 2.1720 32.4414 C 2.1720 39.3320 5.9454 43.1758 12.9064 43.1758 L 14.0313 43.1758 L 14.0313 49.2695 C 14.0313 51.0742 14.9688 52.2461 16.5860 52.2461 Z M 17.5469 47.9570 L 17.5469 41.1602 C 17.5469 39.8945 17.0782 39.4023 15.7891 39.4023 L 12.9298 39.4023 C 8.1720 39.4023 5.9454 36.9883 5.9454 32.4180 L 5.9454 14.4883 C 5.9454 9.9180 8.1720 7.5273 12.9298 7.5273 L 43.0938 7.5273 C 47.8280 7.5273 50.0548 9.9180 50.0548 14.4883 L 50.0548 32.4180 C 50.0548 36.9883 47.8280 39.4023 43.0938 39.4023 L 27.9064 39.4023 C 26.6173 39.4023 25.9376 39.5898 25.0469 40.5039 Z M 13.3282 26.6758 L 23.0079 26.6758 C 23.7579 26.6758 24.3438 26.0898 24.3438 25.3164 C 24.3438 24.5898 23.7579 23.9571 23.0079 23.9571 L 13.3282 23.9571 C 12.5782 23.9571 11.9923 24.5898 11.9923 25.3164 C 11.9923 26.0898 12.5782 26.6758 13.3282 26.6758 Z M 27.8360 26.6758 L 43.0001 26.6758 C 43.7501 26.6758 44.3596 26.0898 44.3596 25.3164 C 44.3596 24.5898 43.7501 23.9571 43.0001 23.9571 L 27.8360 23.9571 C 27.0860 23.9571 26.5001 24.5898 26.5001 25.3164 C 26.5001 26.0898 27.0860 26.6758 27.8360 26.6758 Z M 13.3282 32.8164 L 17.3126 32.8164 C 18.0626 32.8164 18.6720 32.2305 18.6720 31.4805 C 18.6720 30.7071 18.0626 30.0976 17.3126 30.0976 L 13.3282 30.0976 C 12.5782 30.0976 11.9923 30.7071 11.9923 31.4805 C 11.9923 32.2305 12.5782 32.8164 13.3282 32.8164 Z M 22.1642 32.8164 L 33.9064 32.8164 C 34.6564 32.8164 35.2423 32.2305 35.2423 31.4805 C 35.2423 30.7071 34.6564 30.0976 33.9064 30.0976 L 22.1642 30.0976 C 21.4142 30.0976 20.8048 30.7071 20.8048 31.4805 C 20.8048 32.2305 21.4142 32.8164 22.1642 32.8164 Z M 38.7344 32.8164 L 43.0001 32.8164 C 43.7501 32.8164 44.3596 32.2305 44.3596 31.4805 C 44.3596 30.7071 43.7501 30.0976 43.0001 30.0976 L 38.7344 30.0976 C 37.9844 30.0976 37.3985 30.7071 37.3985 31.4805 C 37.3985 32.2305 37.9844 32.8164 38.7344 32.8164 Z" />
    </svg>
  );
}

/** Bezier draw-curve glyph for the Timeline toolbar Curves toggle (draw-curve-icon.svg). */
export function DrawCurveIcon({ size = 18 }: { readonly size?: number }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={Math.round((size * 306.65) / 512)}
      viewBox="0 0 512 306.65"
      fill="currentColor"
      fillRule="evenodd"
      clipRule="evenodd"
    >
      <path
        fillRule="nonzero"
        d="M81.23 35.4h131.08V10.28c0-5.68 4.6-10.28 10.28-10.28h76.81c5.68 0 10.28 4.6 10.28 10.28V35.4h121.11a41.899 41.899 0 0 1 9.9-15.73l.08-.08c7.57-7.54 17.99-12.21 29.46-12.21 11.47 0 21.9 4.68 29.49 12.24l.07.08C507.34 27.28 512 37.69 512 49.16c0 11.5-4.68 21.93-12.24 29.49l-.02.02.02.03c-7.56 7.55-18 12.23-29.53 12.23-11.54 0-21.98-4.68-29.54-12.23l-.74-.81a42.047 42.047 0 0 1-9.16-14.97h-58.16a225.789 225.789 0 0 1 51.47 40.78c30.38 32.31 51.62 74.02 59.38 121.94h15.63c6.82 0 12.34 5.53 12.34 12.35v56.32c0 6.81-5.52 12.34-12.34 12.34h-55.67c-6.82 0-12.35-5.53-12.35-12.34v-56.32c0-6.82 5.53-12.35 12.35-12.35h12.23c-7.4-40.43-25.74-75.65-51.57-103.12-25.34-26.95-57.9-46.46-94.42-56.13v21.65c0 5.67-4.6 10.28-10.28 10.28h-76.81c-5.68 0-10.28-4.61-10.28-10.28V66.45c-37.36 10.05-70.53 30.37-96.07 58.47-24.65 27.09-42.2 61.42-49.61 100.72h11.93c6.81 0 12.34 5.53 12.34 12.35v56.32c0 6.81-5.53 12.34-12.34 12.34H22.89c-6.82 0-12.35-5.53-12.35-12.34v-56.32c0-6.82 5.53-12.35 12.35-12.35h15.89c7.79-46.64 28.13-87.33 57.13-119.22a225.7 225.7 0 0 1 53.95-43.5H81.21a41.899 41.899 0 0 1-9.9 15.73l-.07.07c-7.58 7.55-18 12.21-29.46 12.21-11.48 0-21.91-4.67-29.5-12.24l-.07-.07C4.66 71.04 0 60.62 0 49.16c0-11.48 4.67-21.91 12.24-29.49l.07-.08c7.58-7.54 18-12.21 29.47-12.21 11.48 0 21.93 4.69 29.51 12.26l.02-.02c4.4 4.4 7.82 9.78 9.92 15.78z"
      />
    </svg>
  );
}
