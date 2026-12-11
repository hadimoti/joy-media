import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { TimelinePanel } from './TimelinePanel.js';

it('mounts the recorder only for the packaged desktop with a scoped importer', () => {
  const bridge = {
    beginVoiceoverMicrophoneAccess: vi.fn(),
    endVoiceoverMicrophoneAccess: vi.fn(),
  };
  const render = (withImporter: boolean) =>
    renderToStaticMarkup(
      <TimelinePanel
        project={buildReferenceSpikeProject()}
        playheadUs={0}
        playing={false}
        selectedIds={[]}
        viewport={{ originUs: 0, pixelsPerSecond: 20 }}
        onViewportChange={() => undefined}
        autoFit={false}
        onAutoFitChange={() => undefined}
        onTogglePlayback={() => undefined}
        onSeek={() => undefined}
        onToggleSelection={() => undefined}
        onClearSelection={() => undefined}
        onDispatch={() => undefined}
        {...(withImporter
          ? {
              onBeginMediaImport: () => {
                throw new Error('not called');
              },
            }
          : {})}
      />,
    );
  try {
    vi.stubGlobal('window', {
      location: { href: 'joy-media-app://renderer/index.html' },
      joyDesktop: bridge,
    });
    expect(render(true)).toContain('data-joy-voiceover-record="true"');
    expect(render(false)).not.toContain('data-joy-voiceover-record');
    vi.stubGlobal('window', { location: { href: 'https://remote.invalid/' }, joyDesktop: bridge });
    expect(render(true)).not.toContain('data-joy-voiceover-record');
    vi.stubGlobal('window', { location: { href: 'joy-media-app://renderer/index.html' } });
    expect(render(true)).not.toContain('data-joy-voiceover-record');
    expect(bridge.beginVoiceoverMicrophoneAccess).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
