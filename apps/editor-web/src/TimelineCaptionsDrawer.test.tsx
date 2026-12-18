// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CaptionDocumentV1 } from '@joy-media/project-schema';
import { TimelineCaptionsDrawer } from './TimelineCaptionsDrawer.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ccCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'TimelineCaptionsDrawer.css'),
  'utf8',
);

const DOC: CaptionDocumentV1 = {
  id: 'cap-doc-1',
  language: 'fa',
  direction: 'auto',
  speakers: [],
  words: {},
  segments: [
    {
      id: 'seg-1',
      startUs: 1_000_000,
      endUs: 2_500_000,
      wordIds: [],
      textOverride: 'سلام دنیا — Hello JOY',
    },
    {
      id: 'seg-2',
      startUs: 3_000_000,
      endUs: 4_500_000,
      wordIds: [],
      textOverride: 'Second subtitle cue',
    },
  ],
};

let host: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(() => {
  if (root !== undefined) {
    act(() => root?.unmount());
    root = undefined;
  }
  host?.remove();
  host = undefined;
});

describe('5E.1-06 / 5E.2-05: Default-collapsed resizable CC drawer', () => {
  it('renders zero height when closed and enforces Black-Box Law & single-row toolbar CSS', () => {
    expect(ccCss).toContain(':focus-visible:not([data-joy-pointer-focus])');
    expect(ccCss).toContain('grid-template-columns: 92px 92px minmax(0, 1fr) 26px;');
    expect(ccCss).not.toMatch(/\.timeline-cc-drawer\s*\{[^}]*#000000/i);

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root?.render(
        <TimelineCaptionsDrawer
          open={false}
          onClose={vi.fn()}
          document={DOC}
          playheadUs={0}
          language="fa"
          onLanguageChange={vi.fn()}
          asrModel="whisper-small"
          onAsrModelChange={vi.fn()}
          onSelectSegment={vi.fn()}
          onAddCue={vi.fn()}
          onUpdateCue={vi.fn()}
          onDeleteCue={vi.fn()}
        />,
      );
    });
    expect(host.innerHTML).toBe('');
  });

  it('supports search, bidi cue editing, add/delete, local ASR triplet, SRT/VTT export, resize, and Inspector style routing without duplicate style controls', () => {
    const onSelect = vi.fn();
    const onAdd = vi.fn();
    const onUpdate = vi.fn();
    const onDelete = vi.fn();
    const onTranscribe = vi.fn();
    const onExport = vi.fn();
    const onStyle = vi.fn();

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root?.render(
        <TimelineCaptionsDrawer
          open
          onClose={vi.fn()}
          document={DOC}
          selectedSegmentId="seg-1"
          playheadUs={1_500_000}
          language="fa"
          onLanguageChange={vi.fn()}
          asrModel="whisper-small"
          onAsrModelChange={vi.fn()}
          onTranscribeLocal={onTranscribe}
          onSelectSegment={onSelect}
          onAddCue={onAdd}
          onUpdateCue={onUpdate}
          onDeleteCue={onDelete}
          onImportSubtitles={vi.fn()}
          onExportSubtitles={onExport}
          onOpenInspectorStyling={onStyle}
        />,
      );
    });

    // Natural bidi textarea
    const textarea = host.querySelector<HTMLTextAreaElement>('[aria-label="Cue seg-1 text"]')!;
    expect(textarea.getAttribute('dir')).toBe('auto');

    // Selecting row seeks to exact segment startUs
    act(() => {
      host?.querySelector<HTMLElement>('[data-cue-id="seg-2"]')?.click();
    });
    expect(onSelect).toHaveBeenCalledWith('seg-2', 3_000_000);

    // Add cue, delete cue, local ASR, SRT & VTT export, and Inspector style routing
    act(() => {
      host?.querySelector<HTMLButtonElement>('[data-testid="cc-add-cue"]')?.click();
      host?.querySelector<HTMLButtonElement>('[aria-label="Delete cue seg-1"]')?.click();
      host?.querySelector<HTMLButtonElement>('[data-testid="cc-transcribe-local"]')?.click();
      host?.querySelector<HTMLButtonElement>('[data-testid="cc-export-srt"]')?.click();
      host?.querySelector<HTMLButtonElement>('[data-testid="cc-export-vtt"]')?.click();
      host?.querySelector<HTMLButtonElement>('[data-testid="cc-route-inspector-style"]')?.click();
    });
    expect(onAdd).toHaveBeenCalledWith(1_500_000);
    expect(onDelete).toHaveBeenCalledWith('seg-1');
    expect(onTranscribe).toHaveBeenCalledWith({ language: 'fa', model: 'whisper-small' });
    expect(onExport).toHaveBeenCalledWith('srt', expect.stringContaining('00:00:01,000'));
    expect(onExport).toHaveBeenCalledWith('vtt', expect.stringContaining('WEBVTT'));
    expect(onStyle).toHaveBeenCalledTimes(1);

    // Resize handle adjusts drawer height via keyboard
    const drawer = host.querySelector<HTMLElement>('[data-testid="timeline-cc-drawer"]')!;
    expect(drawer.getAttribute('data-last-export-format')).toBe('vtt');
    expect(drawer.getAttribute('data-last-export-valid')).toBe('true');
    expect(Number(drawer.getAttribute('data-last-export-chars'))).toBeGreaterThan(10);
    expect(drawer.getAttribute('data-last-export-preview')).toContain('WEBVTT');
    const beforeHeight = drawer.style.height;
    act(() => {
      host
        ?.querySelector<HTMLButtonElement>('[aria-label="Resize captions drawer"]')
        ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(drawer.style.height).not.toBe(beforeHeight);
  });

  it('normalizes legacy .text segments for search, display, selection, and valid SRT/VTT export', () => {
    const legacyDoc = {
      id: 'captions-default',
      language: 'fa',
      direction: 'auto' as const,
      speakers: [],
      words: {},
      segments: [
        {
          id: 'cue-legacy-1',
          startUs: 500_000,
          endUs: 2_500_000,
          wordIds: [],
          text: 'سلام دنیا — JOY',
        },
        {
          id: 'cue-legacy-2',
          startUs: 3_000_000,
          endUs: 5_000_000,
          wordIds: [],
          text: 'English fallback cue',
        },
      ],
    } as unknown as CaptionDocumentV1;

    const exported: Array<{ readonly format: 'srt' | 'vtt'; readonly content: string }> = [];
    const onSelect = vi.fn();

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root?.render(
        <TimelineCaptionsDrawer
          open
          onClose={vi.fn()}
          document={legacyDoc}
          playheadUs={0}
          language="fa"
          onLanguageChange={vi.fn()}
          asrModel="whisper-small"
          onAsrModelChange={vi.fn()}
          onSelectSegment={onSelect}
          onAddCue={vi.fn()}
          onUpdateCue={vi.fn()}
          onDeleteCue={vi.fn()}
          onExportSubtitles={(format, content) => exported.push({ format, content })}
        />,
      );
    });

    const drawer = host.querySelector<HTMLElement>('[data-testid="timeline-cc-drawer"]')!;
    expect(drawer.getAttribute('data-visible-cue-count')).toBe('2');

    // Uncontrolled cue selection highlights row & emits startUs
    act(() => {
      host?.querySelector<HTMLElement>('[data-cue-id="cue-legacy-1"]')?.click();
    });
    expect(onSelect).toHaveBeenCalledWith('cue-legacy-1', 500_000);
    expect(drawer.getAttribute('data-selected-segment-id')).toBe('cue-legacy-1');
    expect(
      host.querySelector('[data-cue-id="cue-legacy-1"]')?.classList.contains('is-selected'),
    ).toBe(true);

    // Search filters legacy `.text` cues cleanly
    const search = host.querySelector<HTMLInputElement>('[aria-label="Search caption cues"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(search, 'سلام');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(drawer.getAttribute('data-visible-cue-count')).toBe('1');

    // SRT export contains real Persian text & valid timestamps
    act(() => {
      host?.querySelector<HTMLButtonElement>('[data-testid="cc-export-srt"]')?.click();
    });
    expect(exported[0]?.format).toBe('srt');
    expect(exported[0]?.content).toContain('00:00:00,500 --> 00:00:02,500');
    expect(exported[0]?.content).toContain('سلام دنیا — JOY');
    expect(drawer.getAttribute('data-last-export-format')).toBe('srt');
    expect(drawer.getAttribute('data-last-export-valid')).toBe('true');
  });
});
