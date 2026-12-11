import { loadFolderProjectFont } from './folder-project-font.js';

type Identity = { readonly sha256: string; readonly bytes: number; readonly mimeType: string };
type SavedVisual = {
  readonly assets: Readonly<
    Record<
      string,
      {
        readonly id: string;
        readonly kind: string;
        readonly sha256?: string;
        readonly bytes?: number;
        readonly originalIdentity?: unknown;
        readonly descriptor?: { readonly mimeType?: string };
      }
    >
  >;
  readonly projectFonts?: Readonly<
    Record<string, { readonly assetId: string; readonly sha256: string }>
  >;
};
type SavedHead = {
  readonly kind: string;
  readonly projectId?: string;
  readonly revision?: string;
  readonly bundle?: { readonly visual: SavedVisual };
};
type Registration = { readonly family: string; dispose(): void };

export function supportsDesktopSavedProjectFonts(
  origin: string,
  channels: readonly string[],
): boolean {
  return (
    origin === 'joy-media-app://renderer' &&
    channels.includes('desktop.media.project.head.get') &&
    channels.includes('desktop.media.project.folder.font-read')
  );
}

/** Bind registrations exclusively to one confirmed saved head, never to a draft. */
export function startSavedProjectFonts(options: {
  readonly projectId: string;
  readonly revision: string;
  readonly read: () => Promise<SavedHead>;
  readonly load: (
    fontId: string,
    identity: Identity,
    current: () => boolean,
  ) => Promise<Registration | undefined>;
}): () => void {
  let active = true;
  const registrations: Registration[] = [];
  void (async () => {
    const head = await options.read();
    if (
      !active ||
      head.kind !== 'found' ||
      head.projectId !== options.projectId ||
      head.revision !== options.revision ||
      !head.bundle
    )
      return;
    const visual = head.bundle.visual;
    const seen = new Set<string>();
    for (const [fontId, font] of Object.entries(visual.projectFonts ?? {})) {
      if (!active || !Object.hasOwn(visual.assets, font.assetId)) continue;
      const asset = visual.assets[font.assetId];
      const mimeType = asset?.descriptor?.mimeType;
      if (
        !asset ||
        asset.id !== font.assetId ||
        asset.kind !== 'other' ||
        asset.originalIdentity !== undefined ||
        asset.sha256 !== font.sha256 ||
        !/^[a-f0-9]{64}$/u.test(font.sha256) ||
        typeof asset.bytes !== 'number' ||
        !Number.isSafeInteger(asset.bytes) ||
        asset.bytes < 12 ||
        asset.bytes > 20 * 1024 * 1024 ||
        typeof mimeType !== 'string' ||
        !['font/ttf', 'font/otf', 'font/woff', 'font/woff2'].includes(mimeType) ||
        seen.has(font.sha256)
      )
        continue;
      const registration = await options.load(
        fontId,
        { sha256: font.sha256, bytes: asset.bytes, mimeType },
        () => active,
      );
      if (!registration) continue;
      if (!active) {
        registration.dispose();
        return;
      }
      seen.add(font.sha256);
      registrations.push(registration);
    }
  })().catch(() => {
    /* An unavailable saved head or font is not authority to load a fallback URL. */
  });
  return () => {
    if (!active) return;
    active = false;
    for (const registration of registrations) registration.dispose();
  };
}

export function startDesktopSavedProjectFonts(
  bridge: {
    readonly channels: readonly string[];
    invoke(channel: string, payload?: unknown): Promise<unknown>;
  },
  projectId: string,
  revision: string,
): () => void {
  return startSavedProjectFonts({
    projectId,
    revision,
    read: async () => {
      const { ProjectHeadClient, createDesktopProjectHeadTransport } =
        await import('./project-head-client.js');
      const client = new ProjectHeadClient({
        transport: createDesktopProjectHeadTransport(bridge),
        store: {
          read: async () => undefined,
          stage: async () => false,
          remove: async () => false,
        },
      });
      return client.get(projectId);
    },
    load: (fontId, identity, current) =>
      loadFolderProjectFont(bridge, projectId, fontId, identity, current),
  });
}
