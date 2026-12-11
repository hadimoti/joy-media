// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { applyCaptionProjectCommand } from '@joy-media/captions-core';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import type { VisualObjectTransaction } from '@joy-media/property-system';
import type { CaptionDocumentV1 } from '@joy-media/project-schema';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { CaptionsPanel } from './CaptionsPanel.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';
import { compileJoyCodeCaptionOperation } from './joy-code-caption-operations.js';
import { withSpeechCaptionClipPlacement } from './speech-voice-placement.js';
import { buildCaptionLayerInsertion, createCaptionLayerToken } from './caption-layer.js';

async function waitForSpeechPanel(container: HTMLElement): Promise<void> {
  if (container.querySelector('.speech-generation-panel') !== null) return;
  await vi.waitFor(
    async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(container.querySelector('.speech-generation-panel')).not.toBeNull();
    },
    { timeout: 5_000, interval: 10 },
  );
}

describe('transcript word trim affordance', () => {
  it('only offers a word picker for session-authorized captions and invokes the chosen word', async () => {
    const project = structuredClone(INITIAL_EDITOR_PROJECT);
    const doc = project.captionDocuments['captions-fa']!;
    Object.assign(doc, {
      transcriptSource: {
        media: { clip: { startUs: 0, durationUs: 4_000_000 } },
        caption: { visualClip: { startUs: 0, durationUs: 4_000_000 } },
      },
    });
    const firstWord = doc.segments.flatMap((segment) => segment.wordIds)[1]!;
    const onTrimWord = vi.fn(async () => undefined);
    const container = window.document.createElement('div');
    window.document.body.append(container);
    const root = createRoot(container);
    const render = async (allowed: boolean) =>
      act(async () =>
        root.render(
          <CaptionsPanel
            project={project}
            playheadUs={0}
            onSeek={() => undefined}
            onDispatch={() => undefined}
            onTranscribe={async () => undefined}
            onTrimWord={onTrimWord}
            canTrimWords={() => allowed}
            transcriptionError={undefined}
            onProjectChange={() => undefined}
          />,
        ),
      );
    await render(false);
    expect(
      [...container.querySelectorAll('summary')].some((item) => item.textContent === 'Trim a word'),
    ).toBe(false);
    await render(true);
    expect(
      [...container.querySelectorAll('summary')].some((item) => item.textContent === 'Trim a word'),
    ).toBe(true);
    const button = [...container.querySelectorAll('button')].find(
      (item) => item.getAttribute('aria-label') === `Trim word ${doc.words[firstWord]!.text}`,
    );
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(onTrimWord).toHaveBeenCalledWith(doc.id, firstWord);
    expect(
      [...container.querySelectorAll('button')].some(
        (item) => item.getAttribute('aria-label') === 'Trim word Welcome',
      ),
    ).toBe(false);
    await act(async () => root.unmount());
    container.remove();
  });
});

describe('caption file import concurrency', () => {
  const srt = '1\n00:00:00,000 --> 00:00:01,000\nImported\n';

  async function setup() {
    let project = structuredClone(INITIAL_EDITOR_PROJECT);
    const original = project.captionDocuments['captions-fa']!;
    project = {
      ...project,
      captionDocuments: {
        ...project.captionDocuments,
        [original.id]: {
          ...original,
          speakers: [],
          words: Object.fromEntries(
            Object.entries(original.words).map(([id, word]) => {
              const { confidence: _confidence, speakerId: _speakerId, ...plain } = word;
              return [id, plain];
            }),
          ),
          segments: original.segments.map(({ speakerId: _speakerId, ...segment }) => segment),
        },
      },
    };
    const dispatch = vi.fn();
    const container = window.document.createElement('div');
    window.document.body.append(container);
    const root = createRoot(container);
    let active = true;
    const render = async () =>
      act(async () =>
        root.render(
          <CaptionsPanel
            project={project}
            playheadUs={0}
            onSeek={() => undefined}
            onDispatch={dispatch}
            onTranscribe={async () => undefined}
            transcriptionError={undefined}
            onProjectChange={() => undefined}
            getImportProject={() => (active ? project : undefined)}
          />,
        ),
      );
    await render();
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const start = async () => {
      let resolve!: (text: string) => void;
      const file = new File([''], 'captions.srt');
      Object.defineProperty(file, 'text', {
        value: () =>
          new Promise<string>((done) => {
            resolve = done;
          }),
      });
      Object.defineProperty(input, 'files', { configurable: true, value: [file] });
      await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
      return async () => act(async () => resolve(srt));
    };
    return {
      container,
      input,
      dispatch,
      start,
      render,
      root,
      get project() {
        return project;
      },
      setProject(next: typeof project) {
        project = next;
      },
      deactivate() {
        active = false;
      },
    };
  }

  it('rejects edits made to the target while the file is reading', async () => {
    const fixture = await setup();
    const finish = await fixture.start();
    const old = fixture.project.captionDocuments['captions-fa']!;
    fixture.setProject({
      ...fixture.project,
      captionDocuments: {
        ...fixture.project.captionDocuments,
        [old.id]: {
          ...old,
          segments: [...old.segments, { id: 'new', startUs: 0, endUs: 1, wordIds: [] }],
        },
      },
    });
    await finish();
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(fixture.container.querySelector('[role="alert"]')?.textContent).toContain('changed');
    expect(fixture.input.files?.[0]?.name).toBe('captions.srt');
    await act(async () => fixture.root.unmount());
    fixture.container.remove();
  });

  it('rejects a changed project selection', async () => {
    const fixture = await setup();
    const finish = await fixture.start();
    fixture.deactivate();
    await finish();
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(fixture.container.querySelector('[role="alert"]')?.textContent).toContain('changed');
    await act(async () => fixture.root.unmount());
    fixture.container.remove();
  });

  it('ignores an older read when another file is selected', async () => {
    const fixture = await setup();
    const finishFirst = await fixture.start();
    const finishSecond = await fixture.start();
    await finishFirst();
    expect(fixture.dispatch).not.toHaveBeenCalled();
    await finishSecond();
    expect(fixture.dispatch).toHaveBeenCalledTimes(1);
    await act(async () => fixture.root.unmount());
    fixture.container.remove();
  });

  it('does not dispatch when the panel unmounts during a read', async () => {
    const fixture = await setup();
    const finish = await fixture.start();
    await act(async () => fixture.root.unmount());
    await finish();
    expect(fixture.dispatch).not.toHaveBeenCalled();
    fixture.container.remove();
  });

  it('preserves an unsaved draft created while reading', async () => {
    const fixture = await setup();
    const finish = await fixture.start();
    const textarea = fixture.container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Caption text 1"]',
    )!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, 'Draft text');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await finish();
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(textarea.value).toBe('Draft text');
    expect(fixture.container.querySelector('[role="alert"]')?.textContent).toContain('changed');
    await act(async () => fixture.root.unmount());
    fixture.container.remove();
  });

  it('preserves safe target metadata and leaves other documents untouched', async () => {
    const fixture = await setup();
    const original = fixture.project.captionDocuments['captions-fa']!;
    const other = { ...original, id: 'other-language', language: 'en-US' };
    fixture.setProject({
      ...fixture.project,
      captionDocuments: {
        ...fixture.project.captionDocuments,
        [original.id]: { ...original, direction: 'rtl', styleRef: 'style', animationRef: 'anim' },
        [other.id]: other,
      },
    });
    await fixture.render();
    const finish = await fixture.start();
    const changedOther = { ...other, direction: 'ltr' as const };
    fixture.setProject({
      ...fixture.project,
      captionDocuments: { ...fixture.project.captionDocuments, [other.id]: changedOther },
    });
    await finish();
    const command = fixture.dispatch.mock.calls[0]![0].commands[0];
    expect(command.type).toBe('caption.replaceDocument');
    expect(command.payload.document).toMatchObject({
      direction: 'rtl',
      styleRef: 'style',
      animationRef: 'anim',
    });
    expect(command.payload.document.provenance).toBeUndefined();
    const result = applyCaptionProjectCommand(fixture.project, command);
    expect(result.project.captionDocuments[other.id]).toEqual(changedOther);
    expect(
      applyCaptionProjectCommand(result.project, result.inverse).project.captionDocuments[
        original.id
      ],
    ).toEqual(fixture.project.captionDocuments[original.id]);
    await act(async () => fixture.root.unmount());
    fixture.container.remove();
  });

  it.each([
    [
      'provenance',
      (doc: CaptionDocumentV1) => ({
        ...doc,
        provenance: { providerId: 'p', modelId: 'm', createdAt: 'now' },
      }),
    ],
    [
      'speakers',
      (doc: CaptionDocumentV1) => ({ ...doc, speakers: [{ id: 's', name: 'Speaker' }] }),
    ],
    ['document extension', (doc: CaptionDocumentV1) => ({ ...doc, futureMetadata: { value: 1 } })],
    [
      'word confidence',
      (doc: CaptionDocumentV1) => ({
        ...doc,
        words: { ...doc.words, w1: { ...doc.words.w1!, confidence: 0.8 } },
      }),
    ],
    [
      'word speaker',
      (doc: CaptionDocumentV1) => ({
        ...doc,
        words: { ...doc.words, w1: { ...doc.words.w1!, speakerId: 's' } },
      }),
    ],
    [
      'word extension',
      (doc: CaptionDocumentV1) => ({
        ...doc,
        words: { ...doc.words, w1: { ...doc.words.w1!, futureMetadata: true } },
      }),
    ],
    [
      'segment speaker',
      (doc: CaptionDocumentV1) => ({
        ...doc,
        segments: [{ ...doc.segments[0]!, speakerId: 's' }, ...doc.segments.slice(1)],
      }),
    ],
    [
      'segment extension',
      (doc: CaptionDocumentV1) => ({
        ...doc,
        segments: [{ ...doc.segments[0]!, futureMetadata: true }, ...doc.segments.slice(1)],
      }),
    ],
  ] as const)('refuses replacement with %s and dispatches nothing', async (_label, addMetadata) => {
    const fixture = await setup();
    const original = fixture.project.captionDocuments['captions-fa']!;
    const target = addMetadata(original);
    fixture.setProject({
      ...fixture.project,
      captionDocuments: { ...fixture.project.captionDocuments, [original.id]: target },
    });
    await fixture.render();
    const finish = await fixture.start();
    await finish();
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(fixture.project.captionDocuments[original.id]).toEqual(target);
    expect(fixture.container.querySelector('[role="alert"]')?.textContent).toContain(
      'new empty caption track',
    );
    expect(fixture.input.files?.[0]?.name).toBe('captions.srt');
    await act(async () => fixture.root.unmount());
    fixture.container.remove();
  });
});

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

it('shows an error when ASS cannot safely preserve caption control characters', async () => {
  const original = INITIAL_EDITOR_PROJECT.captionDocuments['captions-fa']!;
  const document = {
    ...original,
    segments: [{ ...original.segments[0]!, textOverride: 'متن {\\i1}' }],
  };
  const project = {
    ...INITIAL_EDITOR_PROJECT,
    captionDocuments: { ...INITIAL_EDITOR_PROJECT.captionDocuments, [document.id]: document },
  };
  const container = window.document.createElement('div');
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <CaptionsPanel
        project={project}
        playheadUs={0}
        onSeek={() => undefined}
        onDispatch={() => undefined}
        onTranscribe={async () => undefined}
        transcriptionError={undefined}
        onProjectChange={() => undefined}
      />,
    ),
  );
  const button = [...container.querySelectorAll('button')].find(
    (item) => item.textContent === 'Export ASS',
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    'cannot safely preserve',
  );
  await act(async () => root.unmount());
});

describe('CaptionsPanel empty state', () => {
  it('creates additional English and Persian tracks without changing existing captions, with one undo each', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const session = new EditorSession(
      memoryStorage(),
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const originalDocuments = structuredClone(session.visualProject.captionDocuments);
    const beforeTimeline = structuredClone(session.timelineProject);
    const beforeVisual = structuredClone(session.visualProject);
    const created: { clipId: string; documentId: string }[] = [];
    const render = () =>
      root.render(
        <CaptionsPanel
          project={session.visualProject}
          playheadUs={0}
          onSeek={() => undefined}
          onDispatch={() => undefined}
          onTranscribe={async () => undefined}
          transcriptionError={undefined}
          onProjectChange={() => undefined}
          onCreateCaptionTrack={(language) => {
            const insertion = buildCaptionLayerInsertion({
              timeline: session.timelineProject,
              project: session.visualProject,
              token: createCaptionLayerToken(),
              language,
            });
            session.dispatchCompound(insertion.label, {
              timeline: insertion.timeline,
              document: insertion.project,
            });
            created.push(insertion);
            render();
          }}
        />,
      );
    await act(async () => render());
    const select = container.querySelector<HTMLSelectElement>(
      '[aria-label="New caption track language"]',
    )!;
    const add = () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Add caption track"]')!.click();
    await act(async () => add());
    const englishTimeline = structuredClone(session.timelineProject);
    const englishVisual = structuredClone(session.visualProject);
    expect(englishVisual.captionDocuments[created[0]!.documentId]).toMatchObject({
      language: 'en-US',
      direction: 'ltr',
      words: {},
      segments: [],
      speakers: [],
    });
    await act(async () => {
      select.value = 'fa-IR';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => add());
    expect(session.visualProject.captionDocuments[created[1]!.documentId]).toMatchObject({
      language: 'fa-IR',
      direction: 'rtl',
      words: {},
      segments: [],
      speakers: [],
    });
    for (const [id, doc] of Object.entries(originalDocuments))
      expect(session.visualProject.captionDocuments[id]).toEqual(doc);
    expect(created[0]!.documentId).not.toBe(created[1]!.documentId);
    expect(created[0]!.clipId).not.toBe(created[1]!.clipId);
    for (const { clipId, documentId } of created) {
      expect(session.visualProject.compositions.root!.tracks).toContainEqual(
        expect.objectContaining({
          kind: 'caption',
          clips: [expect.objectContaining({ id: clipId, captionDocumentId: documentId })],
        }),
      );
      expect(session.timelineProject.compositions.root!.tracks).toContainEqual(
        expect.objectContaining({
          clips: [expect.objectContaining({ id: clipId })],
        }),
      );
    }
    session.undo();
    expect(session.timelineProject).toEqual(englishTimeline);
    expect(session.visualProject).toEqual(englishVisual);
    session.undo();
    expect(session.timelineProject).toEqual(beforeTimeline);
    expect(session.visualProject).toEqual(beforeVisual);
    await act(async () => root.unmount());
    container.remove();
  });
  it('offers an accessible caption-track action when no slot exists', () => {
    const root = INITIAL_EDITOR_PROJECT.compositions.root!;
    const project = {
      ...INITIAL_EDITOR_PROJECT,
      captionDocuments: {},
      compositions: {
        ...INITIAL_EDITOR_PROJECT.compositions,
        root: { ...root, tracks: root.tracks.filter((track) => track.kind !== 'caption') },
      },
    };
    const markup = renderToStaticMarkup(
      <CaptionsPanel
        project={project}
        playheadUs={0}
        onSeek={() => undefined}
        onDispatch={() => undefined}
        onTranscribe={async () => undefined}
        transcriptionError={undefined}
        onProjectChange={() => undefined}
      />,
    );

    expect(markup).toContain('Add caption track');
    expect(markup).toContain('aria-label="Add caption track"');
  });

  it('shows the Generate voice panel without a caption track and offers no Add captions there', async () => {
    const rootComposition = INITIAL_EDITOR_PROJECT.compositions.root!;
    const project = {
      ...INITIAL_EDITOR_PROJECT,
      captionDocuments: {},
      compositions: {
        ...INITIAL_EDITOR_PROJECT.compositions,
        root: {
          ...rootComposition,
          tracks: rootComposition.tracks.filter((track) => track.kind !== 'caption'),
        },
      },
    };
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <CaptionsPanel
          project={project}
          playheadUs={0}
          onSeek={() => undefined}
          onDispatch={() => undefined}
          onTranscribe={async () => undefined}
          transcriptionError={undefined}
          onProjectChange={() => undefined}
          speechModelStatus={[{ modelId: 'kokoro-82m', state: 'preflight-ready' }]}
          onGenerateSpeech={async () => ({ availability: 'setup-required', insertionStartUs: 0 })}
          onAddSpeechCaptions={() => undefined}
        />,
      ),
    );
    // The caption tabs still explain that they need a caption track.
    expect(container.textContent).toContain('Add caption track');
    expect(container.querySelector('.speech-generation-panel')).toBeNull();

    const generateTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (button) => button.textContent === 'Generate',
    )!;
    await act(async () => generateTab.click());
    await waitForSpeechPanel(container);

    // A voice does not need captions: the panel is there, and the caption-track prompt is not.
    expect(container.querySelector('.speech-generation-panel')).not.toBeNull();
    expect(container.textContent).not.toContain('Add a caption track to start transcription');
    expect(container.querySelector('[aria-label="Add caption track"]')).toBeNull();
    await act(async () => root.unmount());
    container.remove();
  });

  it('renders the editable display override with accessible edit and revert controls', () => {
    const document = INITIAL_EDITOR_PROJECT.captionDocuments['captions-fa']!;
    const first = document.segments[0]!;
    const project = {
      ...INITIAL_EDITOR_PROJECT,
      captionDocuments: {
        ...INITIAL_EDITOR_PROJECT.captionDocuments,
        'captions-fa': {
          ...document,
          segments: [{ ...first, textOverride: 'Edited caption' }, ...document.segments.slice(1)],
        },
      },
    };
    const markup = renderToStaticMarkup(
      <CaptionsPanel
        project={project}
        playheadUs={0}
        onSeek={() => undefined}
        onDispatch={() => undefined}
        onTranscribe={async () => undefined}
        transcriptionError={undefined}
        onProjectChange={() => undefined}
      />,
    );

    // Cues are named by order (1, 2, …); the segment id never reaches the DOM.
    expect(markup).toContain('aria-label="Caption text 1"');
    expect(markup).not.toContain('seg-1');
    expect(markup).toContain('>Edited caption</textarea>');
    expect(markup).toContain('title="Source: Welcome to JOY"');
    expect(markup).toContain('aria-label="Revert caption 1 to source text"');
    expect(markup).toContain('aria-label="Delete caption 1"');
    expect(markup).toContain('Caption track 1');
  });

  it('exposes transcription failures beside the actions that are affected', () => {
    const markup = renderToStaticMarkup(
      <CaptionsPanel
        project={INITIAL_EDITOR_PROJECT}
        playheadUs={0}
        onSeek={() => undefined}
        onDispatch={() => undefined}
        onTranscribe={async () => undefined}
        transcriptionError="Select an audio or video clip to transcribe."
        onProjectChange={() => undefined}
      />,
    );

    expect(markup).toContain(
      'Transcription unavailable: Select an audio or video clip to transcribe.',
    );
    expect(markup).toContain('class="caption-transcription-status" role="status"');
  });

  it('describes the unavailable status from both generate actions', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <CaptionsPanel
          project={INITIAL_EDITOR_PROJECT}
          playheadUs={0}
          onSeek={() => undefined}
          onDispatch={() => undefined}
          onTranscribe={async () => undefined}
          transcriptionError="Select an audio or video clip to transcribe."
          onProjectChange={() => undefined}
        />,
      );
    });

    const generateTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (button) => button.textContent === 'Generate',
    );
    await act(async () => {
      generateTab?.click();
    });
    const actions = [
      ...container.querySelectorAll<HTMLButtonElement>('.caption-generate-actions button'),
    ];
    expect(actions).toHaveLength(2);
    const describedByIds = actions.map((button) => button.getAttribute('aria-describedby'));
    expect(describedByIds.every((id) => id !== null)).toBe(true);
    expect(new Set(describedByIds).size).toBe(1);
    const description = [...container.querySelectorAll<HTMLElement>('[id]')].find(
      (element) => element.id === describedByIds[0],
    );
    expect(description?.textContent).toContain('Transcription unavailable:');

    await act(async () => root.unmount());
    container.remove();
  });
});

describe('CaptionsPanel cue keyboard editing', () => {
  function renderPanel(
    container: HTMLElement,
    onDispatch: (transaction: VisualObjectTransaction) => void,
    project = INITIAL_EDITOR_PROJECT,
  ) {
    const root = createRoot(container);
    const render = (nextProject = project) =>
      root.render(
        <CaptionsPanel
          project={nextProject}
          playheadUs={0}
          onSeek={() => undefined}
          onDispatch={onDispatch}
          onTranscribe={async () => undefined}
          transcriptionError={undefined}
          onProjectChange={() => undefined}
        />,
      );
    act(() => render());
    return { root, render };
  }

  function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      textarea,
      value,
    );
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function key(textarea: HTMLTextAreaElement, init: KeyboardEventInit) {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    textarea.dispatchEvent(event);
    return event;
  }

  it('renders an accessible multiline editor and splits at the logical selection start once', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const transactions: VisualObjectTransaction[] = [];
    const { root } = renderPanel(container, (transaction) => transactions.push(transaction));
    const editor = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Caption text 1"]',
    );

    expect(editor).not.toBeNull();
    expect(editor?.getAttribute('dir')).toBe('ltr');
    expect(editor?.tagName).toBe('TEXTAREA');
    await act(async () => {
      editor!.focus();
      editor!.setSelectionRange(8, 10);
      key(editor!, { key: 'Enter' });
    });

    expect(transactions).toHaveLength(1);
    expect(transactions[0]!.commands).toHaveLength(1);
    const command = transactions[0]!.commands[0]!;
    expect(command.type).toBe('caption.replaceDocument');
    if (command.type !== 'caption.replaceDocument') {
      throw new Error('Expected caption replacement');
    }
    const replacement = command.payload.document;
    expect(
      replacement.segments.map((segment: { textOverride?: string }) => segment.textOverride),
    ).toEqual(['Welcome ', 'to JOY', undefined]);
    await act(async () => root.unmount());
    container.remove();
  });

  it('keeps native multiline editing for modified, composing, and ranged Backspace keys', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const transactions: VisualObjectTransaction[] = [];
    const { root } = renderPanel(container, (transaction) => transactions.push(transaction));
    const editor = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Caption text 1"]',
    )!;
    await act(async () => {
      editor.focus();
      expect(key(editor, { key: 'Enter', shiftKey: true }).defaultPrevented).toBe(false);
      expect(key(editor, { key: 'Enter', isComposing: true }).defaultPrevented).toBe(false);
      editor.setSelectionRange(1, 4);
      expect(key(editor, { key: 'Backspace' }).defaultPrevented).toBe(false);
    });
    expect(transactions).toHaveLength(0);
    await act(async () => root.unmount());
    container.remove();
  });

  it('merges into the true previous cue and clears a filter that hid it', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    let project = INITIAL_EDITOR_PROJECT;
    const transactions: VisualObjectTransaction[] = [];
    const { root, render } = renderPanel(container, (transaction) => {
      transactions.push(transaction);
      const command = transaction.commands[0];
      if (command?.type === 'caption.replaceDocument') {
        project = {
          ...project,
          captionDocuments: {
            ...project.captionDocuments,
            [command.payload.documentId]: applyCaptionProjectCommand(project, command).project
              .captionDocuments[command.payload.documentId]!,
          },
        };
        render(project);
      }
    });
    const searchToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search Captions"]',
    )!;
    await act(async () => searchToggle.click());
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    const second = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Caption text 2"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        search,
        'Studio',
      );
      search.dispatchEvent(new Event('input', { bubbles: true }));
      second.focus();
      second.setSelectionRange(0, 0);
      key(second, { key: 'Backspace' });
    });

    const editor = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Caption text 1"]',
    );
    expect(editor).not.toBeNull();
    expect(document.activeElement).toBe(editor);
    expect(editor?.value).toBe('Welcome to JOY Media Studio');
    expect(editor?.selectionStart).toBe('Welcome to JOY '.length);
    await act(async () => {
      setTextareaValue(editor!, 'Merged cue edited');
      editor!.blur();
      editor!.dispatchEvent(new FocusEvent('blur', { bubbles: false }));
    });
    expect(transactions).toHaveLength(2);
    expect(transactions[1]?.commands[0]?.type).toBe('caption.setSegmentText');
    expect(transactions[1]?.commands[0]).toMatchObject({
      payload: { textOverride: 'Merged cue edited' },
    });
    await act(async () => root.unmount());
    container.remove();
  });

  it('repositions generated captions before the first clip and one undo restores both changes', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const project = INITIAL_EDITOR_PROJECT;
    const capturedStartUs = 0;
    const timelineProject = buildReferenceSpikeProject();
    const session = new EditorSession(memoryStorage(), timelineProject, project);
    const render = (playheadUs: number) =>
      root.render(
        <CaptionsPanel
          project={project}
          playheadUs={playheadUs}
          onSeek={() => undefined}
          onDispatch={() => undefined}
          onTranscribe={async () => undefined}
          transcriptionError={undefined}
          onProjectChange={() => undefined}
          speechModelStatus={[
            { modelId: 'kokoro-82m', state: 'preflight-ready' },
            { modelId: 'faster-whisper-large-v3-turbo', state: 'preflight-ready' },
          ]}
          onGenerateSpeech={async () => ({
            availability: 'ready',
            insertionStartUs: capturedStartUs,
            timing: {
              durationUs: 2_000_000,
              timingSource: 'native',
              words: [
                { text: 'Generated', startUs: 100_000, endUs: 500_000 },
                { text: 'words', startUs: 600_000, endUs: 900_000 },
              ],
            },
          })}
          onAddSpeechCaptions={(documentId, document, clipId, clipStartUs, clipEndUs) => {
            const placedProject = withSpeechCaptionClipPlacement(
              project,
              clipId,
              clipStartUs,
              clipEndUs,
              documentId,
            );
            session.dispatchCompound('Add speech captions', {
              document: {
                ...placedProject,
                captionDocuments: { ...placedProject.captionDocuments, [documentId]: document },
              },
            });
          }}
        />,
      );
    await act(async () => render(0));

    const generateTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (button) => button.textContent === 'Generate',
    )!;
    await act(async () => generateTab.click());
    await waitForSpeechPanel(container);
    const text = container.querySelector<HTMLTextAreaElement>('.speech-generation-panel textarea')!;
    // Built-in speech needs no reference rights; tick whichever consent boxes the panel currently shows.
    const checkboxes = [
      ...container.querySelectorAll<HTMLInputElement>(
        '.speech-consent-group input[type="checkbox"]',
      ),
    ];
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        text,
        'Generated words',
      );
      text.dispatchEvent(new Event('input', { bubbles: true }));
      for (const checkbox of checkboxes) if (!checkbox.checked) checkbox.click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('.speech-action-row button[type="submit"]')!
        .click();
    });
    expect(container.textContent).toContain('Speech generation complete.');

    // Move the playhead after Generate completed; captions must keep the captured start.
    await act(async () => render(8_000_000));
    await act(async () => {
      [...container.querySelectorAll<HTMLButtonElement>('.speech-action-row button')]
        .find((button) => button.textContent === 'Add captions')!
        .click();
    });

    expect(session.canUndo).toBe(true);
    const updatedDocument = session.visualProject.captionDocuments['captions-fa']!;
    const generatedWords = Object.values(updatedDocument.words).filter(
      (word) => word.text.startsWith('Generated') || word.text === 'words',
    );
    expect(generatedWords.map(({ startUs, endUs }) => [startUs, endUs])).toEqual([
      [100_000, 500_000],
      [600_000, 900_000],
    ]);
    const originalDocument = project.captionDocuments['captions-fa']!;
    expect(
      updatedDocument.segments.filter((segment) =>
        originalDocument.segments.some((original) => original.id === segment.id),
      ),
    ).toEqual(
      originalDocument.segments.map((segment) => ({
        ...segment,
        startUs: segment.startUs + 1_000_000,
        endUs: segment.endUs + 1_000_000,
      })),
    );
    expect(
      Object.fromEntries(
        Object.entries(originalDocument.words).map(([id, word]) => [
          id,
          {
            ...word,
            startUs: word.startUs + 1_000_000,
            endUs: word.endUs + 1_000_000,
          },
        ]),
      ),
    ).toEqual(
      Object.fromEntries(
        Object.keys(originalDocument.words).map((id) => [id, updatedDocument.words[id]]),
      ),
    );
    expect(Object.keys(updatedDocument.words)).toEqual(
      expect.arrayContaining(Object.keys(project.captionDocuments['captions-fa']!.words)),
    );
    const updatedClip = Object.values(session.visualProject.compositions)
      .flatMap((composition) => composition.tracks.flatMap((track) => track.clips))
      .find((clip) => clip.id === 'caption-clip-1');
    expect(updatedClip).toMatchObject({ startUs: 0, durationUs: 5_000_000 });
    session.undo();
    expect(session.visualProject).toEqual(project);
    expect(session.timelineProject).toEqual(timelineProject);
    await act(async () => root.unmount());
    container.remove();
  });

  it('copies a shared caption document when extending one clip earlier and undoes atomically', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = INITIAL_EDITOR_PROJECT.compositions.root!;
    const originalTrack = root.tracks[0]!;
    const project = {
      ...INITIAL_EDITOR_PROJECT,
      compositions: {
        ...INITIAL_EDITOR_PROJECT.compositions,
        root: {
          ...root,
          tracks: root.tracks.map((track) =>
            track.id === originalTrack.id
              ? {
                  ...track,
                  clips: [
                    ...track.clips,
                    {
                      id: 'caption-clip-2',
                      kind: 'caption' as const,
                      startUs: 10_000_000,
                      durationUs: 4_000_000,
                      captionDocumentId: 'captions-fa',
                    },
                  ],
                }
              : track,
          ),
        },
      },
    };
    const timelineProject = buildReferenceSpikeProject();
    const session = new EditorSession(memoryStorage(), timelineProject, project);
    let addedDocumentId = '';
    const reactRoot = createRoot(container);
    const render = () =>
      reactRoot.render(
        <CaptionsPanel
          project={project}
          playheadUs={0}
          onSeek={() => undefined}
          onDispatch={() => undefined}
          onTranscribe={async () => undefined}
          transcriptionError={undefined}
          onProjectChange={() => undefined}
          speechModelStatus={[
            { modelId: 'kokoro-82m', state: 'preflight-ready' },
            { modelId: 'faster-whisper-large-v3-turbo', state: 'preflight-ready' },
          ]}
          onGenerateSpeech={async () => ({
            availability: 'ready',
            insertionStartUs: 0,
            timing: {
              durationUs: 2_000_000,
              timingSource: 'native',
              words: [{ text: 'Generated', startUs: 100_000, endUs: 500_000 }],
            },
          })}
          onAddSpeechCaptions={(documentId, document, clipId, clipStartUs, clipEndUs) => {
            addedDocumentId = documentId;
            const placedProject = withSpeechCaptionClipPlacement(
              project,
              clipId,
              clipStartUs,
              clipEndUs,
              documentId,
            );
            session.dispatchCompound('Add speech captions', {
              document: {
                ...placedProject,
                captionDocuments: { ...placedProject.captionDocuments, [documentId]: document },
              },
            });
          }}
        />,
      );
    const documentBefore = project.captionDocuments['captions-fa']!;
    const secondClipCuePositionsBefore = documentBefore.segments.map((segment) => [
      10_000_000 + segment.startUs,
      10_000_000 + segment.endUs,
    ]);
    await act(async () => render());

    const generateTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (button) => button.textContent === 'Generate',
    )!;
    await act(async () => generateTab.click());
    await waitForSpeechPanel(container);
    const text = container.querySelector<HTMLTextAreaElement>('.speech-generation-panel textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        text,
        'Generated',
      );
      text.dispatchEvent(new Event('input', { bubbles: true }));
      for (const checkbox of container.querySelectorAll<HTMLInputElement>(
        '.speech-consent-group input[type="checkbox"]',
      )) {
        if (!checkbox.checked) checkbox.click();
      }
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('.speech-action-row button[type="submit"]')!
        .click();
    });
    vi.stubGlobal('crypto', { ...globalThis.crypto, randomUUID: undefined });
    try {
      expect(globalThis.crypto.randomUUID).toBeUndefined();
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>('.speech-action-row button')]
          .find((button) => button.textContent === 'Add captions')!
          .click();
      });
    } finally {
      vi.unstubAllGlobals();
    }

    const updatedComposition = session.visualProject.compositions.root!;
    const firstClip = updatedComposition.tracks[0]!.clips.find(
      (clip) => clip.id === 'caption-clip-1',
    )!;
    const secondClip = updatedComposition.tracks[0]!.clips.find(
      (clip) => clip.id === 'caption-clip-2',
    )!;
    if (firstClip.kind !== 'caption') throw new Error('Expected a caption clip');
    if (secondClip.kind !== 'caption') throw new Error('Expected a caption clip');
    expect(addedDocumentId).not.toBe('captions-fa');
    expect(addedDocumentId).toMatch(/^captions-/);
    expect(firstClip).toMatchObject({
      startUs: 0,
      captionDocumentId: expect.not.stringMatching(/^captions-fa$/),
    });
    expect(secondClip).toMatchObject({ startUs: 10_000_000, captionDocumentId: 'captions-fa' });
    const firstClipDocument = session.visualProject.captionDocuments[firstClip.captionDocumentId]!;
    expect(firstClipDocument.segments).toEqual(
      expect.arrayContaining(
        documentBefore.segments.map((segment) => ({
          ...segment,
          startUs: segment.startUs + 1_000_000,
          endUs: segment.endUs + 1_000_000,
        })),
      ),
    );
    expect(Object.values(firstClipDocument.words).some((word) => word.text === 'Generated')).toBe(
      true,
    );
    expect(session.visualProject.captionDocuments['captions-fa']).toEqual(documentBefore);
    const secondClipDocument =
      session.visualProject.captionDocuments[secondClip.captionDocumentId]!;
    expect(
      secondClipDocument.segments.map((segment) => [
        secondClip.startUs + segment.startUs,
        secondClip.startUs + segment.endUs,
      ]),
    ).toEqual(secondClipCuePositionsBefore);

    expect(session.canUndo).toBe(true);
    session.undo();
    expect(session.visualProject).toEqual(project);
    expect(session.timelineProject).toEqual(timelineProject);
    await act(async () => reactRoot.unmount());
    container.remove();
  });

  it('splits RTL code points at the logical caret, focuses the new cue, and preserves undo', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const source = '\u200fسلام‌۱۲۳';
    const original = INITIAL_EDITOR_PROJECT;
    const captionDocument = original.captionDocuments['captions-fa']!;
    const first = captionDocument.segments[0]!;
    let project: typeof INITIAL_EDITOR_PROJECT = {
      ...original,
      captionDocuments: {
        ...original.captionDocuments,
        'captions-fa': {
          ...captionDocument,
          direction: 'rtl' as const,
          segments: [{ ...first, textOverride: source }, ...captionDocument.segments.slice(1)],
        },
      },
    };
    const expectedBefore = project.captionDocuments['captions-fa']!.segments;
    let renderProject: (next: typeof project) => void = () => undefined;
    const { root, render } = renderPanel(
      container,
      (transaction) => {
        const command = transaction.commands[0];
        if (command?.type !== 'caption.replaceDocument') return;
        const applied = applyCaptionProjectCommand(project, command);
        project = applied.project;
        renderProject(project);
        const undone = applyCaptionProjectCommand(project, applied.inverse).project;
        expect(undone.captionDocuments['captions-fa']?.segments).toEqual(expectedBefore);
      },
      project,
    );
    renderProject = render;
    const editor = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Caption text 1"]',
    )!;
    const logicalCut = '\u200fسلام‌'.length;
    await act(async () => {
      editor.focus();
      editor.setSelectionRange(logicalCut, logicalCut);
      key(editor, { key: 'Enter' });
    });

    const nextEditor = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Caption text 2"]',
    );
    expect(editor.dir).toBe('rtl');
    expect(nextEditor?.value).toBe('۱۲۳');
    expect(document.activeElement).toBe(nextEditor);
    expect(nextEditor?.selectionStart).toBe(0);
    await act(async () => root.unmount());
    container.remove();
  });

  it('keeps newlines and aligns a multiline word boundary to source timing', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const base = INITIAL_EDITOR_PROJECT;
    const captionDocument = base.captionDocuments['captions-fa']!;
    const cue = captionDocument.segments[0]!;
    const project = {
      ...base,
      captionDocuments: {
        ...base.captionDocuments,
        'captions-fa': {
          ...captionDocument,
          words: {
            first: { id: 'first', text: 'hello', startUs: 0, endUs: 400_000 },
            second: { id: 'second', text: 'world', startUs: 600_000, endUs: 1_000_000 },
          },
          segments: [{ ...cue, startUs: 0, endUs: 1_000_000, wordIds: ['first', 'second'] }],
        },
      },
    };
    const transactions: VisualObjectTransaction[] = [];
    const { root } = renderPanel(
      container,
      (transaction) => transactions.push(transaction),
      project,
    );
    const editor = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Caption text 1"]',
    )!;
    await act(async () => {
      setTextareaValue(editor, 'hello\nworld');
      editor.setSelectionRange(6, 6);
      key(editor, { key: 'Enter' });
    });
    const command = transactions[0]!.commands[0];
    expect(command?.type).toBe('caption.replaceDocument');
    if (command?.type === 'caption.replaceDocument') {
      expect(
        command.payload.document.segments.map(({ startUs, endUs, textOverride }) => ({
          startUs,
          endUs,
          textOverride,
        })),
      ).toEqual([
        { startUs: 0, endUs: 500_000, textOverride: 'hello\n' },
        { startUs: 500_000, endUs: 1_000_000, textOverride: 'world' },
      ]);
    }
    await act(async () => root.unmount());
    container.remove();
  });

  it('makes edge splits and a first-cue Backspace no-ops without inserting a newline', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const transactions: VisualObjectTransaction[] = [];
    const { root } = renderPanel(container, (transaction) => transactions.push(transaction));
    const editor = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Caption text 1"]',
    )!;
    await act(async () => {
      editor.setSelectionRange(0, 0);
      expect(key(editor, { key: 'Enter' }).defaultPrevented).toBe(true);
      editor.setSelectionRange(editor.value.length, editor.value.length);
      expect(key(editor, { key: 'Enter' }).defaultPrevented).toBe(true);
      editor.setSelectionRange(0, 0);
      expect(key(editor, { key: 'Backspace' }).defaultPrevented).toBe(false);
    });
    expect(editor.value).toBe('Welcome to JOY');
    expect(transactions).toHaveLength(0);
    await act(async () => root.unmount());
    container.remove();
  });

  it('cancels drafts on Escape and keeps Ctrl+Enter as an ordinary edit commit', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const transactions: VisualObjectTransaction[] = [];
    const { root } = renderPanel(container, (transaction) => transactions.push(transaction));
    const editor = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Caption text 1"]',
    )!;
    await act(async () => {
      editor.focus();
      setTextareaValue(editor, 'Discard this edit');
      key(editor, { key: 'Escape' });
    });
    expect(transactions).toHaveLength(0);
    expect(editor.value).toBe('Welcome to JOY');

    await act(async () => {
      editor.focus();
      setTextareaValue(editor, 'Committed edit');
      key(editor, { key: 'Enter', ctrlKey: true });
    });
    expect(transactions).toHaveLength(1);
    expect(transactions[0]!.commands[0]!.type).toBe('caption.setSegmentText');
    await act(async () => root.unmount());
    container.remove();
  });
});

it('shows the active Joy Code caption preset and switches the same clip from the style tab', async () => {
  const styled = compileJoyCodeCaptionOperation({
    project: INITIAL_EDITOR_PROJECT,
    operation: {
      id: 'set-rtl-preset',
      dependsOn: [],
      kind: 'caption.setTemplate',
      captionClipId: 'caption-clip-1',
      templateId: 'joy-rtl-classic',
    },
  });
  if (!styled.ok) throw new Error(styled.error.message);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const onDispatch = vi.fn();
  try {
    await act(async () =>
      root.render(
        <CaptionsPanel
          project={styled.project}
          playheadUs={1_500_000}
          onSeek={() => undefined}
          onDispatch={onDispatch}
          onTranscribe={async () => undefined}
          transcriptionError={undefined}
          onProjectChange={() => undefined}
        />,
      ),
    );
    const styleTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (button) => button.textContent?.trim() === 'Style',
    );
    expect(styleTab).toBeDefined();
    await act(async () => styleTab!.click());
    const card = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('.caption-template-card')].find(
        (button) => button.textContent?.trim() === label,
      )!;
    expect(card('JOY RTL Classic').getAttribute('aria-pressed')).toBe('true');
    expect(card('JOY Clean').getAttribute('aria-pressed')).toBe('false');
    await act(async () => card('JOY Clean').click());
    expect(onDispatch).toHaveBeenCalledWith({
      label: 'Apply caption template',
      commands: [
        {
          type: 'caption.setClipStyle',
          payload: {
            clipId: 'caption-clip-1',
            style: expect.objectContaining({
              templateId: 'joy-clean',
              align: 'center',
              textColor: '#ffffff',
            }),
          },
        },
      ],
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
