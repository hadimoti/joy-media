// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { InspectorPanel } from './InspectorPanel.js';

describe('attached sample title action', () => {
  it('shows the explanation and action only when the controller supplies it', () => {
    const props = {
      object: undefined,
      allObjects: {},
      playheadUs: 0,
      onSetStatic: () => undefined,
      onDispatch: () => undefined,
    };
    const before = renderToStaticMarkup(<InspectorPanel {...props} />);
    const available = renderToStaticMarkup(
      <InspectorPanel {...props} onMakeSampleTitleEditable={() => undefined} />,
    );
    expect(before).not.toContain('Make title editable');
    expect(available).toContain('A sample title is attached to this video.');
    expect(available).toContain('Make title editable');
  });
});
