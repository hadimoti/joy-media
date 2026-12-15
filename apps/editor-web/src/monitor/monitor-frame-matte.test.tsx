import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import {
  DEFAULT_PROFILE_EDITOR_PREFERENCES,
  DEFAULT_PROFILE_MONITOR_VIEW,
  PROFILE_PLUGIN_KEY,
  PROFILE_UI_KEY,
  profileSettingsView,
} from '@joy-media/project-persistence';
import { MonitorFrameMatte } from './MonitorFrameMatte.js';
import {
  DEFAULT_MONITOR_VIEW_OPTIONS,
  sanitizeMonitorViewOptions,
  withMonitorBackground,
} from './monitor-view-options.js';

it('defaults new profiles to panel grey while retaining explicit saved backgrounds', () => {
  expect(DEFAULT_PROFILE_MONITOR_VIEW.background).toBe('grey');
  for (const background of ['black', 'grey', 'checkerboard'] as const) {
    const saved = withMonitorBackground(DEFAULT_MONITOR_VIEW_OPTIONS, background);
    expect(sanitizeMonitorViewOptions(saved).background).toBe(background);
  }
});

it('resolves fresh and explicitly persisted backgrounds through the profile authority', () => {
  const snapshot = {
    schemaVersion: 1 as const,
    revision: 'fixture',
    values: { [PROFILE_UI_KEY]: null, [PROFILE_PLUGIN_KEY]: null },
    uiDefault: JSON.stringify(DEFAULT_PROFILE_EDITOR_PREFERENCES),
  };
  expect(profileSettingsView(snapshot).settings['monitorView.background']).toBe('grey');
  for (const background of ['black', 'grey', 'checkerboard'] as const) {
    const saved = JSON.stringify({
      ...DEFAULT_PROFILE_EDITOR_PREFERENCES,
      monitorView: { ...DEFAULT_PROFILE_MONITOR_VIEW, background },
    });
    const view = profileSettingsView({
      ...snapshot,
      values: { ...snapshot.values, [PROFILE_UI_KEY]: saved },
    });
    expect(view.settings['monitorView.background']).toBe(background);
  }
});

it('places the selected matte on the frame rectangle only', () => {
  const rect = { left: '12px', top: '8px', width: '160px', height: '90px' };
  const markup = renderToStaticMarkup(<MonitorFrameMatte background="checkerboard" rect={rect} />);
  expect(markup).toContain('class="monitor-frame-matte"');
  expect(markup).toContain('data-background="checkerboard"');
  expect(markup).toContain('left:12px;top:8px;width:160px;height:90px');
  const css = readFileSync(new URL('../app.css', import.meta.url), 'utf8');
  const outer = css.match(/\.monitor-canvas-wrap\s*\{[^}]*\}/)?.[0];
  const checker = css.match(
    /\.monitor-frame-matte\[data-background='checkerboard'\]\s*\{[^}]*\}/,
  )?.[0];
  expect(outer).toContain('background: var(--joy-bg-panel)');
  expect(css.match(/\.monitor-frame-matte\s*\{[^}]*\}/)?.[0]).toContain(
    'background: var(--joy-bg-panel)',
  );
  expect(css).toContain(".monitor-frame-matte[data-background='black']");
  expect(outer).not.toContain('gradient');
  expect(checker).toContain('linear-gradient');
});
