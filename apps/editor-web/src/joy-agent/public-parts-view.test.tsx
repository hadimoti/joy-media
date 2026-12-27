// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatRelativeTurnTime,
  InlinePublicAssistantTurn,
  PublicPartsConversationView,
  redactPublicToolDetail,
  shouldAutoScrollConversation,
  WorkingElapsedLabel,
  type PublicConversationTurn,
} from './public-parts-view.js';
import { JoyCodeInlineText, JoyCodeMarkdown } from '../joy-code-inline-marks.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const activeRoots: Array<{ root: Root; host: HTMLElement }> = [];

afterEach(async () => {
  while (activeRoots.length > 0) {
    const entry = activeRoots.pop()!;
    await act(async () => {
      entry.root.unmount();
    });
    entry.host.remove();
  }
});

describe('6D-04: inline live public parts with clean collapsible conversation rhythm', () => {
  it('renders right user bubbles, left assistant prose with dir=auto, inline Working without fabricated reasoning, and zero speaker headers', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    activeRoots.push({ root, host });

    const turns: PublicConversationTurn[] = [
      { id: 'u1', role: 'user', text: 'سلام، اول کلیپ را کوتاه کن' },
      {
        id: 'a1',
        role: 'assistant',
        isLive: true,
        workingElapsedSeconds: 4,
        // Empty reasoning must be omitted rather than fabricated!
        reasoning: { id: 'r1', summary: '   ' },
      },
    ];

    await act(async () => {
      root.render(<PublicPartsConversationView turns={turns} />);
    });

    const userBubble = host.querySelector('.joy-public-user-bubble');
    expect(userBubble?.getAttribute('dir')).toBe('auto');
    expect(userBubble?.textContent).toContain('سلام');

    // No repeated speaker headers or sticky footer status.
    expect(host.textContent).not.toContain('You');
    expect(host.textContent).not.toContain('Joy Code');
    expect(host.querySelector('.joy-code-activity-status')).toBeNull();

    // Empty reasoning omitted; inline Working + elapsed time rendered as last left-aligned turn.
    expect(host.querySelector('[data-part-kind="reasoning"]')).toBeNull();
    const liveTurn = host.querySelector('[data-joy-live-turn="true"]');
    expect(liveTurn).not.toBeNull();
    expect(liveTurn?.textContent).toContain('Working');
    expect(liveTurn?.textContent).toContain('0:04');
  });

  it('groups completed tools, redacts secrets/paths, preserves explicit expansion across updates, and surfaces actionable errors', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    activeRoots.push({ root, host });

    const baseTurns: PublicConversationTurn[] = [
      {
        id: 'a2',
        role: 'assistant',
        completedTools: [
          {
            id: 't1',
            label: 'Trimmed Intro clip',
            status: 'completed',
            argsSummary: 'source=C:\\Users\\Private\\raw.mp4 Bearer secretToken123456',
            resultSummary: 'Saved local-revision:v1:abc123',
          },
          {
            id: 't2',
            label: 'Checked audio levels',
            status: 'completed',
            resultSummary: 'Peak -2.4 dBFS',
          },
        ],
        text: 'Trimmed the intro cleanly.',
        errorMessage:
          'Network timeout while checking stock API (sk-1234567890abcdef1234). Retry when online.',
      },
    ];

    await act(async () => {
      root.render(<PublicPartsConversationView turns={baseTurns} />);
    });

    // Collapsed by default.
    const trigger = host.querySelector<HTMLButtonElement>(
      '[data-part-kind="completed-tools"] .joy-public-accordion-trigger',
    )!;
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.textContent).toContain('Completed 2 actions');

    // Explicitly expand -> survives subsequent live update!
    await act(async () => {
      trigger.click();
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    await act(async () => {
      root.render(
        <PublicPartsConversationView
          turns={[baseTurns[0]!, { id: 'u2', role: 'user', text: 'Next step' }]}
        />,
      );
    });
    expect(
      host
        .querySelector('[data-part-kind="completed-tools"] .joy-public-accordion-trigger')
        ?.getAttribute('aria-expanded'),
    ).toBe('true');

    // Redaction verified across args, results, and actionable errors.
    const content = host.textContent ?? '';
    expect(content).not.toContain('C:\\Users\\Private');
    expect(content).not.toContain('secretToken123456');
    expect(content).not.toContain('local-revision:v1:abc123');
    expect(content).not.toContain('sk-1234567890abcdef1234');
    expect(content).toContain('[local-path]');
    expect(content).toContain('Bearer [redacted]');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Retry when online.');
  });

  it('auto-scrolls only while near the bottom and redacts standalone strings', () => {
    expect(
      shouldAutoScrollConversation({ scrollTop: 460, scrollHeight: 800, clientHeight: 300 }),
    ).toBe(true);
    expect(
      shouldAutoScrollConversation({ scrollTop: 100, scrollHeight: 800, clientHeight: 300 }),
    ).toBe(false);
    expect(redactPublicToolDetail('/Users/alice/video.mp4')).toBe('[local-path]');
  });

  it('renders nested collapsible code-box sub-accordions and live multi-step checklist card', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    activeRoots.push({ root, host });

    const turns: PublicConversationTurn[] = [
      {
        id: 'a-harness',
        role: 'assistant',
        isLive: true,
        workingElapsedSeconds: 7,
        completedTools: [
          {
            id: 't-overview',
            label: 'Reading project context in Joy Code',
            status: 'completed',
            argsSummary: '{"domain":"overview","cursor":0,"pageSize":32}',
            resultSummary: '{"projectId":"local-editor-project"}',
          },
          {
            id: 't-presets',
            label: 'Reading project context in Joy Code',
            status: 'completed',
            argsSummary: '{"domain":"presets","query":"title"}',
            resultSummary: '{"items":[]}',
          },
        ],
        activeTool: {
          id: 't-active',
          label: 'Reading project context in Joy Code',
          status: 'running',
        },
      },
    ];

    await act(async () => {
      root.render(<PublicPartsConversationView turns={turns} />);
    });

    // Live multi-step checklist card renders with done + in_progress rows.
    const stepsCard = host.querySelector('[data-part-kind="task-steps"]');
    expect(stepsCard).not.toBeNull();
    expect(stepsCard?.querySelectorAll('[data-step-status="done"]')).toHaveLength(2);
    expect(stepsCard?.querySelectorAll('[data-step-status="in_progress"]')).toHaveLength(1);

    // Expanding the outer actions accordion shows nested <details> sub-accordions with formatted code boxes.
    const trigger = host.querySelector<HTMLButtonElement>(
      '[data-part-kind="completed-tools"] .joy-public-accordion-trigger',
    )!;
    await act(async () => {
      trigger.click();
    });
    const subAccordions = host.querySelectorAll('details.joy-public-tool-details');
    expect(subAccordions).toHaveLength(2);
    expect(subAccordions[0]?.hasAttribute('open')).toBe(false);
    expect(subAccordions[0]?.querySelector('summary')?.textContent).toContain('Analyzed');
    expect(subAccordions[0]?.querySelector('summary')?.textContent).toContain('overview');
    expect(subAccordions[1]?.querySelector('summary')?.textContent).toContain('Searched');
    expect(subAccordions[1]?.querySelector('summary')?.textContent).toContain('presets · "title"');
    expect(subAccordions[0]?.querySelector('pre.joy-public-tool-pre')?.textContent).toContain(
      '"domain": "overview"',
    );
  });

  it('keeps live working/active-tool spinner visible after reasoning + prose arrive and pins it at the bottom below prose (BUG-QA-01)', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    activeRoots.push({ root, host });

    // 1. Between tool calls after reasoning + prose have already streamed: Working spinner MUST stay visible at bottom!
    const liveAssistantTurn: Extract<PublicConversationTurn, { role: 'assistant' }> = {
      id: 'a-live-between',
      role: 'assistant',
      isLive: true,
      workingElapsedSeconds: 42,
      reasoning: { id: 'r1', summary: 'Validating 660 frames and checking dither parity.' },
      completedTools: [{ id: 't1', label: 'Bash', status: 'completed', resultSummary: 'exit 0' }],
      text: 'Frame capture complete. Now verifying f0 === f659 parity before encoding.',
    };
    const betweenToolsTurn: PublicConversationTurn[] = [liveAssistantTurn];

    await act(async () => {
      root.render(<PublicPartsConversationView turns={betweenToolsTurn} />);
    });

    const liveTurn = host.querySelector('[data-joy-live-turn="true"]')!;
    const prose = liveTurn.querySelector('.joy-public-assistant-prose')!;
    const workingPill = liveTurn.querySelector('[data-part-kind="working"]')!;
    expect(prose).not.toBeNull();
    expect(workingPill).not.toBeNull();
    expect(workingPill.textContent).toContain('Working');
    expect(workingPill.textContent).toContain('0:42');
    // Chronological bottom: prose precedes the live working pill in DOM order!
    expect(
      Boolean(prose.compareDocumentPosition(workingPill) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // 2. When a new command starts running after prose, active-tool pill is also pinned BELOW prose!
    await act(async () => {
      root.render(
        <PublicPartsConversationView
          turns={[
            {
              ...liveAssistantTurn,
              activeTool: { id: 't2', label: 'ffmpeg -i frames/%04d.png', status: 'running' },
            },
          ]}
        />,
      );
    });

    const activePill = host.querySelector('[data-part-kind="active-tool"]')!;
    const updatedProse = host.querySelector('.joy-public-assistant-prose')!;
    expect(activePill).not.toBeNull();
    expect(activePill.textContent).toContain('ffmpeg -i frames/%04d.png');
    expect(host.querySelector('[data-part-kind="working"]')).toBeNull();
    expect(
      Boolean(updatedProse.compareDocumentPosition(activePill) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
  });

  it('renders Copy, Branch, and relative time beneath completed assistant reports with zero Like/Dislike buttons, and hides footer while live', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    activeRoots.push({ root, host });

    const writeText = vi.fn<(value: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const createdAt = new Date(Date.now() - 29 * 60_000).toISOString();
    const onBranch = vi.fn();

    // 1. While turn is still live/streaming, action footer must NOT appear yet.
    await act(async () => {
      root.render(
        <PublicPartsConversationView
          turns={[
            {
              id: 'a-report',
              role: 'assistant',
              isLive: true,
              workingElapsedSeconds: 12,
              text: 'Final export report: 1080x1920 30fps verified.',
              createdAt,
              onBranch,
            },
          ]}
        />,
      );
    });
    expect(host.querySelector('[data-part-kind="turn-footer"]')).toBeNull();

    // 2. Once turn completes (isLive: false), footer renders beneath prose with Copy, Branch, and relative time.
    await act(async () => {
      root.render(
        <PublicPartsConversationView
          turns={[
            {
              id: 'a-report',
              role: 'assistant',
              isLive: false,
              text: 'Final export report: 1080x1920 30fps verified.',
              createdAt,
              onBranch,
            },
          ]}
        />,
      );
    });

    const prose = host.querySelector('.joy-public-assistant-prose')!;
    const footer = host.querySelector('[data-part-kind="turn-footer"]')!;
    expect(prose).not.toBeNull();
    expect(footer).not.toBeNull();
    expect(Boolean(prose.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
      true,
    );

    const copyBtn = footer.querySelector<HTMLButtonElement>('button[aria-label="Copy message"]')!;
    const branchBtn = footer.querySelector<HTMLButtonElement>(
      'button[aria-label="Branch conversation"]',
    )!;
    const timeEl = footer.querySelector<HTMLTimeElement>('time.joy-public-turn-time')!;
    expect(copyBtn).not.toBeNull();
    expect(branchBtn).not.toBeNull();
    expect(timeEl).not.toBeNull();
    expect(timeEl.getAttribute('datetime')).toBe(createdAt);
    expect(timeEl.textContent).toBe('29m ago');

    // Explicitly zero Like / Dislike / Thumbs rating buttons!
    expect(
      footer.querySelector(
        '[aria-label*="like" i], [aria-label*="dislike" i], [aria-label*="thumb" i]',
      ),
    ).toBeNull();
    expect(footer.querySelectorAll('button')).toHaveLength(2);

    // Clicking Copy copies the assistant report text and shows Copied feedback.
    await act(async () => {
      copyBtn.click();
    });
    expect(writeText).toHaveBeenCalledWith('Final export report: 1080x1920 30fps verified.');
    expect(footer.querySelector('button[aria-label="Copied"]')).not.toBeNull();

    // Clicking Branch triggers session branching callback.
    await act(async () => {
      branchBtn.click();
    });
    expect(onBranch).toHaveBeenCalledTimes(1);

    // Unit-check relative timestamp tiers.
    const refNow = Date.parse('2026-12-19T12:00:00.000Z');
    expect(formatRelativeTurnTime('2026-12-19T11:59:40.000Z', refNow)).toBe('Just now');
    expect(formatRelativeTurnTime('2026-12-19T11:31:00.000Z', refNow)).toBe('29m ago');
    expect(formatRelativeTurnTime('2026-12-19T09:00:00.000Z', refNow)).toBe('3h ago');
    expect(formatRelativeTurnTime('2026-12-15T12:00:00.000Z', refNow)).toBe('4d ago');
    expect(formatRelativeTurnTime(undefined, refNow)).toBeUndefined();
  });

  it('keeps Hermes tool-call step rows visibly interleaved between prose blocks during long streaming turns (BUG-P11-JC-05)', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    activeRoots.push({ root, host });

    const turns: PublicConversationTurn[] = [
      {
        id: 'a-stream-interleaved',
        role: 'assistant',
        isLive: true,
        workingElapsedSeconds: 88,
        completedTools: [
          {
            id: 'tc-1',
            label: 'Bash',
            status: 'completed',
            argsSummary: JSON.stringify({ command: 'node render.mjs' }),
            resultSummary: JSON.stringify({ exitCode: 0 }),
          },
        ],
        timeline: [
          { kind: 'prose', id: 'prose-1', text: 'Step 1: rendering 3D hero frames.' },
          {
            kind: 'tool',
            id: 'tc-1',
            tool: {
              id: 'tc-1',
              label: 'Bash',
              status: 'completed',
              argsSummary: JSON.stringify({ command: 'node render.mjs' }),
              resultSummary: JSON.stringify({ exitCode: 0 }),
            },
          },
          { kind: 'prose', id: 'prose-2', text: 'Step 2: encoding master MP4.' },
        ],
        text: 'Step 1: rendering 3D hero frames.Step 2: encoding master MP4.',
      },
    ];

    await act(async () => {
      root.render(<PublicPartsConversationView turns={turns} />);
    });

    const liveTurn = host.querySelector('[data-joy-live-turn="true"]')!;
    const sequence = [
      ...liveTurn.querySelectorAll(
        '.joy-public-assistant-prose, [data-part-kind="inline-tool-step"]',
      ),
    ];
    expect(sequence).toHaveLength(3);
    expect(sequence[0]?.textContent).toContain('Step 1: rendering 3D hero frames.');
    expect(sequence[1]?.getAttribute('data-part-kind')).toBe('inline-tool-step');
    expect(sequence[1]?.textContent).toContain('Run');
    expect(sequence[1]?.textContent).toContain('node render.mjs');
    expect(sequence[2]?.textContent).toContain('Step 2: encoding master MP4.');
  });

  it('isolates 1-second timer ticks inside WorkingElapsedLabel without re-rendering parent and memoizes markdown/turn components (S2-ui)', async () => {
    vi.useFakeTimers();
    try {
      const host = document.createElement('div');
      document.body.append(host);
      const root = createRoot(host);
      activeRoots.push({ root, host });

      let parentRenders = 0;
      const startedAtMs = Date.now();

      function ParentProbe() {
        parentRenders += 1;
        return (
          <div data-testid="parent-probe">
            <WorkingElapsedLabel startedAtMs={startedAtMs} />
          </div>
        );
      }

      await act(async () => {
        root.render(<ParentProbe />);
      });
      expect(parentRenders).toBe(1);
      expect(host.querySelector('.joy-public-elapsed')?.textContent).toBe('0:00');

      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      expect(host.querySelector('.joy-public-elapsed')?.textContent).toBe('0:05');
      // Parent MUST NOT have re-rendered during 5 seconds of 1 Hz ticks!
      expect(parentRenders).toBe(1);

      const memoSymbol = Symbol.for('react.memo');
      expect((InlinePublicAssistantTurn as unknown as { $$typeof?: symbol }).$$typeof).toBe(
        memoSymbol,
      );
      expect((JoyCodeMarkdown as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
      expect((JoyCodeInlineText as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoSymbol);
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders compact export attachment card calling window.joyDesktop.acpRevealExport and renders empty-reply fallback summary', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    activeRoots.push({ root, host });

    const revealSpy = vi.fn().mockResolvedValue({ ok: true });
    const prevDesktop = (window as unknown as { joyDesktop?: unknown }).joyDesktop;
    (window as unknown as { joyDesktop?: unknown }).joyDesktop = {
      channels: [],
      invoke: vi.fn(),
      acpRevealExport: revealSpy,
    };

    try {
      const turns: PublicConversationTurn[] = [
        {
          id: 'a-empty-tools',
          role: 'assistant',
          isLive: false,
          completedTools: [
            { id: 't1', label: 'Bash', status: 'completed' },
            { id: 't2', label: 'joy_edit', status: 'completed' },
          ],
        },
        {
          id: 'a-export-only',
          role: 'assistant',
          isLive: false,
          completedTools: [{ id: 't3', label: 'joy_render', status: 'completed' }],
          exports: [
            {
              exportId: 'exp_reel_01',
              fileName: 'project15-v123-final.mp4',
              bytes: 19_293_798,
              durationSec: 22,
              width: 1080,
              height: 1920,
              fps: 30,
            },
          ],
        },
      ];

      await act(async () => {
        root.render(<PublicPartsConversationView turns={turns} />);
      });

      const renderedTurns = host.querySelectorAll('[data-testid="joy-public-turn"]');
      expect(renderedTurns).toHaveLength(2);
      expect(
        renderedTurns[0]?.querySelector('[data-part-kind="empty-reply-fallback"]')?.textContent,
      ).toBe('Completed 2 actions (no additional text reply).');
      expect(
        renderedTurns[1]?.querySelector('[data-part-kind="empty-reply-fallback"]')?.textContent,
      ).toContain('Export ready: project15-v123-final.mp4');

      const card = renderedTurns[1]?.querySelector('[data-testid="joy-export-attachment-card"]');
      expect(card).not.toBeNull();
      expect(card?.textContent).toContain('project15-v123-final.mp4');
      expect(card?.textContent).toContain('0:22 · 1080×1920 · 18.4 MB');

      const revealBtn = card?.querySelector<HTMLButtonElement>(
        'button.joy-public-export-reveal-btn',
      );
      expect(revealBtn?.textContent).toBe('Show in Folder');
      await act(async () => {
        revealBtn!.click();
      });
      expect(revealSpy).toHaveBeenCalledWith('exp_reel_01');
    } finally {
      if (prevDesktop === undefined) {
        delete (window as unknown as { joyDesktop?: unknown }).joyDesktop;
      } else {
        (window as unknown as { joyDesktop?: unknown }).joyDesktop = prevDesktop;
      }
    }
  });
});
