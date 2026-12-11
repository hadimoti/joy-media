import type { ReactNode } from 'react';
import type { Composition, JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import { PanelShell } from './PanelShell.js';
import { formatTime } from './format-time.js';
import './linked-shot-board.css';

export const WORKBENCH_CONTENT_ROOTS: Readonly<Record<string, string>> = Object.freeze({
  timeline: '.timeline-panel',
  'shot-board': '.linked-shot-board',
  effects: '.feature-hub--enhance .color-panel[aria-label="Color"]',
  monitor: '.monitor-panel',
});

/** Portaled Scopes still belongs to the Grade workbench. */
export function workbenchOwnerPanel(element: Element | null): string | undefined {
  if (element?.closest('.scope-window[aria-label="Program scopes"]')) return 'effects';
  if (!element) return undefined;
  return Object.entries(WORKBENCH_CONTENT_ROOTS).find(
    ([, selector]) => element.closest(selector) !== null,
  )?.[0];
}

/** Whether automatic Follow would replace the owner's current workbench. */
export function followWouldReplaceWorkbench(
  owner: string | undefined,
  destination: string,
  ownerGroup: unknown,
  destinationGroup: unknown,
  destinationTool: string | undefined,
): boolean {
  if (owner === undefined) return false;
  return (
    (owner !== destination &&
      (destinationGroup === undefined || ownerGroup === destinationGroup)) ||
    (owner === 'effects' && destination === 'effects' && destinationTool !== 'color')
  );
}

/** Stable, unambiguous control identity for workbenches that remount their content. */
const FOCUS_CONTROLS =
  'button, input, select, textarea, a[href], [tabindex], [data-workbench-focus]';

function focusIdentity(element: HTMLElement): string | null {
  for (const attr of [
    'data-workbench-focus',
    'data-panel-tab-id',
    'id',
    'aria-label',
    'name',
    'title',
  ]) {
    const value = element.getAttribute(attr);
    if (value) return JSON.stringify([element.tagName, element.getAttribute('type'), attr, value]);
  }
  // Built-in Look cards already expose a stable catalog identity in their
  // thumbnail class. Do not modify the independently owned Color panel.
  if (element.matches('button.look-card')) {
    const thumb = element.querySelector('.look-thumb');
    const identity = Array.from(thumb?.classList ?? []).find((name) =>
      name.startsWith('look-thumb--'),
    );
    if (identity) return JSON.stringify(['look-card', identity]);
  }
  return null;
}

export function workbenchFocusKey(root: HTMLElement, element: HTMLElement): string | null {
  const key = focusIdentity(element);
  if (key === null || !root.contains(element)) return null;
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUS_CONTROLS)).filter(
    (candidate) => focusIdentity(candidate) === key,
  ).length === 1
    ? key
    : null;
}

export function findWorkbenchFocus(root: HTMLElement, key: string | null): HTMLElement | undefined {
  if (key === null) return undefined;
  const candidates = Array.from(root.querySelectorAll<HTMLElement>(FOCUS_CONTROLS)).filter(
    (candidate) => focusIdentity(candidate) === key,
  );
  return candidates.length === 1 ? candidates[0] : undefined;
}

/** A live, read-only projection of the current edit, not a persisted planning Canvas. */
export interface LinkedShotCard {
  readonly clipId: string;
  readonly trackId: string;
  readonly trackName: string;
  readonly label: string;
  readonly startUs: number;
  readonly durationUs: number;
}

export function buildLinkedShotCards(
  timeline: SpikeProject,
  creative: Pick<JoyProjectV1, 'assets'>,
  composition: Composition,
): readonly LinkedShotCard[] {
  const tracks = [...composition.tracks].sort((a, b) => a.order - b.order);
  const cards = tracks.flatMap((track, trackIndex) =>
    track.clips.map((clip, clipIndex) => ({
      clipId: clip.id,
      trackId: track.id,
      trackName: track.name?.trim() || 'Layer ' + (trackIndex + 1),
      label:
        clip.kind === 'composition'
          ? timeline.compositions[clip.compositionId]?.name || 'Nested composition'
          : creative.assets[clip.assetId]?.displayName || 'Clip ' + (clipIndex + 1),
      startUs: clip.startUs,
      durationUs: clip.durationUs,
      trackIndex,
      clipIndex,
    })),
  );
  // Stable chronological order, with the real layer order as the overlap tie-breaker.
  cards.sort(
    (a, b) => a.startUs - b.startUs || a.trackIndex - b.trackIndex || a.clipIndex - b.clipIndex,
  );
  return cards.map(({ trackIndex: _track, clipIndex: _clip, ...card }) => card);
}

export function LinkedShotBoard({
  cards,
  compositionName,
  revisionId,
  selectedIds,
  playheadUs,
  playableSpan,
  onNavigate,
  storyboard,
}: {
  readonly cards: readonly LinkedShotCard[];
  readonly compositionName: string;
  readonly revisionId: string;
  readonly selectedIds: readonly string[];
  readonly playheadUs: number | undefined;
  readonly playableSpan: { readonly startUs: number; readonly endUs: number };
  readonly onNavigate: (card: LinkedShotCard) => void;
  readonly storyboard?: ReactNode;
}) {
  const selected = new Set(selectedIds);
  return (
    <PanelShell
      title="Linked Shot Board"
      panelId="shot-board"
      className="linked-shot-board"
      hideHeader
    >
      <div className="linked-shot-board-intro">
        <h2>Linked Shot Board</h2>
        <p>
          Live view of the current edit. Open an in-range card to select its clip and seek to its
          first in-range timeline position. Planning Canvas remains separate.
        </p>
        <dl className="linked-shot-board-summary">
          <div>
            <dt>Composition</dt>
            <dd dir="auto">{compositionName}</dd>
          </div>
          <div>
            <dt>Revision</dt>
            <dd>
              <bdi dir="ltr">{revisionId}</bdi>
            </dd>
          </div>
          <div>
            <dt>Playhead</dt>
            <dd>
              <bdi dir="ltr">
                {playheadUs === undefined ? 'Outside active instance' : formatTime(playheadUs)}
              </bdi>
            </dd>
          </div>
          <div>
            <dt>Selected clips</dt>
            <dd>{selectedIds.length}</dd>
          </div>
        </dl>
      </div>
      {cards.length === 0 ? (
        <p className="empty-hint">There are no clips in this composition yet.</p>
      ) : (
        <ol className="linked-shot-board-cards" aria-label="Clips in timeline order">
          {cards.map((card) => {
            const endUs = card.startUs + card.durationUs;
            const playableStart = Math.max(card.startUs, playableSpan.startUs);
            const playableEnd = Math.min(endUs, playableSpan.endUs);
            const playable =
              Number.isSafeInteger(playableStart) &&
              Number.isSafeInteger(playableEnd) &&
              playableStart < playableEnd;
            const atPlayhead =
              playheadUs !== undefined && playheadUs >= playableStart && playheadUs < playableEnd;
            const isSelected = selected.has(card.clipId);
            const range = formatTime(card.startUs) + ' to ' + formatTime(endUs);
            const action = playable
              ? 'Select and seek to ' +
                card.label +
                ', ' +
                card.trackName +
                ', ' +
                formatTime(playableStart)
              : card.label + ', ' + card.trackName + ', outside active instance';
            return (
              <li key={JSON.stringify([card.trackId, card.clipId])}>
                <button
                  type="button"
                  className="linked-shot-board-card"
                  data-workbench-focus={JSON.stringify([card.trackId, card.clipId])}
                  aria-label={
                    action +
                    '; range ' +
                    range +
                    '; ' +
                    (isSelected ? 'selected' : 'not selected') +
                    '; ' +
                    (atPlayhead ? 'at playhead' : 'not at playhead')
                  }
                  data-selected={isSelected}
                  disabled={!playable}
                  onClick={() => onNavigate(card)}
                >
                  <strong dir="auto">{card.label}</strong>
                  <span dir="auto">{card.trackName}</span>
                  <bdi dir="ltr">
                    {formatTime(card.startUs)} – {formatTime(card.startUs + card.durationUs)}
                  </bdi>
                  {isSelected && <span className="linked-shot-board-current">Selected</span>}
                  {atPlayhead && (
                    <span className="linked-shot-board-current linked-shot-board-at-playhead">
                      At playhead
                    </span>
                  )}
                  {!playable && <span>Outside active instance</span>}
                </button>
              </li>
            );
          })}
        </ol>
      )}
      {storyboard}
    </PanelShell>
  );
}
