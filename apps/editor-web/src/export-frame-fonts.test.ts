import { describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject } from '@joy-media/project-schema';
import type { RenderFrameIR } from '@joy-media/render-ir';
import type { BrowserPixiRenderStats } from '@joy-media/renderer-pixi/browser';
import {
  buildProjectTextFontPreloadFrame,
  renderExportFrameWithFonts,
} from './export-frame-fonts.js';

function makeProjectWithPersianAndSpans() {
  const { visual } = createEmptyEditorProject({
    projectId: 'proj-rtl-export',
    title: 'RTL Export Timing',
    now: '2026-12-23T00:00:00.000Z',
    width: 1920,
    height: 1080,
    fps: 30,
  });
  return {
    ...visual,
    visualObjects: {
      ...visual.visualObjects,
      'rtl-title': {
        id: 'rtl-title',
        kind: 'text' as const,
        text: 'داستان از اینجا شروع می‌شود',
        textDocument: {
          version: 1 as const,
          blocks: [
            {
              id: 'b1',
              runs: [{ text: 'داستان از اینجا شروع می‌شود' }],
            },
          ],
        },
        textStyle: {
          fontFamily: 'Vazirmatn Variable',
          fontSizePx: 96,
          fontWeight: 700,
          italic: false,
          lineHeight: 1.15,
          tracking: 0,
          direction: 'rtl' as const,
          align: 'start' as const,
          fill: { kind: 'solid' as const, color: '#f8f2e6' },
          blendMode: 'normal' as const,
          opacity: 1,
        },
        transform: {
          x: 1728,
          y: 540,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
      },
      'mixed-span-title': {
        id: 'mixed-span-title',
        kind: 'text' as const,
        text: 'داستان JOY',
        textDocument: {
          version: 1 as const,
          blocks: [
            {
              id: 'b2',
              runs: [
                { text: 'داستان ', style: { fontFamily: 'Vazirmatn Variable', fontWeight: 700 } },
                {
                  text: 'JOY',
                  style: {
                    fontFamily: 'Inter Variable',
                    fontSizePx: 48,
                    fontWeight: 500,
                    italic: true,
                  },
                },
              ],
            },
          ],
        },
        textStyle: {
          fontFamily: 'Vazirmatn Variable',
          fontSizePx: 64,
          fontWeight: 600,
          italic: false,
          lineHeight: 1.2,
          tracking: 0,
          direction: 'auto' as const,
          align: 'center' as const,
          fill: { kind: 'solid' as const, color: '#ffffff' },
          blendMode: 'normal' as const,
          opacity: 1,
        },
        transform: {
          x: 960,
          y: 300,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
      },
    },
    captionDocuments: {
      'cap-1': {
        id: 'cap-1',
        language: 'fa-IR',
        direction: 'rtl' as const,
        speakers: [],
        words: {
          w1: { id: 'w1', text: 'زیرنویس', startUs: 3_000_000, endUs: 4_000_000 },
          w2: { id: 'w2', text: 'فارسی', startUs: 4_000_000, endUs: 5_000_000 },
        },
        segments: [
          {
            id: 'seg-1',
            startUs: 3_000_000,
            endUs: 5_000_000,
            wordIds: ['w1', 'w2'],
          },
        ],
      },
    },
  };
}

const sampleFrame: RenderFrameIR = {
  version: 1,
  compositionId: 'root',
  timeUs: 3_000_000,
  viewport: { width: 1920, height: 1080, dpr: 1 },
  background: { r: 0, g: 0, b: 0, a: 255 },
  nodes: [
    {
      kind: 'text',
      id: 'rtl-title',
      zIndex: 4,
      opacity: 1,
      transform: { translateX: 1728, translateY: 540, scaleX: 1, scaleY: 1 },
      text: 'داستان از اینجا شروع می‌شود',
      direction: 'rtl',
      align: 'start',
      fontFamily: 'Vazirmatn Variable',
      fontSizePx: 96,
      fontWeight: 700,
      italic: false,
      color: { r: 248, g: 242, b: 230, a: 255 },
    },
  ],
};

describe('export-frame-fonts', () => {
  it('builds a preload frame covering static Persian titles, styled span overrides, and captions', () => {
    const project = makeProjectWithPersianAndSpans();
    const preload = buildProjectTextFontPreloadFrame(project);
    expect(preload).toBeDefined();
    expect(preload!.nodes).toHaveLength(3);

    const persian = preload!.nodes.find((node) => node.id === 'preload:rtl-title');
    expect(persian).toMatchObject({
      kind: 'text',
      text: 'داستان از اینجا شروع می‌شود',
      direction: 'rtl',
      fontFamily: 'Vazirmatn Variable',
      fontSizePx: 96,
      fontWeight: 700,
      italic: false,
    });

    const mixed = preload!.nodes.find((node) => node.id === 'preload:mixed-span-title');
    expect(mixed).toMatchObject({
      kind: 'text',
      text: 'داستان JOY',
      spans: [
        expect.objectContaining({
          text: 'داستان ',
          fontFamily: 'Vazirmatn Variable',
          fontWeight: 700,
        }),
        expect.objectContaining({
          text: 'JOY',
          fontFamily: 'Inter Variable',
          fontSizePx: 48,
          fontWeight: 500,
          italic: true,
        }),
      ],
    });

    const caption = preload!.nodes.find((node) => node.id === 'preload:caption:cap-1');
    expect(caption).toMatchObject({
      kind: 'text',
      text: 'زیرنویس فارسی',
    });
  });

  it('returns undefined when a project has no text objects or caption segments', () => {
    const { visual } = createEmptyEditorProject({
      projectId: 'empty',
      title: 'Empty',
      now: '2026-12-23T00:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 30,
    });
    expect(buildProjectTextFontPreloadFrame(visual)).toBeUndefined();
  });

  it('awaits waitForFrameTextFonts before invoking renderer.render on export frames', async () => {
    const events: string[] = [];
    let releaseFonts!: () => void;
    const waitForFrameTextFonts = vi.fn(
      async (_frame: RenderFrameIR, _signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          events.push('wait:start');
          releaseFonts = () => {
            events.push('wait:done');
            resolve();
          };
        }),
    );
    const stats: BrowserPixiRenderStats = {
      width: 1920,
      height: 1080,
      drawCalls: 1,
      reused: 0,
      created: 1,
    };
    const render = vi.fn(() => {
      events.push('render');
      return stats;
    });

    const pending = renderExportFrameWithFonts({
      renderer: { render },
      frame: sampleFrame,
      bitmaps: new Map(),
      signal: new AbortController().signal,
      waitForFrameTextFonts,
    });

    await Promise.resolve();
    expect(render).not.toHaveBeenCalled();
    expect(events).toEqual(['wait:start']);

    releaseFonts();
    await expect(pending).resolves.toEqual(stats);
    expect(events).toEqual(['wait:start', 'wait:done', 'render']);
  });

  it('aborts cleanly without calling renderer.render when cancelled before or during font load', async () => {
    const render = vi.fn();

    const preAborted = new AbortController();
    preAborted.abort(new DOMException('Export cancelled', 'AbortError'));
    const waitUnused = vi.fn(async () => undefined);
    await expect(
      renderExportFrameWithFonts({
        renderer: { render },
        frame: sampleFrame,
        bitmaps: new Map(),
        signal: preAborted.signal,
        waitForFrameTextFonts: waitUnused,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(waitUnused).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();

    const midAborted = new AbortController();
    const waitAbortable = vi.fn(
      (_frame: RenderFrameIR, signal: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        }),
    );
    const pending = renderExportFrameWithFonts({
      renderer: { render },
      frame: sampleFrame,
      bitmaps: new Map(),
      signal: midAborted.signal,
      waitForFrameTextFonts: waitAbortable,
    });
    midAborted.abort(new DOMException('Export cancelled', 'AbortError'));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(render).not.toHaveBeenCalled();
  });
});
