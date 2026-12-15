const nameFields = ['aria-label', 'label', 'content', 'title'];
const normalize = (label) => label.trim().replace(/\s+/gu, ' ').toLowerCase();
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function compatibleRole(tag, control) {
  if (tag === control.tag) return true;
  if (/button|toggle|trigger/iu.test(tag)) return control.role === 'button';
  if (/tab/iu.test(tag)) return control.role === 'tab';
  if (/checkbox|switch/iu.test(tag)) return ['checkbox', 'switch'].includes(control.role);
  if (/select|combobox/iu.test(tag)) return ['select', 'combobox'].includes(control.role);
  return /^[A-Z]/u.test(tag);
}

function namePattern(evidence) {
  if (evidence.kind === 'exact' && evidence.text.trim()) {
    return new RegExp(`^${escape(normalize(evidence.text))}$`, 'u');
  }
  if (evidence.kind === 'template' && evidence.parts.join('').replace(/\s/gu, '').length >= 3) {
    const source = evidence.parts
      .map((part) => escape(part.replace(/\s+/gu, ' ').toLowerCase()))
      .join('.+?');
    return new RegExp(`^${source.trim()}$`, 'u');
  }
  return undefined;
}

export function reconcileSourceControls(rows, states) {
  const sources = new Map(
    rows
      .filter(({ kind }) => kind === 'jsx')
      .map((row) => {
        const hints = nameFields.flatMap((field) => row.names?.[field] ?? []);
        const patterns = hints.flatMap((hint) => {
          const pattern = namePattern(hint);
          return pattern ? [{ type: hint.kind, pattern }] : [];
        });
        return [row.id, { row, patterns, hints, candidates: [] }];
      }),
  );
  const controls = [];
  for (const { id: state, dom } of states) {
    const occurrences = new Map();
    for (const [index, control] of dom.entries()) {
      if (!control.visible) continue;
      const runtime = {
        state,
        index,
        panel: control.panel,
        action: control.action,
        name: control.name,
        role: control.role,
        tag: control.tag,
        marker: control.source,
        instance: control.htmlId || control.instance || null,
        candidates: [],
      };
      if (control.source) {
        const marked = sources.get(control.source);
        runtime.status = !marked
          ? 'unindexed-marker'
          : marked.row.tag === control.tag
            ? 'source-witnessed'
            : 'marker-tag-mismatch';
        if (runtime.status === 'source-witnessed') {
          runtime.candidates.push({ source: control.source, match: 'marker' });
        }
      } else {
        const name = normalize(control.name ?? '');
        if (name) {
          for (const { row, patterns } of sources.values()) {
            if (!compatibleRole(row.tag, control)) continue;
            const matched = patterns.find(({ pattern }) => pattern.test(name));
            if (matched) runtime.candidates.push({ source: row.id, match: matched.type });
          }
        }
        runtime.status =
          runtime.candidates.length > 1
            ? 'ambiguous'
            : runtime.candidates.length === 1
              ? 'candidate'
              : 'unmatched';
      }
      for (const { source, match } of runtime.candidates) {
        sources.get(source).candidates.push({
          state,
          index,
          panel: runtime.panel,
          action: runtime.action,
          name: runtime.name,
          role: runtime.role,
          match,
          status: runtime.status,
        });
      }
      const identity = JSON.stringify([
        runtime.panel,
        runtime.action,
        runtime.name,
        runtime.role,
        runtime.marker,
        runtime.instance,
      ]);
      const sameControl = occurrences.get(identity) ?? [];
      sameControl.push(runtime);
      occurrences.set(identity, sameControl);
      controls.push(runtime);
    }
    for (const occurrencesOfControl of occurrences.values()) {
      if (occurrencesOfControl.length < 2) continue;
      for (const control of occurrencesOfControl) control.duplicate = true;
    }
  }
  const sourceCandidates = [...sources.values()].map(({ row, hints, patterns, candidates }) => {
    const iterators = row.iterators ?? [];
    const dynamic =
      hints.some(({ kind }) => kind !== 'exact') ||
      iterators.length > 0 ||
      (row.spreads?.length ?? 0) > 0;
    const represented = candidates.some(({ match }) => match === 'marker');
    const ambiguous = candidates.some(({ status }) => status === 'ambiguous');
    const status = represented
      ? 'rendered'
      : ambiguous
        ? 'ambiguous'
        : candidates.length
          ? 'candidate'
          : dynamic
            ? 'unresolved-dynamic'
            : patterns.length
              ? 'unobserved-name'
              : 'unnamed';
    return { source: row.id, scope: row.scope, tag: row.tag, status, hints, iterators, candidates };
  });
  return { sourceCandidates, runtimeControls: controls };
}

// These catalog entries explicitly feed buildClipContextMenu.
export const TIMELINE_CLIP_COMMAND_LABELS = Object.freeze({
  'tool.split': 'Split at playhead',
  'clip.copy': 'Copy clip',
  'clip.cut': 'Cut clip',
  'clip.duplicate': 'Duplicate',
  'clip.delete': 'Ripple delete',
  'clip.freezeFrame': 'Freeze frame at playhead',
  'clip.reverse': 'Reverse clip',
  'clip.setRate': 'Set playback rate…',
});

export const TIMELINE_TOOLBAR_VARIANT = 'timeline-toolbar-pointer';

// Each route must match its actual JSX handler as well as its visible label.
const TIMELINE_TOOLBAR_ROUTES = {
  'playback.toggle': [['Play', 'Pause'], '{onTogglePlayback}'],
  'playback.back1s': [['Back one second'], '{() => onSeek(Math.max(0, playheadUs - 1_000_000))}'],
  'playback.forward1s': [
    ['Forward one second'],
    '{() => onSeek(Math.min(timelineDurationUs, playheadUs + 1_000_000))}',
  ],
  'track.addVideo': [['Add video track'], "{() => addTrack('visual')}"],
  'marker.add': [
    ['Add marker at playhead'],
    '{() => onAddMarker(playheadUs, nextTimelineMarkerLabel(markers))}',
  ],
  'tool.select': [
    ['Select tool'],
    '{() => { setEditTool(undefined); setSelectToolActive((active) => { if (active) return false; setSplitToolActive(false); return true; }); }}',
  ],
  'tool.snapping': [['Snapping enabled', 'Snapping disabled'], '{handleToggleSnapping}'],
  'clip.paste': [['Paste clip'], '{handlePaste}'],
  'zoom.out': [['Zoom out'], '{() => applyZoom(viewport.pixelsPerSecond / 1.25)}'],
  'zoom.in': [['Zoom in'], '{() => applyZoom(viewport.pixelsPerSecond * 1.25)}'],
  'zoom.fit': [['Fit timeline to width'], '{fitToWidth}'],
};

function isTimelineToolbarControl(command, row, trace) {
  if (!Object.hasOwn(TIMELINE_TOOLBAR_ROUTES, command)) return false;
  const [labels, handler] = TIMELINE_TOOLBAR_ROUTES[command];
  return (
    row.path === 'apps/editor-web/src/TimelinePanel.tsx' &&
    row.tag === 'button' &&
    row.props?.onClick === handler &&
    trace.handler === 'onClick' &&
    trace.timelineToolbar === true &&
    labels.includes(trace.name) &&
    row.names?.['aria-label']?.some(({ kind, text }) => kind === 'exact' && text === trace.name) ===
      true
  );
}

export const CLIP_JOURNAL_VARIANT = 'clip-journal-undo-redo';

export const DIRECT_CLIP_JOURNAL_VARIANT = 'direct-clip-journal-undo-redo';
export const DIRECT_CLIP_DOCUMENT_TARGETS = Object.freeze([
  'timeline.trimClipStart',
  'timeline.setClipAsset',
]);

function isDirectClipControl(target, row, trace) {
  switch (target) {
    case 'timeline.trimClipStart':
      return (
        row.path === 'apps/editor-web/src/TimelinePanel.tsx' &&
        row.tag === 'button' &&
        row.props?.['data-trim-edge'] === '"start"' &&
        trace.handler === 'onKeyDown' &&
        trace.key === 'ArrowRight' &&
        trace.timelineTrimEdge === 'start' &&
        trace.timelineTrimClipId === 'intro' &&
        trace.timelineTrackId === 'track-0'
      );
    case 'timeline.setClipAsset':
      return (
        row.path === 'apps/editor-web/src/MissingMediaSection.tsx' &&
        row.tag === 'input' &&
        row.props?.type === '"file"' &&
        row.props.onChange?.includes('overrideWithFile(entry, file)') === true &&
        trace.handler === 'onChange' &&
        typeof trace.missingAssetId === 'string' &&
        typeof trace.pickedFile === 'string'
      );
    default:
      return false;
  }
}

export const CLIP_DOCUMENT_ROUTES = Object.freeze({
  'timeline.removeClip': 'clip.delete',
  'timeline.moveClip': 'clip.delete',
  'timeline.splitClip': 'tool.split',
  'timeline.duplicateClip': 'clip.duplicate',
  'timeline.toggleClipReverse': 'clip.reverse',
  'timeline.setClipRate': 'clip.setRate',
  'timeline.trimClipEnd': 'clip.setRate',
  'timeline.insertClip': 'clip.freezeFrame',
});

export function clipCommandTarget(command) {
  // Slowing a clip doubles its occupied range, so use the last clip.
  return command === 'clip.setRate' ? 'outro' : 'intro';
}

function isClipContextLeaf(row, trace, command) {
  return (
    row.path === 'apps/editor-web/src/TimelineContextMenu.tsx' &&
    row.iterators?.includes('menu.items.map') === true &&
    trace.handler === 'onClick' &&
    trace.role === 'menuitem' &&
    typeof trace.timelineContextLabel === 'string' &&
    trace.timelineContextLabel === TIMELINE_CLIP_COMMAND_LABELS[command]
  );
}

export const TRACK_DOCUMENT_COMMANDS = Object.freeze({
  'timeline.setTrackLocked': { button: 'Lock', field: 'locked', value: true },
  'timeline.setTrackMuted': { button: 'Mute', field: 'muted', value: true },
  'timeline.setTrackSolo': { button: 'Solo', field: 'solo', value: true },
  'property.setTrackEnabled': { button: 'Hide', field: 'enabled', value: false },
  'timeline.setTrackLabelColor': { button: 'Forest', field: 'labelColor', value: 'forest' },
  'timeline.addTrack': { button: 'Add track' },
});

function isTrackDocumentControl(type, row, trace) {
  const command = TRACK_DOCUMENT_COMMANDS[type];
  if (!command || row.tag !== 'button' || trace.handler !== 'onClick') return false;
  const panel = 'apps/editor-web/src/TimelinePanel.tsx';
  if (type === 'timeline.setTrackLabelColor')
    return (
      row.path === 'apps/editor-web/src/TimelineTrackColorMenu.tsx' &&
      row.iterators?.includes('TRACK_LABEL_COLORS.map') &&
      trace.role === 'menuitemradio' &&
      trace.name === command.button
    );
  if (type === 'timeline.addTrack')
    return (
      row.path === panel &&
      row.props?.onClick === "{() => addTrack('visual')}" &&
      trace.name === command.button
    );
  if (
    trace.timelineTrackId !== 'track-0' ||
    !new RegExp(`^${command.button} V[1-9]\\d*$`, 'u').test(trace.name)
  )
    return false;
  if (type === 'property.setTrackEnabled')
    return (
      row.path === 'apps/editor-web/src/TimelineTrackVisibilityButton.tsx' &&
      row.props?.onClick === '{() => onToggle(!visible)}'
    );
  return (
    row.path === panel &&
    row.iterators?.includes('visible.map') &&
    row.props?.onClick === `{() => toggle(track.id, '${command.field}')}`
  );
}

export function isSourceAction(registration, row, trace, variant) {
  if (
    row?.kind !== 'jsx' ||
    !trace.trusted ||
    trace.source !== row.id ||
    trace.domSource !== row.id ||
    !row.handlers.includes(trace.handler)
  )
    return false;
  if (registration.sourceRef) {
    return (
      registration.sourceRef === row.id &&
      (registration.handler === undefined || registration.handler === trace.handler)
    );
  }

  const menuName =
    registration.menu === 'agent'
      ? 'Joy Code'
      : registration.menu?.replace(/^./u, (initial) => initial.toUpperCase());
  switch (registration.category) {
    case 'document-command':
      if (variant === DIRECT_CLIP_JOURNAL_VARIANT)
        return isDirectClipControl(registration.target, row, trace);
      if (variant === CLIP_JOURNAL_VARIANT)
        return isClipContextLeaf(row, trace, CLIP_DOCUMENT_ROUTES[registration.target]);
      return (
        variant === 'track-journal-undo' && isTrackDocumentControl(registration.target, row, trace)
      );
    case 'timeline-command':
      return variant === TIMELINE_TOOLBAR_VARIANT
        ? isTimelineToolbarControl(registration.target, row, trace)
        : isClipContextLeaf(row, trace, registration.target);
    case 'workspace-preset':
      return (
        row.path === 'apps/editor-web/src/WorkspaceSwitcher.tsx' &&
        row.iterators?.includes('WORKSPACE_PRESETS.map') === true &&
        row.tag === 'button' &&
        trace.handler === 'onClick' &&
        trace.role === 'menuitemradio' &&
        trace.workspacePresetLabel === registration.label
      );
    case 'menu-group':
      return trace.menu === registration.label && trace.menuRole === 'trigger';
    case 'menu':
      return (
        trace.menu === menuName && trace.menuRole === 'item' && trace.name === registration.label
      );
    case 'feature':
      return `${trace.hub}/${trace.feature}` === registration.target && trace.role === 'tab';
    case 'panel':
      return (
        ['View', 'Window'].includes(trace.menu) &&
        trace.menuRole === 'item' &&
        (trace.name === registration.label || trace.name === `Focus ${registration.label}`)
      );
    case 'transition':
      return (
        trace.libraryId === registration.target &&
        (variant === 'favorite-round-trip'
          ? new Set([`Favorite ${registration.label}`, `Unfavorite ${registration.label}`]).has(
              trace.name,
            )
          : trace.name === `Apply ${registration.label}`)
      );
    case 'text-template':
      return trace.name === `Add ${registration.label}`;
    case 'shortcut':
      return (
        variant === 'change-and-reset-binding' &&
        [`Change ${registration.label} shortcut`, `Reset ${registration.label} shortcut`].includes(
          trace.name,
        )
      );
    default:
      return false;
  }
}
