import { describe, expect, it } from 'vitest';
import { setHtmlMediaSource } from './media-source.js';

class FakeMediaElement {
  private _src = '';
  private _crossOrigin: string | null = null;
  readonly writes: string[] = [];

  get src(): string {
    return this._src;
  }

  set src(value: string) {
    this.writes.push(`src:${value}`);
    this._src = value;
  }

  get crossOrigin(): string | null {
    return this._crossOrigin;
  }

  set crossOrigin(value: string | null) {
    this.writes.push(`crossOrigin:${value}`);
    this._crossOrigin = value;
  }
}

describe('HTML media source setup', () => {
  it('enables anonymous CORS before loading the trusted native asset scheme', () => {
    const media = new FakeMediaElement();
    setHtmlMediaSource(media, 'joy-asset://library/video/clip.mp4');

    expect(media.crossOrigin).toBe('anonymous');
    expect(media.writes).toEqual([
      'crossOrigin:anonymous',
      'src:joy-asset://library/video/clip.mp4',
    ]);
  });

  it('keeps the existing crossorigin mode for non-native schemes', () => {
    const media = new FakeMediaElement();
    media.crossOrigin = 'use-credentials';

    setHtmlMediaSource(media, 'https://example.test/clip.mp4');

    expect(media.crossOrigin).toBe('use-credentials');
    expect(media.src).toBe('https://example.test/clip.mp4');
  });

  it('preserves caller-configured anonymous mode across a native source round trip', () => {
    const media = new FakeMediaElement();
    media.crossOrigin = 'anonymous';
    media.writes.length = 0;

    setHtmlMediaSource(media, 'joy-asset://library/video/clip.mp4');
    setHtmlMediaSource(media, 'blob:preview');

    expect(media.crossOrigin).toBe('anonymous');
    expect(media.writes).toEqual(['src:joy-asset://library/video/clip.mp4', 'src:blob:preview']);
  });

  it('restores caller-configured use-credentials after a native source round trip', () => {
    const media = new FakeMediaElement();
    media.crossOrigin = 'use-credentials';
    media.writes.length = 0;

    setHtmlMediaSource(media, 'joy-asset://library/video/clip.mp4');
    setHtmlMediaSource(media, 'blob:preview');

    expect(media.crossOrigin).toBe('use-credentials');
    expect(media.writes).toEqual([
      'crossOrigin:anonymous',
      'src:joy-asset://library/video/clip.mp4',
      'crossOrigin:use-credentials',
      'src:blob:preview',
    ]);
  });

  it('clears only its own anonymous mode before changing to a non-native source', () => {
    const media = new FakeMediaElement();
    setHtmlMediaSource(media, 'joy-asset://library/video/clip.mp4');
    media.writes.length = 0;

    setHtmlMediaSource(media, 'blob:preview');

    expect(media.crossOrigin).toBeNull();
    expect(media.writes).toEqual(['crossOrigin:null', 'src:blob:preview']);
    expect(media.src).toBe('blob:preview');
  });

  it('preserves a crossorigin mode replaced by another owner before a source change', () => {
    const media = new FakeMediaElement();
    setHtmlMediaSource(media, 'joy-asset://library/video/clip.mp4');
    media.crossOrigin = 'use-credentials';
    media.writes.length = 0;

    setHtmlMediaSource(media, 'blob:preview');

    expect(media.crossOrigin).toBe('use-credentials');
    expect(media.writes).toEqual(['src:blob:preview']);
  });
});
