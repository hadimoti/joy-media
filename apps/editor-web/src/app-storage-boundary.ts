import type { GuardedBrowserStorage } from './editor-panel-context.js';
import type { ProjectWriterHandle } from './project-writer.js';
import type { StorageFlushNotifier } from './storage-flush.js';
import { createDesktopProfileStorage } from './desktop-profile-storage.js';

export function guardBrowserStorage(
  writer: ProjectWriterHandle,
  flush: { readonly current: StorageFlushNotifier | undefined },
  profileStorageOverride?: ReturnType<typeof createDesktopProfileStorage>,
): GuardedBrowserStorage {
  writer.assertActive();
  const profileStorage =
    profileStorageOverride ?? createDesktopProfileStorage(window.localStorage, window.joyDesktop);
  const guarded = writer.guardStorage(profileStorage);
  if (guarded.removeItem === undefined)
    throw new Error('The browser writer storage boundary does not support removal.');
  return {
    ...(profileStorage.peekItem === undefined
      ? {}
      : {
          peekItem: (key: string) => {
            writer.assertActive();
            return profileStorage.peekItem!(key);
          },
        }),
    getItem: (key) => guarded.getItem(key),
    setItem: (key, value) => {
      guarded.setItem(key, value);
      flush.current?.markDirty();
    },
    removeItem: (key) => {
      guarded.removeItem!(key);
      flush.current?.markDirty();
    },
    get length() {
      return guarded.length ?? 0;
    },
    ...(guarded.key === undefined ? {} : { key: (index: number) => guarded.key!(index) }),
  };
}
