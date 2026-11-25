import { useLayoutEffect } from 'react';

/**
 * Publishes a value (a session's media resolver) in a registry the missing-media host reads, from
 * a layout effect rather than during render: a render React abandons, or the extra render of
 * StrictMode, never commits, so its value is never published. The cleanup removes the entry only
 * while the registry still holds this value, so a newer publication is never undone by an older
 * one. `onPublished` runs after each publication, so the host lists again with the new resolver.
 */
export function usePublishedValue<K extends object, V>(
  registry: WeakMap<K, V>,
  key: K,
  value: V,
  onPublished: () => void,
): void {
  useLayoutEffect(() => {
    registry.set(key, value);
    onPublished();
    return () => {
      if (registry.get(key) === value) registry.delete(key);
    };
  }, [registry, key, value, onPublished]);
}
