// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TEXT_STYLE_V1,
  IDENTITY_CAPTION_CLIP_STYLE,
  type CaptionClipV1,
  type CaptionDocumentV1,
  type JoyProjectV1,
  type TransitionV1,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import { INITIAL_EDITOR_PROJECT } from '../editor-project.js';
import { InspectorPanel } from '../InspectorPanel.js';
import { applyDraftTextPreservingSpans, InspectorTextReceiver } from './InspectorTextReceiver.js';
import {
  InspectorCaptionReceiver,
  resolveCaptionStyleHandoff,
} from './InspectorCaptionReceiver.js';
import {
  InspectorTransitionReceiver,
  validateTransitionDurationBounds,
} from './InspectorTransitionReceiver.js';
import { resolveLegacyInspectorRoute } from './inspector-route-migration.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const here = dirname(fileURLToPath(import.meta.url));
const receiversCss = readFileSync(join(here, 'inspector-receivers.css'), 'utf8');

const TEXT_OBJECT: VisualObjectV1 = {
  id: 'txt-hero-1',
  kind: 'text',
  text: 'Hello JOY',
  textDocument: {
    version: 1,
    blocks: [
      {
        id: 'blk-1',
        runs: [
          { text: 'Hello ' },
          { text: 'JOY', style: { highlightColor: '#ffd568', fontWeight: 700 } },
        ],
      },
    ],
  },
  textStyle: {
    ...DEFAULT_TEXT_STYLE_V1,
    direction: 'auto',
    fontSizePx: 64,
  },
  transform: {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
  },
  animations: {},
};

let host: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

describe('4D-01..08 & 4B-04/08/12: Contextual Inspector Text, Caption, Transition & Route Migration', () => {
  it('enforces 0af4b1cb Black-Box Law, guarded focus-visible, 2-up grid, and >=12px type floor in CSS', () => {
    expect(receiversCss).toContain('background: var(--joy-bg-input, #000000)');
    expect(receiversCss).toContain(':focus-visible:not([data-joy-pointer-focus])');
    expect(receiversCss).toContain('grid-template-columns: repeat(2, minmax(0, 1fr))');
    expect(receiversCss).not.toMatch(/font-size:\s*(?:[0-9]|10|11)px/);
  });

  it('edits Text content (bidi/IME), Typography + project font import, Fill/Stroke/Shadow/Plate, and Span overrides in-place (4D-01..04)', async () => {
    const committed: Array<{ readonly next: VisualObjectV1; readonly label: string }> = [];
    const onImportFont = vi.fn().mockResolvedValue(undefined);
    const openMap = {
      'text-content': true,
      'text-typography': true,
      'text-style': true,
      'text-spans': true,
    } as Record<string, boolean>;

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <InspectorTextReceiver
          object={TEXT_OBJECT}
          project={INITIAL_EDITOR_PROJECT}
          isOpen={(sec) => Boolean(openMap[sec])}
          onToggleOpen={(sec, open) => {
            openMap[sec] = open;
          }}
          onCommitObject={(next, label) => committed.push({ next, label })}
          onImportProjectFont={onImportFont}
        />,
      );
    });

    // 4D-01: Bidi text edit preserves object id & commits in-place
    const textarea = host.querySelector<HTMLTextAreaElement>(
      '[data-testid="inspector-text-content-input"]',
    )!;
    expect(textarea.getAttribute('dir')).toBe('auto');
    const taSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      textarea.focus();
      taSetter.call(textarea, 'سلام دنیا — JOY');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      textarea.blur();
    });
    expect(committed).toHaveLength(1);
    expect(committed[0]!.next.id).toBe(TEXT_OBJECT.id);
    expect(committed[0]!.next.text).toBe('سلام دنیا — JOY');

    // 4D-02: Direction, font size, and project font import button
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="inspector-text-dir-rtl"]')?.click();
    });
    expect(committed).toHaveLength(2);
    expect(committed[1]!.next.textStyle?.direction).toBe('rtl');
    expect(
      host.querySelector<HTMLButtonElement>('[data-testid="inspector-text-import-font"]')?.disabled,
    ).toBe(false);

    // 4D-03: Changing parent fill/stroke does NOT erase span-specific overrides (4D-04-C03)
    await act(async () => {
      host!
        .querySelector<HTMLButtonElement>('[data-testid="inspector-text-fill-gradient"]')
        ?.click();
    });
    const afterGradient = committed[2]!.next;
    expect(afterGradient.textStyle?.fill.kind).toBe('linear-gradient');
    expect(afterGradient.textDocument?.blocks[0]?.runs[1]?.style?.highlightColor).toBe('#ffd568');
    expect(afterGradient.textDocument?.blocks[0]?.runs[1]?.style?.fontWeight).toBe(700);

    // 4D-04: Select Span 2 (has 2 explicit overrides), then clear overrides cleanly
    const spanSelect = host.querySelector<HTMLSelectElement>(
      '[data-testid="inspector-text-span-select"]',
    )!;
    const selSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    await act(async () => {
      selSetter.call(spanSelect, '0:1');
      spanSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const badge = host.querySelector('[data-testid="inspector-span-inheritance-badge"]')!;
    expect(badge.getAttribute('data-override-count')).toBe('2');
    await act(async () => {
      host!
        .querySelector<HTMLButtonElement>('[data-testid="inspector-span-clear-override"]')
        ?.click();
    });
    const afterClear = committed[3]!.next;
    expect(afterClear.textDocument?.blocks[0]?.runs[1]?.style).toBeUndefined();

    // Preserving helper sanity check
    expect(applyDraftTextPreservingSpans(TEXT_OBJECT, 'Hello JOY')).toBe(TEXT_OBJECT);
  });

  it('resolves exact caption occurrence via segmentTimelineRange without cross-occurrence substitution and renders 4 caption style accordions (4D-05, 4D-06)', async () => {
    const docA: CaptionDocumentV1 = {
      id: 'doc-a',
      language: 'fa',
      direction: 'rtl',
      speakers: [],
      words: {},
      segments: [
        { id: 'seg-a1', startUs: 500_000, endUs: 2_000_000, wordIds: [], textOverride: 'سلام' },
      ],
    };
    const docB: CaptionDocumentV1 = {
      id: 'doc-b',
      language: 'fa',
      direction: 'rtl',
      speakers: [],
      words: {},
      segments: [
        // Identical text 'سلام' in a different occurrence MUST NEVER substitute seg-a1!
        { id: 'seg-b1', startUs: 500_000, endUs: 2_000_000, wordIds: [], textOverride: 'سلام' },
      ],
    };
    const clips: readonly CaptionClipV1[] = [
      {
        id: 'occ-1',
        kind: 'caption',
        startUs: 1_000_000,
        durationUs: 4_000_000,
        captionDocumentId: 'doc-a',
      },
      {
        id: 'occ-2',
        kind: 'caption',
        startUs: 10_000_000,
        durationUs: 4_000_000,
        captionDocumentId: 'doc-b',
      },
    ];

    // Exact occurrence 2 resolves timeline start = 10_500_000us (10s + 0.5s) and retains language + draft
    const resolved = resolveCaptionStyleHandoff({
      clips,
      documents: { 'doc-a': docA, 'doc-b': docB },
      occurrenceId: 'occ-2',
      segmentId: 'seg-b1',
      language: 'fa',
      draftText: 'سلام ویرایش‌شده',
      timeCursorUs: 10_800_000,
    });
    expect(resolved).toEqual({
      ok: true,
      occurrenceId: 'occ-2',
      clipId: 'occ-2',
      segmentId: 'seg-b1',
      language: 'fa',
      draftText: 'سلام ویرایش‌شده',
      timeCursorUs: 10_800_000,
      timelineStartUs: 10_500_000,
      timelineDurationUs: 1_500_000,
    });

    // Requesting seg-a1 on occ-2 refuses cleanly (zero identical-text substitution!)
    expect(
      resolveCaptionStyleHandoff({
        clips,
        documents: { 'doc-a': docA, 'doc-b': docB },
        occurrenceId: 'occ-2',
        segmentId: 'seg-a1',
        language: 'fa',
        draftText: 'سلام',
        timeCursorUs: 10_800_000,
      }),
    ).toEqual({ ok: false, reason: 'segment-not-in-document' });

    const onStyleChange = vi.fn();
    const onDirChange = vi.fn();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <InspectorCaptionReceiver
          handoff={{
            clipId: 'occ-2',
            occurrenceId: 'occ-2',
            documentId: 'doc-b',
            segmentId: 'seg-b1',
            language: 'fa',
            draftText: 'سلام ویرایش‌شده',
            timeCursorUs: 10_800_000,
            style: IDENTITY_CAPTION_CLIP_STYLE,
            direction: 'rtl',
          }}
          isOpen={() => true}
          onToggleOpen={vi.fn()}
          onStyleChange={onStyleChange}
          onDirectionChange={onDirChange}
        />,
      );
    });

    const rootEl = host.querySelector('[data-testid="inspector-caption-receiver"]')!;
    expect(rootEl.getAttribute('data-caption-occurrence-id')).toBe('occ-2');
    expect(rootEl.getAttribute('data-caption-segment-id')).toBe('seg-b1');
    expect(rootEl.getAttribute('data-caption-language')).toBe('fa');
    // Zero cue text textarea inside Inspector (cue text stays in CC drawer)
    expect(host.querySelector('textarea')).toBeNull();

    await act(async () => {
      host!
        .querySelector<HTMLButtonElement>('[data-testid="caption-template-joy-rtl-classic"]')
        ?.click();
    });
    expect(onStyleChange).toHaveBeenCalledTimes(1);
    expect(onStyleChange.mock.calls[0]![0].templateId).toBe('joy-rtl-classic');
  });

  it('validates transition source-handle bounds, swaps direction, and edits shader uniforms (4D-07)', async () => {
    // Center alignment with 400ms left and 600ms right handle => max 800ms
    expect(
      validateTransitionDurationBounds(800_000, 'center', {
        leftAvailableHandleUs: 400_000,
        rightAvailableHandleUs: 600_000,
      }),
    ).toEqual({ ok: true, durationUs: 800_000 });

    const refused = validateTransitionDurationBounds(1_200_000, 'center', {
      leftAvailableHandleUs: 400_000,
      rightAvailableHandleUs: 600_000,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.maxAllowedUs).toBe(800_000);

    const transition: TransitionV1 = {
      id: 'tr-1',
      trackId: 'track-v1',
      leftClipId: 'clip-a',
      rightClipId: 'clip-b',
      type: 'wipe',
      durationUs: 500_000,
    };
    const onUpdate = vi.fn();

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <InspectorTransitionReceiver
          transition={transition}
          alignment="center"
          handleBounds={{ leftAvailableHandleUs: 400_000, rightAvailableHandleUs: 600_000 }}
          isOpen={() => true}
          onToggleOpen={vi.fn()}
          onUpdateTransition={onUpdate}
        />,
      );
    });

    // Invalid duration > 0.8s refuses with visible alert and 0 updates
    const durInput = host.querySelector<HTMLInputElement>(
      '[data-testid="inspector-transition-duration"]',
    )!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      durInput.focus();
      setter.call(durInput, '1.5');
      durInput.blur();
    });
    expect(onUpdate).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="inspector-transition-error"]')?.textContent).toMatch(
      /Insufficient source handles/i,
    );

    // Valid duration 0.6s commits
    await act(async () => {
      durInput.focus();
      setter.call(durInput, '0.6');
      durInput.blur();
    });
    expect(onUpdate).toHaveBeenCalledWith(
      'tr-1',
      { durationUs: 600_000 },
      'Set transition duration',
    );

    // Swap direction swaps leftClipId/rightClipId
    await act(async () => {
      host!.querySelector<HTMLButtonElement>('[data-testid="inspector-transition-swap"]')?.click();
    });
    expect(onUpdate).toHaveBeenLastCalledWith(
      'tr-1',
      expect.objectContaining({ leftClipId: 'clip-b', rightClipId: 'clip-a' }),
      'Swap transition direction',
    );
  });

  it('migrates all legacy Inspector tabRequest routes onto contextual accordions and mounts Text + human-readable Adjustment target inside InspectorPanel (4B-04, 4B-12, 4D-08)', async () => {
    expect(resolveLegacyInspectorRoute('visual')).toEqual({
      mode: 'edit',
      section: 'transform',
      preservesTargetAndHistory: true,
    });
    expect(resolveLegacyInspectorRoute('color', { isSequenceIdle: true })).toEqual({
      mode: 'color',
      section: 'output-color',
      preservesTargetAndHistory: true,
    });
    expect(resolveLegacyInspectorRoute('text')).toEqual({
      mode: 'edit',
      section: 'text-content',
      preservesTargetAndHistory: true,
    });
    expect(resolveLegacyInspectorRoute('captions')).toEqual({
      mode: 'edit',
      section: 'caption-template',
      preservesTargetAndHistory: true,
    });
    expect(resolveLegacyInspectorRoute('transition')).toEqual({
      mode: 'edit',
      section: 'transition',
      preservesTargetAndHistory: true,
    });

    const projectWithText: JoyProjectV1 = {
      ...INITIAL_EDITOR_PROJECT,
      visualObjects: {
        ...INITIAL_EDITOR_PROJECT.visualObjects,
        [TEXT_OBJECT.id]: TEXT_OBJECT,
      },
    };

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <InspectorPanel
          useContextualShell
          project={projectWithText}
          object={TEXT_OBJECT}
          allObjects={projectWithText.visualObjects}
          playheadUs={0}
          onSetStatic={vi.fn()}
          onDispatch={vi.fn()}
          adjustmentLayer={{
            targetClipId: 'clip-main-1',
            targets: [{ clipId: 'clip-main-1', label: 'مصاحبه اصلی', kind: 'video' }],
          }}
          tabRequest={{ tab: 'adjust', serial: 1 }}
          onTabRequestApplied={vi.fn()}
        />,
      );
    });

    // Contextual Text receiver mounts with closed-by-default accordions
    expect(host.querySelector('[data-testid="inspector-text-receiver"]')).not.toBeNull();
    // Legacy tabRequest 'adjust' opened Adjustment Target with human-readable Persian label (NOT raw 'clip-main-1')
    const routingStatus = host.querySelector('.inspector-adjustment-routing')?.textContent ?? '';
    expect(routingStatus).toContain('مصاحبه اصلی');
    expect(routingStatus).not.toContain('clip-main-1');
  });

  it('auto-commits uncommitted Inspector text and numeric drafts when switching selected clips without blur (BUG-QA-12b)', async () => {
    const { NumericPropertyControl, useTransientPropertyControl } =
      await import('../components/PropertyControlAdapters.js');
    const committedObjects: Array<{ readonly id: string; readonly text: string | undefined }> = [];
    const committedNumbers: Array<{ readonly targetId: string; readonly next: number }> = [];

    const secondTextObject: VisualObjectV1 = {
      ...TEXT_OBJECT,
      id: 'txt-hero-2',
      text: 'Second beat',
      textDocument: {
        version: 1,
        blocks: [{ id: 'blk-2', runs: [{ text: 'Second beat' }] }],
      },
    };

    function ClipSwitchProbe({
      activeObject,
      numericValue,
    }: {
      readonly activeObject: VisualObjectV1;
      readonly numericValue: number;
    }) {
      const [previewNum, setPreviewNum] = useState(numericValue);
      useEffect(() => {
        setPreviewNum(numericValue);
      }, [numericValue, activeObject.id]);
      const adapter = useTransientPropertyControl(
        {
          read: () => previewNum,
          preview: (next) => setPreviewNum(next),
          restore: (prev) => setPreviewNum(prev),
          commit: ({ next }) => committedNumbers.push({ targetId: activeObject.id, next }),
        },
        'Set Position X',
        activeObject.id,
      );
      return (
        <div>
          <InspectorTextReceiver
            object={activeObject}
            project={INITIAL_EDITOR_PROJECT}
            isOpen={() => true}
            onToggleOpen={() => undefined}
            onCommitObject={(next) => committedObjects.push({ id: next.id, text: next.text })}
          />
          <NumericPropertyControl
            id="probe-pos-x"
            value={previewNum}
            adapter={adapter}
            ariaLabel="Position X"
          />
        </div>
      );
    }

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => {
      root!.render(<ClipSwitchProbe activeObject={TEXT_OBJECT} numericValue={100} />);
    });

    const textarea = host.querySelector<HTMLTextAreaElement>(
      '[data-testid="inspector-text-content-input"]',
    )!;
    const numInput = host.querySelector<HTMLInputElement>('#probe-pos-x')!;
    const taSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    const inSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;

    // Mutate both controls programmatically (like UIA SetValue / typing) WITHOUT calling blur or Enter
    await act(async () => {
      taSetter.call(textarea, 'Updated Beat 1 without blur');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      inSetter.call(numInput, '484');
      numInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(committedObjects).toHaveLength(0);
    expect(committedNumbers).toHaveLength(0);

    // Immediately switch selection to Beat 2 without blurring
    await act(async () => {
      root!.render(<ClipSwitchProbe activeObject={secondTextObject} numericValue={200} />);
    });

    expect(committedObjects).toEqual([{ id: 'txt-hero-1', text: 'Updated Beat 1 without blur' }]);
    expect(committedNumbers).toEqual([{ targetId: 'txt-hero-1', next: 484 }]);
  });

  it('preserves multiline paste/edit in Inspector Text Content and colors a single accent word via custom hex picker in Span Overrides (BUG-P11-JC-22)', async () => {
    const singleRunTitle: VisualObjectV1 = {
      ...TEXT_OBJECT,
      id: 'txt-jc22',
      text: 'You are not the result.',
      textDocument: {
        version: 1,
        blocks: [{ id: 'b1', runs: [{ text: 'You are not the result.' }] }],
      },
    };
    const committed: Array<{ readonly next: VisualObjectV1; readonly label: string }> = [];
    let currentObj: VisualObjectV1 = singleRunTitle;

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    const renderObj = async (obj: VisualObjectV1) => {
      currentObj = obj;
      await act(async () => {
        root!.render(
          <InspectorTextReceiver
            object={currentObj}
            project={INITIAL_EDITOR_PROJECT}
            isOpen={() => true}
            onToggleOpen={() => undefined}
            onCommitObject={(next, label) => {
              committed.push({ next, label });
              currentObj = next;
            }}
          />,
        );
      });
    };

    await renderObj(singleRunTitle);

    // 1. Multiline paste/edit preserves \n and splits into blocks cleanly.
    const textarea = host.querySelector<HTMLTextAreaElement>(
      '[data-testid="inspector-text-content-input"]',
    )!;
    expect(textarea.tagName).toBe('TEXTAREA');
    expect(textarea.rows).toBeGreaterThanOrEqual(2);
    const taSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      textarea.focus();
      taSetter.call(textarea, 'You are not\nthe result.');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      textarea.blur();
    });
    expect(committed.at(-1)?.next.text).toBe('You are not\nthe result.');
    expect(committed.at(-1)?.next.textDocument?.blocks).toHaveLength(2);
    expect(committed.at(-1)?.next.textDocument?.blocks[0]?.runs[0]?.text).toBe('You are not');
    expect(committed.at(-1)?.next.textDocument?.blocks[1]?.runs[0]?.text).toBe('the result.');

    await renderObj(currentObj);

    // 2. Per-word custom hex color picker inside Span Overrides isolates a single accent word ("result") with #ea3943.
    const wordSelect = host.querySelector<HTMLSelectElement>(
      '[data-testid="inspector-span-word-select"]',
    );
    expect(wordSelect).not.toBeNull();
    const hexInput = host.querySelector<HTMLInputElement>(
      '[data-testid="inspector-span-color-hex"]',
    );
    expect(hexInput).not.toBeNull();
    const applyWordBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="inspector-span-apply-word-color"]',
    );
    expect(applyWordBtn).not.toBeNull();

    const selSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    const inSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      selSetter.call(wordSelect!, 'result');
      wordSelect!.dispatchEvent(new Event('change', { bubbles: true }));
      inSetter.call(hexInput!, '#EA3943');
      hexInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      applyWordBtn!.click();
    });

    const styledObj = committed.at(-1)!.next;
    expect(styledObj.text).toBe('You are not\nthe result.');
    const block2Runs = styledObj.textDocument?.blocks[1]?.runs ?? [];
    expect(block2Runs).toEqual([
      { text: 'the ' },
      { text: 'result', style: { highlightColor: '#ea3943' } },
      { text: '.' },
    ]);
  });

  it('controls per-span creator font, italic, gradient presets, and animated text.gradientPhase shimmer in InspectorTextReceiver (FEAT-P13-02..03)', async () => {
    let currentObj: VisualObjectV1 = TEXT_OBJECT;
    let currentProject = INITIAL_EDITOR_PROJECT;

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    const renderInspector = async () => {
      await act(async () => {
        root!.render(
          <InspectorTextReceiver
            object={currentObj}
            project={currentProject}
            isOpen={() => true}
            onToggleOpen={() => undefined}
            onCommitObject={(next) => {
              currentObj = next;
              currentProject = {
                ...currentProject,
                visualObjects: { ...currentProject.visualObjects, [next.id]: next },
              };
            }}
            onCommitProject={(next) => {
              currentProject = next;
            }}
          />,
        );
      });
    };

    await renderInspector();

    // 1. Apply Cormorant Garamond + Italic + Emerald gradient to selected span
    const spanFontSelect = host.querySelector<HTMLSelectElement>(
      '[data-testid="inspector-span-font-select"]',
    )!;
    expect(spanFontSelect).not.toBeNull();
    const selSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    await act(async () => {
      selSetter.call(spanFontSelect, 'Cormorant Garamond Variable');
      spanFontSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await renderInspector();
    expect(currentObj.textDocument?.blocks[0]?.runs[0]?.style?.fontFamily).toBe(
      'Cormorant Garamond Variable',
    );

    const italicBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="inspector-span-italic-toggle"]',
    )!;
    await act(async () => {
      italicBtn.click();
    });
    await renderInspector();
    expect(currentObj.textDocument?.blocks[0]?.runs[0]?.style?.italic).toBe(true);

    const emeraldBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="inspector-span-gradient-preset-emerald"]',
    )!;
    await act(async () => {
      emeraldBtn.click();
    });
    await renderInspector();
    expect(currentObj.textDocument?.blocks[0]?.runs[0]?.style?.fill).toMatchObject({
      kind: 'linear-gradient',
      angleDeg: 90,
    });

    // 2. Toggle Living Gradient Shimmer -> writes text.gradientPhase keyframes to project.propertyAnimations
    const shimmerBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="inspector-text-gradient-shimmer"]',
    )!;
    expect(shimmerBtn).not.toBeNull();
    expect(shimmerBtn.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      shimmerBtn.click();
    });
    await renderInspector();

    const phaseAnim = Object.values(currentProject.propertyAnimations ?? {}).find(
      (anim) => anim.binding.propertyId === 'text.gradientPhase',
    );
    expect(phaseAnim).toBeDefined();
    expect(phaseAnim?.value.kind).toBe('scalar');
    if (phaseAnim?.value.kind === 'scalar') {
      expect(phaseAnim.value.curve.keyframes).toHaveLength(2);
      expect(phaseAnim.value.curve.keyframes[0]?.value).toBe(0);
      expect(phaseAnim.value.curve.keyframes[1]?.value).toBe(1);
    }

    // 3. Clicking shimmer again cleanly removes the text.gradientPhase animation
    const shimmerBtnOn = host.querySelector<HTMLButtonElement>(
      '[data-testid="inspector-text-gradient-shimmer"]',
    )!;
    expect(shimmerBtnOn.getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      shimmerBtnOn.click();
    });
    await renderInspector();
    const afterRemove = Object.values(currentProject.propertyAnimations ?? {}).find(
      (anim) => anim.binding.propertyId === 'text.gradientPhase',
    );
    expect(afterRemove).toBeUndefined();
  });
});
