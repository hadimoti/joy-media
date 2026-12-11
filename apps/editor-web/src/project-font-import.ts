import { DEFAULT_TEXT_STYLE_V1, type JoyProjectV1 } from '@joy-media/project-schema';
import { importFolderFont } from './folder-media-preview.js';

type FontAsset = {
  id: string;
  displayName: string;
  sha256: string;
  bytes: number;
  mimeType: string;
};
type Stage = (
  projectId: string,
  revision: string,
  asset: FontAsset,
  file: Blob,
  current: () => boolean,
) => Promise<string>;
export interface ProjectFontImportOptions {
  projectId: string;
  revision: string;
  objectId: string;
  project: JoyProjectV1;
  file: File;
  current: () => boolean;
  matchesSaved: () => Promise<boolean>;
  commit: (project: JoyProjectV1) => void;
  stage?: Stage;
  hash?: (bytes: Uint8Array) => Promise<string>;
  validate?: (bytes: Uint8Array) => Promise<void>;
  newId?: () => string;
}

export async function importProjectFont(
  options: ProjectFontImportOptions,
): Promise<{ kind: 'drafted' | 'stale' | 'unavailable' | 'unconfirmed' }> {
  const { file, project, current } = options;
  if (!current()) return { kind: 'stale' };
  const text = project.visualObjects[options.objectId];
  const extension = file.name.toLowerCase().split('.').pop();
  const mimeType = (
    {
      ttf: 'font/ttf',
      otf: 'font/otf',
      woff: 'font/woff',
      woff2: 'font/woff2',
    } as Record<string, string>
  )[extension ?? ''];
  if (
    !mimeType ||
    file.size < 12 ||
    file.size > 20 * 1024 * 1024 ||
    text?.kind !== 'text' ||
    project.id !== options.projectId ||
    !current()
  )
    return { kind: 'unavailable' };
  let staged = false;
  try {
    if (!(await options.matchesSaved()) || !current()) return { kind: 'stale' };
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!current()) return { kind: 'stale' };
    const signature = Array.from(bytes.subarray(0, 4)).join(',');
    const signatures: Record<string, string> = {
      'font/ttf': '0,1,0,0',
      'font/otf': '79,84,84,79',
      'font/woff': '119,79,70,70',
      'font/woff2': '119,79,70,50',
    };
    if (signature !== signatures[mimeType]) return { kind: 'unavailable' };
    const hash =
      options.hash ??
      (async (input: Uint8Array) =>
        Array.from(
          new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(input).buffer)),
          (byte) => byte.toString(16).padStart(2, '0'),
        ).join(''));
    const validate =
      options.validate ??
      (async (input: Uint8Array) => {
        await new FontFace('joy-font-validation', new Uint8Array(input).buffer).load();
      });
    const sha256 = await hash(bytes);
    if (!/^[a-f0-9]{64}$/u.test(sha256)) return { kind: 'unavailable' };
    await validate(bytes);
    if (!current() || !(await options.matchesSaved()) || !current()) return { kind: 'stale' };
    const id = options.newId?.() ?? `folder-import-${crypto.randomUUID().replaceAll('-', '')}`;
    if (!/^folder-import-[a-f0-9]{32}$/u.test(id)) return { kind: 'unavailable' };
    const asset = {
      id,
      displayName: file.name.slice(0, 255),
      sha256,
      bytes: bytes.length,
      mimeType,
    };
    const result = await (options.stage ?? importFolderFont)(
      options.projectId,
      options.revision,
      asset,
      file,
      current,
    );
    staged = result === 'restored';
    if (result !== 'restored')
      return { kind: result === 'stale' || result === 'cancelled' ? 'stale' : 'unconfirmed' };
    if (!current() || !(await options.matchesSaved()) || !current()) return { kind: 'stale' };
    const family = `joy-project-${sha256}`;
    options.commit({
      ...project,
      assets: {
        ...project.assets,
        [id]: {
          id,
          kind: 'other',
          displayName: asset.displayName,
          sha256,
          bytes: bytes.length,
          descriptor: { mimeType },
        },
      },
      projectFonts: {
        ...project.projectFonts,
        [`font-${sha256}`]: { assetId: id, sha256 },
      },
      visualObjects: {
        ...project.visualObjects,
        [text.id]: {
          ...text,
          textStyle: { ...(text.textStyle ?? DEFAULT_TEXT_STYLE_V1), fontFamily: family },
        },
      },
    });
    return { kind: 'drafted' };
  } catch {
    return { kind: staged ? 'unconfirmed' : 'unavailable' };
  }
}

export interface ProjectFontEditorSession {
  readonly visualProject: JoyProjectV1;
  readonly projectRevisionId: string;
}

export interface ProjectFontEditorAuthority<TBundle> {
  readonly confirmedRevision: string;
  readonly matchesSavedDraft?: (
    revision: string,
    readDraft: () => TBundle | undefined,
  ) => Promise<boolean>;
  readonly requestSave: () => void;
}

export async function importProjectFontForTextEditor<
  TBundle,
  TSession extends ProjectFontEditorSession,
>(options: {
  readonly file: File;
  readonly objectId: string;
  readonly stillSelected: () => boolean;
  readonly projectId: string;
  readonly session: TSession;
  readonly sessionRef: { readonly current: TSession | null };
  readonly saveAuthorityRef: {
    readonly current: ProjectFontEditorAuthority<TBundle> | null | undefined;
  };
  readonly readDraft: () => TBundle | undefined;
  readonly mountedRef: { readonly current: boolean };
  readonly activeRef: { current: boolean };
  readonly replaceVisualProject: (project: JoyProjectV1) => void;
  readonly showToast: (message: string, tone: 'error' | 'info') => void;
}): Promise<void> {
  const authority = options.saveAuthorityRef.current;
  if (options.activeRef.current || authority?.matchesSavedDraft === undefined) {
    options.showToast(
      'Save and open this project in Desktop before importing a project font.',
      'error',
    );
    return;
  }
  options.activeRef.current = true;
  const { session } = options;
  const project = session.visualProject;
  const draftRevision = session.projectRevisionId;
  const revision = authority.confirmedRevision;
  const current = () =>
    options.mountedRef.current &&
    options.sessionRef.current === session &&
    options.stillSelected() &&
    session.projectRevisionId === draftRevision &&
    options.saveAuthorityRef.current?.confirmedRevision === revision;
  try {
    const result = await importProjectFont({
      file: options.file,
      objectId: options.objectId,
      project,
      projectId: options.projectId,
      revision,
      current,
      matchesSaved: () => authority.matchesSavedDraft!(revision, options.readDraft),
      commit: (next) => {
        options.replaceVisualProject(next);
        authority.requestSave();
      },
    });
    if (!options.mountedRef.current) return;
    if (result.kind === 'drafted')
      options.showToast('Project font added. Saving the project…', 'info');
    else if (result.kind === 'stale') {
      if (options.stillSelected())
        options.showToast(
          'The project changed while importing the font. Save and try again.',
          'error',
        );
    } else
      options.showToast(
        'The project font could not be imported or its save could not be confirmed.',
        'error',
      );
  } finally {
    options.activeRef.current = false;
  }
}
