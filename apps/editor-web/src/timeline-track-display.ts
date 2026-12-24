import { timelineTrackCode, type TimelineTrackKind } from './timeline-track-kind.js';

export interface TimelineTrackDisplayInput {
  readonly id: string;
  readonly kind: TimelineTrackKind;
  readonly name?: string;
  readonly visible?: boolean;
  readonly locked?: boolean;
  readonly muted?: boolean;
  readonly solo?: boolean;
  /** True only when an enabled, non-bypassed DSP processor/effect is active on this track. */
  readonly dspEffects?: readonly {
    readonly enabled?: boolean;
    readonly bypassed?: boolean;
    readonly active?: boolean;
  }[];
  /** Explicit audio bus DSP flag (only counted if active && !bypassed). */
  readonly hasActiveBusDsp?: boolean;
}

export interface TimelineTrackControlAccessibility {
  readonly kind: 'visibility' | 'lock' | 'mute' | 'solo';
  readonly active: boolean;
  readonly iconVariant: string;
  readonly nextActionLabel: string;
}

export interface TimelineTrackDisplayEntry {
  /** Unchanged durable track ID (compositing & document identity never mutated). */
  readonly id: string;
  readonly kind: TimelineTrackKind;
  /** Stable family code computed across the full stack BEFORE virtualization. */
  readonly code: string;
  /** Non-redundant custom name, or undefined when the track uses a default/redundant label. */
  readonly customName: string | undefined;
  /** Compact single-line display label: custom name paired with code, or code once when default. */
  readonly displayLabel: string;
  /** True strictly when actual active, non-bypassed DSP processing is present on this track. */
  readonly hasActiveDsp: boolean;
  readonly activeDspCount: number;
  readonly controls: readonly TimelineTrackControlAccessibility[];
}

function isAudioFamily(kind: TimelineTrackKind): boolean {
  return kind === 'audio';
}

function defaultHumanTrackName(kind: TimelineTrackKind, index: number): string {
  if (kind === 'audio') return `Audio ${index}`;
  if (kind === 'caption') return `Caption ${index}`;
  if (kind === 'script') return `Script ${index}`;
  return `Video ${index}`;
}

function lanePrefixPatternForKind(kind: TimelineTrackKind): RegExp {
  if (kind === 'audio') {
    return /^(?:a|audio|track)\s*\d+(?:\s*[-–—:·|/]\s*|\s+(?=(?:a|audio|track)\s*\d+\b))/iu;
  }
  if (kind === 'caption') {
    return /^(?:cc|caption|captions|track)\s*\d+(?:\s*[-–—:·|/]\s*|\s+(?=(?:cc|caption|captions|track)\s*\d+\b))/iu;
  }
  if (kind === 'script') {
    return /^(?:s|script|track)\s*\d+(?:\s*[-–—:·|/]\s*|\s+(?=(?:s|script|track)\s*\d+\b))/iu;
  }
  return /^(?:v|video|visual|track)\s*\d+(?:\s*[-–—:·|/]\s*|\s+(?=(?:v|video|visual|track)\s*\d+\b))/iu;
}

/**
 * Strips redundant or conflicting leading lane prefixes (e.g. `V3 - Mode B Cards`,
 * `A2 - Foley`, `V2 V3 - Cards`, or exact duplicate `V2 Titles` on lane `V2`) so
 * the header never renders duplicated/conflicting lane indices like `V2 V3 - ...`.
 */
export function normalizeTimelineTrackCustomName(
  name: string | undefined,
  code: string,
  kind: TimelineTrackKind,
  index: number,
  trackId: string,
): string | undefined {
  if (name === undefined) return undefined;
  let cleaned = name.trim();
  if (cleaned === '') return undefined;

  const familyPrefixRe = lanePrefixPatternForKind(kind);
  const exactCodeSpaceRe = new RegExp(`^${code}\\s+`, 'iu');

  // Strip repeated leading lane prefixes cleanly (e.g. "V2 V3 - Mode B Cards" -> "Mode B Cards").
  for (let pass = 0; pass < 4; pass += 1) {
    const afterFamily = cleaned.replace(familyPrefixRe, '').trim();
    if (afterFamily !== cleaned) {
      cleaned = afterFamily;
      continue;
    }
    const afterExact = cleaned.replace(exactCodeSpaceRe, '').trim();
    if (afterExact !== cleaned) {
      cleaned = afterExact;
      continue;
    }
    break;
  }

  if (isRedundantDefaultName(cleaned, code, kind, index, trackId)) {
    return undefined;
  }
  return cleaned;
}

function isRedundantDefaultName(
  name: string | undefined,
  code: string,
  kind: TimelineTrackKind,
  index: number,
  trackId: string,
): boolean {
  if (name === undefined) return true;
  const trimmed = name.trim();
  if (trimmed === '') return true;
  const normalized = trimmed.toLowerCase();
  const codeLower = code.toLowerCase();
  const idLower = trackId.toLowerCase();
  const defaultHuman = defaultHumanTrackName(kind, index).toLowerCase();
  if (normalized === codeLower || normalized === idLower || normalized === defaultHuman) {
    return true;
  }
  // Match generic numbered defaults like "Video 2", "Visual 1", "Audio 1", "V3", "A2", "CC1", "S1", "Track 1".
  if (/^(?:v|a|cc|s|video|visual|audio|caption|captions|script|track)\s*\d+$/i.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * Evaluates whether a track has actual active, non-bypassed DSP processing.
 * Empty chains, disabled effects, and bypassed stages NEVER light the DSP indicator.
 */
export function countActiveTrackDsp(track: TimelineTrackDisplayInput): number {
  let active = 0;
  if (Array.isArray(track.dspEffects)) {
    for (const fx of track.dspEffects) {
      const enabled = fx.enabled !== false;
      const bypassed = fx.bypassed === true;
      const fxActive = fx.active !== false;
      if (enabled && !bypassed && fxActive) active += 1;
    }
  }
  if (active === 0 && track.hasActiveBusDsp === true) {
    active = 1;
  }
  return active;
}

/**
 * Computes stable track display metadata across the FULL displayed stack BEFORE virtualization:
 * - Visual family tracks count bottom-up (bottommost visual track = V1 / CC1 / S1).
 * - Audio family tracks count top-down (topmost audio track = A1).
 * - Document IDs, array order, and compositing order are never mutated.
 */
export function buildStableTimelineTrackDisplay(
  displayedStackTopToBottom: readonly TimelineTrackDisplayInput[],
): readonly TimelineTrackDisplayEntry[] {
  // Count totals per non-audio kind so visual stacks number bottom-up on the full pre-virtualized stack.
  const visualTotals = new Map<TimelineTrackKind, number>();
  for (const track of displayedStackTopToBottom) {
    if (!isAudioFamily(track.kind)) {
      visualTotals.set(track.kind, (visualTotals.get(track.kind) ?? 0) + 1);
    }
  }

  const visualSeen = new Map<TimelineTrackKind, number>();
  let audioIndex = 0;

  return displayedStackTopToBottom.map((track) => {
    let numberInFamily: number;
    if (isAudioFamily(track.kind)) {
      audioIndex += 1;
      numberInFamily = audioIndex;
    } else {
      const seenSoFar = visualSeen.get(track.kind) ?? 0;
      const total = visualTotals.get(track.kind) ?? 1;
      numberInFamily = total - seenSoFar;
      visualSeen.set(track.kind, seenSoFar + 1);
    }

    const code = timelineTrackCode(track.kind, numberInFamily);
    const customName = normalizeTimelineTrackCustomName(
      track.name,
      code,
      track.kind,
      numberInFamily,
      track.id,
    );
    const displayLabel = customName === undefined ? code : `${code} · ${customName}`;

    const activeDspCount = countActiveTrackDsp(track);
    const visible = track.visible !== false;
    const locked = track.locked === true;
    const muted = track.muted === true;
    const solo = track.solo === true;

    const controls: TimelineTrackControlAccessibility[] = [];
    if (!isAudioFamily(track.kind)) {
      controls.push({
        kind: 'visibility',
        active: !visible,
        iconVariant: visible ? 'eye-open' : 'eye-off',
        nextActionLabel: visible ? `Hide track ${code}` : `Show track ${code}`,
      });
    }
    controls.push({
      kind: 'lock',
      active: locked,
      iconVariant: locked ? 'lock-closed' : 'lock-open',
      nextActionLabel: locked ? `Unlock track ${code}` : `Lock track ${code}`,
    });
    if (isAudioFamily(track.kind) || track.kind === 'video') {
      controls.push({
        kind: 'mute',
        active: muted,
        iconVariant: muted ? 'volume-muted' : 'volume-on',
        nextActionLabel: muted ? `Unmute track ${code}` : `Mute track ${code}`,
      });
      controls.push({
        kind: 'solo',
        active: solo,
        iconVariant: solo ? 'solo-active' : 'solo-inactive',
        nextActionLabel: solo ? `Unsolo track ${code}` : `Solo track ${code}`,
      });
    }

    return {
      id: track.id,
      kind: track.kind,
      code,
      customName,
      displayLabel,
      hasActiveDsp: activeDspCount > 0,
      activeDspCount,
      controls,
    };
  });
}

/**
 * Slices a pre-computed display stack for a virtualized viewport window without changing
 * any track's family code or compositing identity.
 */
export function sliceVirtualizedTrackDisplay(
  fullStackDisplay: readonly TimelineTrackDisplayEntry[],
  startIndex: number,
  endIndexExclusive: number,
): readonly TimelineTrackDisplayEntry[] {
  const safeStart = Math.max(0, startIndex);
  const safeEnd = Math.min(fullStackDisplay.length, Math.max(safeStart, endIndexExclusive));
  return fullStackDisplay.slice(safeStart, safeEnd);
}
