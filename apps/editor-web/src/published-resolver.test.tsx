// @vitest-environment jsdom
import { act, Component, StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { usePublishedValue } from './published-resolver.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class Boundary extends Component<{ readonly children: ReactNode }, { readonly failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch() {}
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

const roots: Root[] = [];
function mount(node: ReactNode): Root {
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  act(() => root.render(node));
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
});

describe('a session resolver is published from a layout effect, never during render', () => {
  const key = {};
  function Publisher(props: {
    readonly registry: WeakMap<object, string>;
    readonly value: string;
    readonly onPublished: () => void;
    readonly fail?: boolean;
  }) {
    usePublishedValue(props.registry, key, props.value, props.onPublished);
    if (props.fail === true) throw new Error('render abandoned');
    return null;
  }

  it('StrictMode double render: published once committed, removed on unmount', () => {
    const registry = new WeakMap<object, string>();
    let published = 0;
    const onPublished = () => (published += 1);
    const root = mount(
      <StrictMode>
        <Publisher registry={registry} value="resolver-a" onPublished={onPublished} />
      </StrictMode>,
    );
    expect(registry.get(key)).toBe('resolver-a');
    expect(published).toBeGreaterThan(0);
    act(() => root.unmount());
    roots.splice(roots.indexOf(root), 1);
    expect(registry.has(key)).toBe(false);
  });

  it('an abandoned render never publishes its value', () => {
    const registry = new WeakMap<object, string>();
    const onPublished = () => undefined;
    const root = mount(
      <Boundary>
        <Publisher registry={registry} value="resolver-a" onPublished={onPublished} />
      </Boundary>,
    );
    expect(registry.get(key)).toBe('resolver-a');
    const originalError = console.error;
    console.error = () => undefined;
    try {
      act(() =>
        root.render(
          <Boundary>
            <Publisher registry={registry} value="resolver-b" onPublished={onPublished} fail />
          </Boundary>,
        ),
      );
    } finally {
      console.error = originalError;
    }
    expect(registry.get(key)).not.toBe('resolver-b');
    expect(registry.has(key)).toBe(false);
  });

  it('a changed resolver is published and refreshes the host; an older cleanup never removes a newer value', () => {
    const registry = new WeakMap<object, string>();
    let published = 0;
    const onPublished = () => (published += 1);
    const root = mount(
      <Publisher registry={registry} value="resolver-a" onPublished={onPublished} />,
    );
    expect(published).toBe(1);
    act(() =>
      root.render(<Publisher registry={registry} value="resolver-b" onPublished={onPublished} />),
    );
    expect(registry.get(key)).toBe('resolver-b');
    expect(published).toBe(2);
    // Another publisher for the same key takes over; when the first unmounts it leaves that value.
    const other = mount(
      <Publisher registry={registry} value="resolver-c" onPublished={onPublished} />,
    );
    expect(registry.get(key)).toBe('resolver-c');
    act(() => root.unmount());
    roots.splice(roots.indexOf(root), 1);
    expect(registry.get(key)).toBe('resolver-c');
    act(() => other.unmount());
    roots.splice(roots.indexOf(other), 1);
    expect(registry.has(key)).toBe(false);
  });
});
