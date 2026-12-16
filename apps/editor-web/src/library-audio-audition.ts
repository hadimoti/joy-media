import { releaseMediaObjectUrl } from './media-object-url.js';

export interface AuditionSource {
  readonly owner: symbol;
  readonly key: string;
  readonly duration?: number;
  readOriginal?(signal: AbortSignal): Promise<Blob>;
  resolve(signal: AbortSignal): Promise<AuditionMedia>;
}

interface AuditionMedia {
  readonly url: string;
  readonly revoke: () => void;
}

export interface AuditionState {
  readonly owner: symbol;
  readonly key: string;
  readonly phase: 'loading' | 'playing' | 'paused' | 'error';
  readonly position: number;
  readonly duration: number;
}

interface Session {
  readonly source: AuditionSource;
  readonly controller: AbortController;
  audio?: HTMLAudioElement;
  media?: AuditionMedia;
  seek?: number;
  frame?: number;
  wantsPlay: boolean;
  playback: number;
  playPending: boolean;
}

export class LibraryAudioAudition {
  #session: Session | undefined;
  #state: AuditionState | undefined;
  #resolving = false;
  readonly #listeners = new Set<() => void>();

  constructor(private readonly createAudio: () => HTMLAudioElement = () => new Audio()) {}

  stateFor(owner: symbol, key: string): AuditionState | undefined {
    return this.#state?.owner === owner && this.#state.key === key ? this.#state : undefined;
  }

  activeState(): AuditionState | undefined {
    return this.#state;
  }

  stopAll(): boolean {
    if (!this.#session && !this.#state) return false;
    this.#release();
    this.#setState(undefined);
    return true;
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  toggle(source: AuditionSource): void {
    const session = this.#session;
    if (!session || !this.#matches(source, session.source)) {
      this.#start(source);
    } else if (session.wantsPlay) {
      if (!session.audio || this.#state?.phase === 'loading') {
        this.stop(source.owner, source.key);
        return;
      }
      session.wantsPlay = false;
      session.playback++;
      session.playPending = false;
      session.audio.pause();
      this.#stopFrame(session);
      this.#publish(session, 'paused');
    } else {
      session.wantsPlay = true;
      this.#play(session);
    }
  }

  seek(source: AuditionSource, fraction: number): void {
    if (!Number.isFinite(fraction)) return;
    fraction = Math.max(0, Math.min(1, fraction));
    const session = this.#session;
    if (!session || !this.#matches(source, session.source)) {
      this.#start(source, fraction);
      return;
    }
    session.seek = fraction;
    session.wantsPlay = true;
    this.#applySeek(session);
    this.#play(session);
  }

  stop(owner: symbol, key?: string): boolean {
    const state = this.#state;
    if (!state || state.owner !== owner || (key !== undefined && state.key !== key)) return false;
    this.#release();
    this.#setState(undefined);
    return true;
  }

  #matches(a: AuditionSource, b: AuditionSource): boolean {
    return a.owner === b.owner && a.key === b.key;
  }

  #setState(state: AuditionState | undefined): void {
    this.#state = state;
    this.#listeners.forEach((listener) => listener());
  }

  #duration(session: Session): number {
    const duration = session.audio?.duration;
    return duration !== undefined && Number.isFinite(duration) && duration > 0 ? duration : 0;
  }

  #publish(session: Session, phase: AuditionState['phase']): void {
    if (session !== this.#session) return;
    const duration = this.#duration(session) || session.source.duration || 0;
    const position =
      session.seek === undefined
        ? Math.min(duration, session.audio?.currentTime ?? 0)
        : session.seek * duration;
    const prior = this.#state;
    if (
      prior?.owner === session.source.owner &&
      prior.key === session.source.key &&
      prior.phase === phase &&
      prior.position === position &&
      prior.duration === duration
    )
      return;
    this.#setState({
      owner: session.source.owner,
      key: session.source.key,
      phase,
      position,
      duration,
    });
  }

  #start(source: AuditionSource, seek?: number): void {
    this.#release();
    const session: Session = {
      source,
      controller: new AbortController(),
      ...(seek === undefined ? {} : { seek }),
      wantsPlay: true,
      playback: 0,
      playPending: false,
    };
    this.#session = session;
    this.#publish(session, 'loading');
    this.#resolveNext();
  }

  // The host's existing original-read IPC is finite and cannot be interrupted.
  // Keep one resolution active and retain only the latest desired source.
  #resolveNext(): void {
    const session = this.#session;
    if (!session || session.audio || this.#resolving) return;
    this.#resolving = true;
    void this.#attach(session).finally(() => {
      this.#resolving = false;
      if (session !== this.#session) this.#resolveNext();
    });
  }

  async #attach(session: Session): Promise<void> {
    const signal = session.controller.signal;
    try {
      const media = await session.source.resolve(signal);
      if (signal.aborted) {
        media.revoke();
        return;
      }
      session.media = media;
      const audio = this.createAudio();
      session.audio = audio;
      audio.preload = 'metadata';
      audio.addEventListener(
        'loadedmetadata',
        () => {
          if (this.#duration(session) === 0) {
            this.#fail(session);
            return;
          }
          this.#applySeek(session);
          this.#play(session);
        },
        { signal },
      );
      audio.addEventListener(
        'playing',
        () => {
          if (!session.wantsPlay || session !== this.#session) return;
          this.#publish(session, 'playing');
          this.#trackProgress(session);
        },
        { signal },
      );
      audio.addEventListener(
        'pause',
        () => {
          if (session !== this.#session || this.#state?.phase !== 'playing') return;
          session.wantsPlay = false;
          session.playback++;
          session.playPending = false;
          this.#stopFrame(session);
          this.#publish(session, 'paused');
        },
        { signal },
      );
      audio.addEventListener('ended', () => this.stop(session.source.owner, session.source.key), {
        signal,
      });
      audio.addEventListener('error', () => this.#fail(session), { signal });
      audio.src = media.url;
      this.#applySeek(session);
      this.#play(session);
    } catch {
      this.#fail(session);
    }
  }

  #applySeek(session: Session): void {
    if (session.audio && session.seek !== undefined && this.#duration(session) > 0) {
      try {
        session.audio.currentTime = session.seek * session.audio.duration;
      } catch {
        this.#fail(session);
        return;
      }
      delete session.seek;
    }
    this.#publish(session, this.#state?.phase ?? 'loading');
  }

  #play(session: Session): void {
    if (
      session !== this.#session ||
      !session.audio ||
      session.seek !== undefined ||
      session.playPending ||
      !session.wantsPlay ||
      this.#state?.phase === 'playing'
    )
      return;
    const playback = ++session.playback;
    session.playPending = true;
    this.#publish(session, 'loading');
    void session.audio.play().then(
      () => {
        if (session === this.#session && playback === session.playback) {
          session.playPending = false;
          this.#publish(session, 'playing');
          this.#trackProgress(session);
        }
      },
      () => {
        if (playback === session.playback) this.#fail(session);
      },
    );
  }

  #trackProgress(session: Session): void {
    if (session.frame !== undefined) return;
    session.frame = requestAnimationFrame(() => {
      delete session.frame;
      if (session !== this.#session || !session.wantsPlay) return;
      this.#publish(session, 'playing');
      this.#trackProgress(session);
    });
  }

  #stopFrame(session: Session): void {
    if (session.frame !== undefined) cancelAnimationFrame(session.frame);
    delete session.frame;
  }

  #fail(session: Session): void {
    if (session !== this.#session) return;
    this.#publish(session, 'error');
    this.#release();
  }

  #release(): void {
    const session = this.#session;
    if (!session) return;
    this.#session = undefined;
    session.controller.abort();
    this.#stopFrame(session);
    if (session.media)
      releaseMediaObjectUrl(session.audio ?? null, session.media.url, session.media.revoke);
  }
}

export const libraryAudioAudition = new LibraryAudioAudition();
