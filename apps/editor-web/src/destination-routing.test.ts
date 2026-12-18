// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { featureActivationRoute } from './feature-architecture.js';
import { PANEL_IDS } from './workspace.js';
import {
  LEGACY_ROUTE_ENTRIES,
  captureDestinationRequest,
  destinationEntryForTarget,
  destinationInputOwnsFocus,
  resolveDestination,
  resolveDestinationFocusPolicy,
  resolveLegacyEntryIntent,
  type DestinationContext,
  type DestinationIntent,
  type DestinationRequest,
} from './destination-routing.js';

function context(overrides: Partial<DestinationContext> = {}): DestinationContext {
  return {
    active: true,
    projectId: 'project-a',
    generationId: 'mounted-a',
    revisionId: 'revision-a',
    compositionId: 'composition-a',
    occurrencePath: ['nested-instance-a'],
    selectedIds: ['clip-a'],
    ...overrides,
  };
}

function resolve(entry: string, current = context()) {
  return resolveDestination(captureDestinationRequest(entry, current), current);
}

describe('typed destination routing', () => {
  it('retains the existing dock registry and legacy feature destinations', () => {
    for (const id of PANEL_IDS) {
      const result = resolve(id);
      expect(result.status, id).toBe('ready');
    }
    for (const [entry, dockPanelId, toolId] of [
      ['color', 'effects', 'color'],
      ['audio', 'media', 'audio'],
      ['cc', 'media', 'captions'],
      ['graph', 'effects', 'motion'],
      ['text', 'media', 'text'],
      ['templates', 'media', 'templates'],
      ['filters', 'effects', 'filters'],
    ]) {
      expect(resolve(entry!)).toMatchObject({
        status: 'ready',
        destination: { dockPanelId, toolId, history: 'preserve' },
      });
    }
    for (const entry of ['jobs', 'flow', 'workflows', 'plugins', 'agent']) {
      expect(resolve(entry)).toMatchObject({
        status: 'ready',
        destination: { dockPanelId: entry, selection: { policy: 'preserve' } },
      });
    }
  });

  it('guards unknown and obsolete receivers instead of constructing a dock ID', () => {
    for (const entry of ['', 'removed-panel', '__proto__', 'constructor', 'toString']) {
      expect(resolve(entry)).toMatchObject({ status: 'guarded', reason: 'unknown-entry' });
      expect(featureActivationRoute(entry)).toBeUndefined();
    }
    for (const [entry, receiverId] of [
      ['format', 'monitor.format'],
      ['export', 'export.dialog'],
      ['motion-studio', 'studio.motion-session'],
      ['effect-studio', 'studio.effect-session'],
    ]) {
      const result = resolve(entry!);
      expect(result).toMatchObject({
        status: 'guarded',
        reason: 'receiver-not-qualified',
        receiverId,
      });
      expect(result).not.toHaveProperty('destination');
    }
  });

  it('guards stale runtime intent and focus values without throwing or choosing a fallback', () => {
    const current = context();
    const request = captureDestinationRequest('color', current);
    for (const intent of ['removed-intent', '__proto__', 'constructor', undefined]) {
      expect(
        resolveDestination({ ...request, intent } as DestinationRequest, current),
      ).toMatchObject({
        status: 'guarded',
        reason: 'unknown-intent',
      });
    }
    for (const focus of ['removed-focus', '__proto__', undefined]) {
      expect(
        resolveDestination({ ...request, focus } as DestinationRequest, current),
      ).toMatchObject({
        status: 'guarded',
        reason: 'unknown-focus',
      });
    }
  });

  it('keeps intent-specific handoffs closed while their legacy launchers remain available', () => {
    const contracts: readonly [DestinationIntent, string, string][] = [
      ['clip-color', 'color', 'inspector.color.clip'],
      ['output-color', 'color', 'inspector.color.output'],
      ['clip-audio', 'audio', 'inspector.audio.clip'],
      ['audio-effects', 'audio', 'enhance.audio'],
      ['master-audio', 'audio', 'timeline.mixer'],
      ['runtime-setup', 'audio', 'settings.local-runtimes'],
      ['caption-edit', 'captions', 'timeline.cc'],
      ['caption-style', 'captions', 'inspector.caption-style'],
      ['caption-generate', 'captions', 'create.voices'],
      ['animation-curves', 'motion', 'timeline.curves'],
      ['spatial-path', 'motion', 'monitor.spatial-path'],
    ];
    for (const [intent, entry, receiverId] of contracts) {
      const current = context();
      const request = captureDestinationRequest(entry, current, {
        intent,
        target: { kind: 'clip', id: 'clip-a' },
      });
      expect(resolveDestination(request, current)).toMatchObject({
        status: 'guarded',
        reason: 'receiver-not-qualified',
        receiverId,
        legacyEntry: entry,
        request: { intent, target: { kind: 'clip', id: 'clip-a' } },
      });
      expect(resolve(entry).status).toBe('ready');
    }
  });

  it('freezes click-time identity without retaining mutable selection arrays', () => {
    const selectedIds = ['clip-a'];
    const occurrencePath = ['nested-instance-a'];
    const target = { kind: 'clip' as const, id: 'clip-a' };
    const source = context({ selectedIds, occurrencePath });
    const request = captureDestinationRequest('color', source, {
      target,
      focus: 'restore-last',
      sectionId: 'wheels',
    });
    selectedIds[0] = 'clip-b';
    occurrencePath[0] = 'nested-instance-b';
    target.id = 'clip-b';
    expect(request.context.selectedIds).toEqual(['clip-a']);
    expect(request.context.occurrencePath).toEqual(['nested-instance-a']);
    expect(request.target).toEqual({ kind: 'clip', id: 'clip-a' });
    expect(Object.isFrozen(request)).toBe(true);
    expect(Object.isFrozen(request.context.selectedIds)).toBe(true);
    expect(resolveDestination(request, context())).toMatchObject({
      status: 'ready',
      destination: {
        focus: 'restore-last',
        sectionId: 'wheels',
        selection: { policy: 'preserve', ids: ['clip-a'], target: { kind: 'clip', id: 'clip-a' } },
        history: 'preserve',
      },
    });
  });

  it('refuses delayed routes after project, revision, nested occurrence or selection changes', () => {
    const request = captureDestinationRequest('color', context(), {
      target: { kind: 'clip', id: 'clip-a' },
    });
    for (const change of [
      { projectId: 'project-b' },
      { generationId: 'mounted-again' },
      { revisionId: 'revision-b' },
      { compositionId: 'composition-b' },
      { occurrencePath: ['same-composition-other-instance'] },
      { selectedIds: [] },
      { selectedIds: ['clip-b'] },
    ]) {
      const result = resolveDestination(request, context(change));
      expect(result).toMatchObject({ status: 'guarded', reason: 'stale-context' });
      if (result.status !== 'guarded') throw new Error('Expected stale route guard');
      expect(result.request.target).toEqual({ kind: 'clip', id: 'clip-a' });
      expect(result).not.toHaveProperty('destination');
    }
    expect(resolveDestination(request, context({ active: false }))).toMatchObject({
      status: 'guarded',
      reason: 'inactive-owner',
    });
  });

  it('never promotes an absent or deselected clip target into Output', () => {
    const current = context({ selectedIds: [] });
    for (const entry of ['color', 'audio']) {
      const request = captureDestinationRequest(entry, current, {
        target: { kind: 'clip', id: 'clip-a' },
      });
      expect(resolveDestination(request, current)).toMatchObject({
        status: 'guarded',
        reason: 'target-not-selected',
        request: { target: { id: 'clip-a' } },
      });
    }
    const missing = captureDestinationRequest('color', current, { intent: 'clip-color' });
    expect(resolveDestination(missing, current)).toMatchObject({
      status: 'guarded',
      reason: 'missing-target',
    });
    const present = captureDestinationRequest('color', current, {
      intent: 'clip-color',
      target: { kind: 'clip', id: 'clip-a' },
    });
    expect(resolveDestination(present, current)).toMatchObject({
      status: 'guarded',
      reason: 'target-not-selected',
      receiverId: 'inspector.color.clip',
    });
  });

  it('guards an explicit clip target when the legacy receiver could choose another selected clip', () => {
    const current = context({ selectedIds: ['clip-b', 'clip-a'] });
    for (const entry of ['color', 'audio']) {
      const request = captureDestinationRequest(entry, current, {
        target: { kind: 'clip', id: 'clip-a' },
      });
      expect(resolveDestination(request, current)).toMatchObject({
        status: 'guarded',
        reason: 'target-not-selected',
        request: { target: { kind: 'clip', id: 'clip-a' } },
      });
      expect(resolve(entry, current).status).toBe('ready');
    }
  });

  it('keeps sections inside their owning surface', () => {
    expect(destinationEntryForTarget({ panelId: 'effects', sectionId: 'color' })).toBe('color');
    expect(destinationEntryForTarget({ panelId: 'media', sectionId: 'captions' })).toBe('captions');
    expect(destinationEntryForTarget({ panelId: 'inspector', sectionId: 'color' })).toBe(
      'inspector',
    );
    expect(destinationEntryForTarget({ panelId: 'media', sectionId: 'motion' })).toBe('media');
    expect(destinationEntryForTarget({ panelId: 'jobs', sectionId: 'toString' })).toBe('jobs');
    expect(destinationEntryForTarget({ panelId: 'captions', sectionId: 'captions' })).toBe(
      'captions',
    );
  });

  it('resolves an owning hub section centrally and guards pending section receivers', () => {
    const current = context();
    const motion = captureDestinationRequest('effects', current, { sectionId: 'motion' });
    expect(resolveDestination(motion, current)).toMatchObject({
      status: 'ready',
      destination: { dockPanelId: 'effects', toolId: 'motion' },
    });
    for (const [entry, sectionId, receiverId] of [
      ['inspector', 'color', 'inspector.color'],
      ['timeline', 'mixer', 'timeline.mixer'],
      ['monitor', 'format', 'monitor.format'],
      ['effects', 'audio', 'enhance.audio'],
    ]) {
      const request = captureDestinationRequest(entry!, current, { sectionId: sectionId! });
      expect(resolveDestination(request, current)).toMatchObject({
        status: 'guarded',
        reason: 'receiver-not-qualified',
        receiverId,
      });
    }
  });

  it('resolves repeatedly without changing the owner snapshot or handing out edit authority', () => {
    const current = Object.freeze(
      context({
        occurrencePath: Object.freeze(['nested-instance-a']),
        selectedIds: Object.freeze(['clip-a']),
      }),
    );
    const request = captureDestinationRequest('inspector', current, {
      focus: 'first-control',
      sectionId: 'speed',
    });
    const before = JSON.stringify({ current, request });
    const first = resolveDestination(request, current);
    const second = resolveDestination(request, current);
    expect(first).toEqual(second);
    expect(JSON.stringify({ current, request })).toBe(before);
    expect(first).toMatchObject({
      status: 'ready',
      destination: { focus: 'first-control', history: 'preserve' },
    });
    expect(first).not.toHaveProperty('commands');
  });

  it('carries qualified drawer destinations and guards pending or invalid drawer IDs', () => {
    const current = context();
    const viewDrawer = captureDestinationRequest('monitor', current, {
      drawerId: 'view',
      focus: 'first-control',
    });
    expect(resolveDestination(viewDrawer, current)).toMatchObject({
      status: 'ready',
      destination: {
        dockPanelId: 'monitor',
        drawerId: 'view',
        focus: 'first-control',
        history: 'preserve',
      },
    });
    for (const [entry, drawerId, receiverId] of [
      ['timeline', 'cc', 'timeline.cc'],
      ['timeline', 'mixer', 'timeline.mixer'],
      ['monitor', 'format', 'monitor.format'],
    ] as const) {
      const pending = captureDestinationRequest(entry, current, { drawerId });
      expect(resolveDestination(pending, current)).toMatchObject({
        status: 'guarded',
        reason: 'receiver-not-qualified',
        receiverId,
      });
    }
    for (const badDrawer of ['', '   ', '__proto__', 'constructor']) {
      const invalid = captureDestinationRequest('monitor', current, { drawerId: badDrawer });
      expect(resolveDestination(invalid, current)).toMatchObject({
        status: 'guarded',
        reason: 'unknown-entry',
      });
    }
  });

  it('disambiguates legacy Color, Audio, CC, Graph, Format and Studio routes without promoting clip edits to Output', () => {
    const clip = { kind: 'clip' as const, id: 'clip-a' };
    expect(LEGACY_ROUTE_ENTRIES).toEqual(
      expect.arrayContaining([
        'color',
        'audio',
        'cc',
        'graph',
        'format',
        'motion-studio',
        'effect-studio',
      ]),
    );
    expect(resolveLegacyEntryIntent('color', clip)).toBe('clip-color');
    expect(resolveLegacyEntryIntent('color')).toBe('output-color');
    expect(resolveLegacyEntryIntent('audio', clip)).toBe('clip-audio');
    expect(resolveLegacyEntryIntent('audio')).toBe('master-audio');
    expect(resolveLegacyEntryIntent('cc', clip)).toBe('caption-style');
    expect(resolveLegacyEntryIntent('cc')).toBe('caption-edit');
    expect(resolveLegacyEntryIntent('graph', clip)).toBe('animation-curves');
    expect(resolveLegacyEntryIntent('format')).toBe('canvas-format');
    expect(resolveLegacyEntryIntent('export')).toBe('delivery-settings');
    expect(resolveLegacyEntryIntent('motion-studio')).toBe('motion-studio');
    expect(resolveLegacyEntryIntent('effect-studio')).toBe('effect-studio');
    expect(resolveLegacyEntryIntent('unknown')).toBeUndefined();

    // Clip-targeted legacy cc and graph routes also guard deselection.
    const empty = context({ selectedIds: [] });
    for (const entry of ['cc', 'graph']) {
      const req = captureDestinationRequest(entry, empty, { target: clip });
      expect(resolveDestination(req, empty)).toMatchObject({
        status: 'guarded',
        reason: 'target-not-selected',
        request: { target: clip },
      });
    }
  });

  it('preserves focus when active drafts, focused inputs or pinned user context own it', () => {
    const current = context();
    const resolved = resolveDestination(
      captureDestinationRequest('inspector', current, { focus: 'first-control' }),
      current,
    );
    expect(resolved.status).toBe('ready');
    if (resolved.status !== 'ready') throw new Error('expected ready');
    document.body.innerHTML = [
      '<div role="searchbox" id="search" tabindex="0"></div>',
      '<div role="spinbutton" id="spin" tabindex="0"></div>',
      '<div data-monitor-draft-active><button id="draft-btn">Save</button></div>',
      '<button id="plain">Plain</button>',
    ].join('');
    try {
      expect(
        resolveDestinationFocusPolicy(resolved.destination, {
          activeElement: document.getElementById('plain'),
        }),
      ).toBe('first-control');
      expect(
        resolveDestinationFocusPolicy(resolved.destination, {
          activeElement: document.getElementById('plain'),
          hasActiveDraft: true,
        }),
      ).toBe('preserve');
      expect(
        resolveDestinationFocusPolicy(resolved.destination, {
          activeElement: document.getElementById('plain'),
          pinnedUserContext: true,
        }),
      ).toBe('preserve');
      for (const id of ['search', 'spin', 'draft-btn']) {
        const el = document.getElementById(id)!;
        expect(destinationInputOwnsFocus(el), id).toBe(true);
        expect(resolveDestinationFocusPolicy(resolved.destination, { activeElement: el }), id).toBe(
          'preserve',
        );
      }
    } finally {
      document.body.replaceChildren();
    }
  });
});

it('protects focused fields and editable drafts without treating a launcher button as text editing', () => {
  document.body.innerHTML = [
    '<input id="title" value="unsaved title">',
    '<input id="value" type="number" value="42">',
    '<select id="format"><option>Full</option></select>',
    '<div contenteditable="true"><span id="draft" tabindex="0">unsaved draft</span></div>',
    '<div contenteditable="false" id="locked" tabindex="0">read only</div>',
    '<button id="follow">Follow</button>',
  ].join('');
  try {
    for (const id of ['title', 'value', 'format', 'draft']) {
      const field = document.getElementById(id)!;
      field.focus();
      expect(destinationInputOwnsFocus(document.activeElement), id).toBe(true);
    }
    for (const id of ['locked', 'follow']) {
      document.getElementById(id)!.focus();
      expect(destinationInputOwnsFocus(document.activeElement), id).toBe(false);
    }
    expect(destinationInputOwnsFocus(null)).toBe(false);
    expect((document.getElementById('title') as HTMLInputElement).value).toBe('unsaved title');
    expect(document.getElementById('draft')!.textContent).toBe('unsaved draft');
  } finally {
    document.body.replaceChildren();
  }
});
