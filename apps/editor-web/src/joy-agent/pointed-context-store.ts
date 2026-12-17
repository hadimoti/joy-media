import { useSyncExternalStore } from 'react';
import type { NormalizedMonitorBox, PointedContextRef } from '@joy-media/agent-tools';

export interface PointedContextState {
  readonly pointMode: boolean;
  readonly refs: readonly PointedContextRef[];
  readonly hoveredOrdinal: number | null;
}

const MAX_POINTED_REFS = 8;

type Listener = () => void;

class PointedContextStore {
  #state: PointedContextState = Object.freeze({
    pointMode: false,
    refs: [],
    hoveredOrdinal: null,
  });
  readonly #listeners = new Set<Listener>();

  subscribe = (listener: Listener): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  getSnapshot = (): PointedContextState => this.#state;

  #emit(next: PointedContextState): void {
    this.#state = Object.freeze(next);
    for (const listener of this.#listeners) listener();
  }

  #renumber(refs: readonly PointedContextRef[]): readonly PointedContextRef[] {
    return refs.map((ref, idx) => ({ ...ref, ordinal: idx + 1 }));
  }

  setPointMode(active: boolean): void {
    if (this.#state.pointMode === active) return;
    this.#emit({ ...this.#state, pointMode: active });
  }

  togglePointMode(): void {
    this.setPointMode(!this.#state.pointMode);
  }

  setHoveredOrdinal(ordinal: number | null): void {
    if (this.#state.hoveredOrdinal === ordinal) return;
    this.#emit({ ...this.#state, hoveredOrdinal: ordinal });
  }

  addMonitorBox(input: {
    readonly compositionId: string;
    readonly timeUs: number;
    readonly box: NormalizedMonitorBox;
    readonly stageWidth: number;
    readonly stageHeight: number;
    readonly hitClipId?: string | undefined;
    readonly hitVisualObjectId?: string | undefined;
    readonly hitDomSelector?: string | undefined;
    readonly cropThumbDataUrl?: string | undefined;
    readonly label?: string | undefined;
  }): PointedContextRef {
    const ordinal = this.#state.refs.length + 1;
    const sec = Math.max(0, input.timeUs / 1_000_000);
    const mm = Math.floor(sec / 60)
      .toString()
      .padStart(2, '0');
    const ss = (sec % 60).toFixed(2).padStart(5, '0');
    const label = input.label ?? `Frame @ ${mm}:${ss}`;
    const ref: PointedContextRef = {
      kind: 'monitor-box',
      ordinal,
      label,
      compositionId: input.compositionId,
      timeUs: input.timeUs,
      box: input.box,
      stageWidth: input.stageWidth,
      stageHeight: input.stageHeight,
      ...(input.hitClipId !== undefined ? { hitClipId: input.hitClipId } : {}),
      ...(input.hitVisualObjectId !== undefined
        ? { hitVisualObjectId: input.hitVisualObjectId }
        : {}),
      ...(input.hitDomSelector !== undefined ? { hitDomSelector: input.hitDomSelector } : {}),
      ...(input.cropThumbDataUrl !== undefined ? { cropThumbDataUrl: input.cropThumbDataUrl } : {}),
    };
    const nextRefs = this.#renumber([...this.#state.refs, ref].slice(-MAX_POINTED_REFS));
    this.#emit({ ...this.#state, refs: nextRefs, pointMode: false });
    return nextRefs[nextRefs.length - 1] ?? ref;
  }

  addClipRef(input: {
    readonly clipId: string;
    readonly trackId: string;
    readonly startUs: number;
    readonly durationUs: number;
    readonly label?: string | undefined;
  }): PointedContextRef {
    const startSec = (input.startUs / 1_000_000).toFixed(1);
    const endSec = ((input.startUs + input.durationUs) / 1_000_000).toFixed(1);
    const ref: PointedContextRef = {
      kind: 'clip',
      ordinal: this.#state.refs.length + 1,
      label: input.label ?? `Clip ${input.clipId} (${startSec}s–${endSec}s)`,
      clipId: input.clipId,
      trackId: input.trackId,
      startUs: input.startUs,
      durationUs: input.durationUs,
    };
    const nextRefs = this.#renumber([...this.#state.refs, ref].slice(-MAX_POINTED_REFS));
    this.#emit({ ...this.#state, refs: nextRefs });
    return nextRefs[nextRefs.length - 1] ?? ref;
  }

  addTimelineRangeRef(input: {
    readonly compositionId: string;
    readonly inUs: number;
    readonly outUs: number;
    readonly trackIds?: readonly string[] | undefined;
    readonly label?: string | undefined;
  }): PointedContextRef {
    const startSec = (input.inUs / 1_000_000).toFixed(2);
    const endSec = (input.outUs / 1_000_000).toFixed(2);
    const ref: PointedContextRef = {
      kind: 'timeline-range',
      ordinal: this.#state.refs.length + 1,
      label: input.label ?? `Range ${startSec}s–${endSec}s`,
      compositionId: input.compositionId,
      inUs: input.inUs,
      outUs: input.outUs,
      ...(input.trackIds !== undefined ? { trackIds: input.trackIds } : {}),
    };
    const nextRefs = this.#renumber([...this.#state.refs, ref].slice(-MAX_POINTED_REFS));
    this.#emit({ ...this.#state, refs: nextRefs });
    return nextRefs[nextRefs.length - 1] ?? ref;
  }

  removeOrdinal(ordinal: number): void {
    const remaining = this.#state.refs.filter((item) => item.ordinal !== ordinal);
    if (remaining.length === this.#state.refs.length) return;
    this.#emit({
      ...this.#state,
      refs: this.#renumber(remaining),
      hoveredOrdinal: this.#state.hoveredOrdinal === ordinal ? null : this.#state.hoveredOrdinal,
    });
  }

  clear(): void {
    if (this.#state.refs.length === 0 && this.#state.hoveredOrdinal === null) return;
    this.#emit({ ...this.#state, refs: [], hoveredOrdinal: null });
  }
}

export const pointedContextStore = new PointedContextStore();

export function usePointedContext(): PointedContextState {
  return useSyncExternalStore(pointedContextStore.subscribe, pointedContextStore.getSnapshot);
}
