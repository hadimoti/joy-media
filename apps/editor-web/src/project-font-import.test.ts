import { expect, it, vi } from 'vitest';
import { createEmptyEditorProject, DEFAULT_TEXT_STYLE_V1 } from '@joy-media/project-schema';
import { importProjectFont, importProjectFontForTextEditor } from './project-font-import.js';

const digest = 'a'.repeat(64);
function fixture() {
  const base = createEmptyEditorProject({
    projectId: 'synthetic',
    title: 'Synthetic',
    now: '2026-12-02T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
  }).visual;
  const transform = {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
  };
  const project = {
    ...base,
    visualObjects: {
      title: {
        id: 'title',
        kind: 'text' as const,
        text: 'Synthetic',
        transform,
        textStyle: DEFAULT_TEXT_STYLE_V1,
      },
    },
  };
  const file = new File([new Uint8Array([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])], 'Synthetic.ttf', {
    type: 'font/ttf',
  });
  return {
    project,
    file,
    stage: vi.fn(async () => 'restored' as const),
    commit: vi.fn(),
    current: vi.fn(() => true),
    matchesSaved: vi.fn(async () => true),
    hash: vi.fn(async () => digest),
    validate: vi.fn(async () => undefined),
    newId: () => `folder-import-${'1'.repeat(32)}`,
  };
}

it('stages verified font bytes and attaches that exact digest to the selected text project', async () => {
  const value = fixture();
  const result = await importProjectFont({
    ...value,
    projectId: 'synthetic',
    revision: 'saved-1',
    objectId: 'title',
  });
  expect(result.kind).toBe('drafted');
  expect(value.stage).toHaveBeenCalledOnce();
  const written = value.commit.mock.calls[0]![0];
  expect(written.projectFonts[`font-${digest}`]).toEqual({
    assetId: `folder-import-${'1'.repeat(32)}`,
    sha256: digest,
  });
  expect(written.visualObjects.title.textStyle.fontFamily).toBe(`joy-project-${digest}`);
});

it('does not attach a font if the project changes during staging', async () => {
  const value = fixture();
  value.stage.mockImplementation(async () => {
    value.current.mockReturnValue(false);
    return 'restored';
  });
  expect(
    await importProjectFont({
      ...value,
      projectId: 'synthetic',
      revision: 'saved-1',
      objectId: 'title',
    }),
  ).toMatchObject({ kind: 'stale' });
  expect(value.commit).not.toHaveBeenCalled();
});

it('requires a live saved-project authority before starting editor import', async () => {
  const value = fixture();
  const session = { visualProject: value.project, projectRevisionId: 'draft-1' };
  const showToast = vi.fn();
  const activeRef = { current: false };
  await importProjectFontForTextEditor({
    file: value.file,
    objectId: 'title',
    stillSelected: () => true,
    projectId: 'synthetic',
    session,
    sessionRef: { current: session },
    saveAuthorityRef: { current: undefined },
    readDraft: () => undefined,
    mountedRef: { current: true },
    activeRef,
    replaceVisualProject: vi.fn(),
    showToast,
  });
  expect(showToast).toHaveBeenCalledWith(
    'Save and open this project in Desktop before importing a project font.',
    'error',
  );
  expect(activeRef.current).toBe(false);
  expect(value.stage).not.toHaveBeenCalled();
});

it('silently abandons a project-font import after the active text selection changes', async () => {
  const value = fixture();
  const session = { visualProject: value.project, projectRevisionId: 'draft-1' };
  const showToast = vi.fn();
  const activeRef = { current: false };
  const replaceVisualProject = vi.fn();
  await importProjectFontForTextEditor({
    file: value.file,
    objectId: 'title',
    stillSelected: () => false,
    projectId: 'synthetic',
    session,
    sessionRef: { current: session },
    saveAuthorityRef: {
      current: {
        confirmedRevision: 'saved-1',
        matchesSavedDraft: async () => true,
        requestSave: vi.fn(),
      },
    },
    readDraft: () => undefined,
    mountedRef: { current: true },
    activeRef,
    replaceVisualProject,
    showToast,
  });
  expect(showToast).not.toHaveBeenCalled();
  expect(activeRef.current).toBe(false);
  expect(value.stage).not.toHaveBeenCalled();
  expect(replaceVisualProject).not.toHaveBeenCalled();
});
