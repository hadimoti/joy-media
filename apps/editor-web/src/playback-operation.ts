import type { VideoClip } from '@joy-media/project-schema';

export type LivePlaybackMode = 'forward' | 'reverse' | 'freeze' | 'curve';

export function livePlaybackMode(clip: VideoClip): LivePlaybackMode {
  if (clip.speedCurve && clip.timeRemap) return 'curve';
  if (clip.playbackRate === 0) return 'freeze';
  return clip.reversed ? 'reverse' : 'forward';
}

/** The native ended event may precede readiness (for example, a slow replacement audio start).
 * Reconcile the current forward source's EOF at every ready scheduling entry. Manual modes
 * intentionally do not consume native EOF. */
export function shouldAdvanceReadyMediaAtEof(
  mode: LivePlaybackMode,
  media: { readonly seeking: boolean; readonly ended: boolean },
): boolean {
  return mode === 'forward' && !media.seeking && media.ended;
}

/**
 * Owns the latest transport intent and exact media owner while asynchronous work
 * is in flight. Completion may affect playback only while its epoch is current.
 */
export class PlaybackOperationGate<Owner = undefined> {
  private epoch = 0;
  private playIntent = false;
  private preparedMedia: { readonly epoch: number; readonly owner: Owner } | undefined;
  private readyEpoch: number | undefined;
  private controller: AbortController | undefined;

  begin(play: boolean): number {
    const previous = this.controller;
    this.controller = undefined;
    const epoch = ++this.epoch;
    this.playIntent = play;
    this.preparedMedia = undefined;
    this.readyEpoch = undefined;
    previous?.abort();
    return epoch;
  }

  /** Lazily bind cancellable work to an exact transport operation. */
  signalFor(epoch: number): AbortSignal {
    if (!this.isCurrent(epoch)) return AbortSignal.abort();
    this.controller ??= new AbortController();
    return this.controller.signal;
  }

  isCurrent(epoch: number): boolean {
    return epoch === this.epoch;
  }

  /** Bind the source before starting its media, including while play promises are pending. */
  prepareMedia(epoch: number, owner: Owner): boolean {
    if (!this.isCurrent(epoch) || !this.playIntent || this.readyEpoch === epoch) return false;
    this.preparedMedia = { epoch, owner };
    return true;
  }

  get mediaOwner(): Owner | undefined {
    return this.playIntent && this.preparedMedia?.epoch === this.epoch
      ? this.preparedMedia.owner
      : undefined;
  }

  /** A live callback may use the clock only after its prepared epoch is ready. */
  markMediaReady(epoch: number): boolean {
    if (!this.isCurrent(epoch) || !this.playIntent || this.preparedMedia?.epoch !== epoch)
      return false;
    this.readyEpoch = epoch;
    return true;
  }

  get liveMedia(): { readonly epoch: number; readonly owner: Owner } | undefined {
    return this.playIntent && this.readyEpoch === this.epoch ? this.preparedMedia : undefined;
  }

  get liveMediaEpoch(): number | undefined {
    return this.liveMedia?.epoch;
  }

  get intendsToPlay(): boolean {
    return this.playIntent;
  }
}

/**
 * Starts media only for the current transport operation. If Space pauses while
 * play() is pending, the stale completion is put back into the paused state.
 * A newer Play operation is never paused by an older completion.
 */
export async function playMediaWhenCurrent<Owner>(
  gate: PlaybackOperationGate<Owner>,
  epoch: number,
  play: () => Promise<void>,
  pause: () => void,
): Promise<boolean> {
  if (!gate.isCurrent(epoch)) return false;
  await play();
  if (gate.isCurrent(epoch)) return true;
  if (!gate.intendsToPlay) pause();
  return false;
}
