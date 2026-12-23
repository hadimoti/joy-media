/**
 * TL-01 timeline control inventory for live QA.
 *
 * Inventory only: each row names one visible or conditional control on the
 * timeline surfaces (TimelinePanel toolbar and drawers, track list runways,
 * track rows, track color menu, track header context menu, TimelineGapSlot,
 * marker row, clip row). No driver is implemented here; a later slice adds
 * executable drivers by `id`.
 *
 * Row shape: { id, label, scope, prerequisite, expected, evidence }, all strings.
 *   - `label` is the accessible name as rendered. `<track code>`, `<track name>`,
 *     `<track label>`, `<clip label>`, `<missing media>`, `<marker label>`,
 *     `<duration>`, `<start>` and `<end>` are placeholders for runtime values.
 *   - `scope` is the surface a control belongs to: `toolbar.*`,
 *     `track-list.*` or `track-row.*` (inside one track row).
 */

function row(id, label, scope, prerequisite, expected, evidence) {
  return Object.freeze({ id, label, scope, prerequisite, expected, evidence });
}

const PANEL = 'apps/editor-web/src/TimelinePanel.tsx';
const GAP_SLOT = 'apps/editor-web/src/TimelineGapSlot.tsx';
const VISIBILITY = 'apps/editor-web/src/TimelineTrackVisibilityButton.tsx';
const COLOR_MENU = 'apps/editor-web/src/TimelineTrackColorMenu.tsx';
const COMMANDS = 'apps/editor-web/src/commands/timeline-commands.tsx';

export const timelineControlCases = Object.freeze([
  // Conditional compound navigation
  row(
    'toolbar.back-to-parent',
    'Back to parent timeline',
    'toolbar.navigation',
    'Compound (merged) timeline view is open (isCompoundView && !onActiveCompositionChange).',
    'Leaves the merged view and returns to the parent timeline.',
    `${PANEL}:5370-5382`,
  ),

  // Add track drawer
  row(
    'toolbar.add-track',
    'Add track',
    'toolbar.add',
    'Always rendered in the toolbar.',
    'Opens the Add empty track menu (aria-haspopup=menu); aria-expanded mirrors the open state.',
    `${PANEL}:5389-5399`,
  ),
  row(
    'toolbar.add-empty-track-menu',
    'Add empty track',
    'toolbar.add',
    'Add track drawer is open (role=menu).',
    'Menu container listing Add video track and Add audio track choices.',
    `${PANEL}:5400-5429`,
  ),
  row(
    'toolbar.add-video-track',
    'Add video track',
    'toolbar.add',
    'Add empty track drawer is open.',
    'Adds an empty visual track. T shortcut.',
    `${PANEL}:5402-5414`,
  ),
  row(
    'toolbar.add-audio-track',
    'Add audio track',
    'toolbar.add',
    'Add empty track drawer is open.',
    'Adds an empty audio track. A shortcut.',
    `${PANEL}:5415-5427`,
  ),

  // Cursor mode drawer
  row(
    'toolbar.select-tool',
    'Select tool',
    'toolbar.tools',
    'Cursor mode is Select (splitToolActive is false).',
    'Opens the Cursor mode menu; aria-pressed reflects active Select/Split cursor mode. V shortcut.',
    `${PANEL}:5433-5451`,
  ),
  row(
    'toolbar.split-tool',
    'Split tool',
    'toolbar.tools',
    'Cursor mode is Split (splitToolActive is true).',
    'Opens the Cursor mode menu while Split mode is active. B shortcut.',
    `${PANEL}:5433-5451`,
  ),
  row(
    'toolbar.cursor-mode-menu',
    'Cursor mode',
    'toolbar.tools',
    'Cursor mode drawer is open (role=menu).',
    'Menu container listing Select and Split cursor modes.',
    `${PANEL}:5452-5487`,
  ),
  row(
    'toolbar.cursor-mode-select',
    'Select',
    'toolbar.tools',
    'Cursor mode drawer is open (menuitemradio).',
    'Activates the Select cursor mode (V) and clears edit tools.',
    `${PANEL}:5454-5469`,
  ),
  row(
    'toolbar.cursor-mode-split',
    'Split',
    'toolbar.tools',
    'Cursor mode drawer is open (menuitemradio).',
    'Activates the Split cursor mode (B) and clears edit tools.',
    `${PANEL}:5470-5485`,
  ),

  // Marker & edit tools
  row(
    'toolbar.add-marker',
    'Add marker at playhead',
    'toolbar.add',
    'onAddMarker is wired for this timeline (conditional).',
    'Adds a marker at the playhead with the next marker label. M shortcut.',
    `${PANEL}:5494-5504`,
  ),
  row(
    'toolbar.ripple-edit-tool',
    'Ripple edit tool',
    'toolbar.tools',
    'Always rendered in the toolbar.',
    'Toggles ripple edit mode (aria-pressed mirrors editTool === "ripple").',
    `${PANEL}:5522-5531`,
  ),
  row(
    'toolbar.slip-edit-tool',
    'Slip edit tool',
    'toolbar.tools',
    'Always rendered in the toolbar.',
    'Toggles slip edit mode (aria-pressed mirrors editTool === "slip").',
    `${PANEL}:5532-5541`,
  ),
  row(
    'toolbar.rate-stretch-tool',
    'Rate Stretch tool',
    'toolbar.tools',
    'Always rendered in the toolbar.',
    'Toggles Rate Stretch mode (aria-pressed mirrors editTool === "rate-stretch"). R shortcut.',
    `${PANEL}:5542-5551`,
  ),

  // Edit actions
  row(
    'toolbar.paste-clip',
    'Paste clip',
    'toolbar.edit',
    'Clipboard holds a clip and the paste target is valid (canPaste). Otherwise disabled.',
    'Pastes the clipboard clip at the playhead. Ctrl+V shortcut.',
    `${PANEL}:5557-5565`,
  ),
  row(
    'toolbar.ripple-delete-clip',
    'Ripple delete',
    'toolbar.edit',
    'A clip is selected, its track is unlocked and no marker is selected. Shown in place of Remove marker when no marker is selected.',
    'Ripple-deletes the selected clip (clip removal, not marker removal). Delete shortcut.',
    `${PANEL}:5566-5581`,
  ),
  row(
    'toolbar.remove-marker',
    'Remove marker',
    'toolbar.edit',
    'A marker is selected. Same button as Ripple delete; the label switches when a marker is selected.',
    'Removes the selected marker only (marker removal, not clip removal). Delete shortcut.',
    `${PANEL}:5566-5581`,
  ),
  row(
    'toolbar.split-at-playhead',
    'Split at playhead',
    'toolbar.edit',
    'Playhead is inside a clip on an unlocked track.',
    'Splits the clip under the playhead once, like the S shortcut; disabled when no eligible clip, on a locked track, or at a clip edge.',
    `Present: aria-label "Split at playhead" at ${PANEL}:5585; S shortcut at apps/editor-web/src/shortcut-reference.ts:42; clip context menu at ${COMMANDS}.`,
  ),
  row(
    'toolbar.subject-masking',
    'Subject masking',
    'toolbar.edit',
    'A video clip is selected. Otherwise disabled.',
    'Opens the Subject masking workflow for the selected video clip.',
    `${PANEL}:5595-5610`,
  ),
  row(
    'toolbar.crop',
    'Crop',
    'toolbar.edit',
    'Monitor crop is available for the selected picture or crop mode is active.',
    'Toggles interactive Monitor crop mode (aria-pressed mirrors cropMode).',
    `${PANEL}:5611-5623`,
  ),
  row(
    'toolbar.undo',
    'Undo',
    'toolbar.edit',
    'canUndo is true and onUndo is wired. Otherwise disabled.',
    'Undoes the latest edit. Ctrl+Z shortcut.',
    `${PANEL}:5625-5634`,
  ),
  row(
    'toolbar.redo',
    'Redo',
    'toolbar.edit',
    'canRedo is true and onRedo is wired. Otherwise disabled.',
    'Redoes the latest undone edit. Ctrl+Shift+Z / Ctrl+Y shortcut.',
    `${PANEL}:5635-5644`,
  ),

  // Track height density drawer
  row(
    'toolbar.track-height',
    'Timeline track height',
    'toolbar.view',
    'Always rendered in the toolbar.',
    'Opens the Timeline track height options menu (aria-haspopup=menu).',
    `${PANEL}:5647-5690`,
  ),
  row(
    'toolbar.track-height-menu',
    'Timeline track height options',
    'toolbar.view',
    'Track height drawer is open (role=menu).',
    'Menu container listing Large and Small track height options.',
    `${PANEL}:5691-5751`,
  ),
  row(
    'toolbar.track-height-large',
    'Large',
    'toolbar.view',
    'Track height drawer is open (menuitemradio).',
    'Sets timeline track density to large (full previews).',
    `${PANEL}:5697-5722`,
  ),
  row(
    'toolbar.track-height-small',
    'Small',
    'toolbar.view',
    'Track height drawer is open (menuitemradio).',
    'Sets timeline track density to small (50% height, previews off).',
    `${PANEL}:5723-5749`,
  ),

  // Snapping
  row(
    'toolbar.snapping-enabled',
    'Snapping enabled',
    'toolbar.tools',
    'Snapping is on (aria-pressed=true).',
    'Click turns snapping off; the label changes to Snapping disabled. N shortcut.',
    `${PANEL}:5756-5765`,
  ),
  row(
    'toolbar.snapping-disabled',
    'Snapping disabled',
    'toolbar.tools',
    'Snapping is off (aria-pressed=false).',
    'Click turns snapping on; the label changes to Snapping enabled. N shortcut.',
    `${PANEL}:5756-5765`,
  ),

  // Zoom
  row(
    'toolbar.zoom-out',
    'Zoom out',
    'toolbar.zoom',
    'Always rendered.',
    'Divides pixels-per-second by 1.25. - shortcut.',
    `${PANEL}:5771-5779`,
  ),
  row(
    'toolbar.timeline-zoom',
    'Timeline zoom',
    'toolbar.zoom',
    'Always rendered.',
    'Range slider (role=slider) that sets pixels-per-second directly.',
    `${PANEL}:5780-5789`,
  ),
  row(
    'toolbar.zoom-in',
    'Zoom in',
    'toolbar.zoom',
    'Always rendered.',
    'Multiplies pixels-per-second by 1.25. = shortcut.',
    `${PANEL}:5790-5798`,
  ),
  row(
    'toolbar.fit-width',
    'Fit timeline to width',
    'toolbar.zoom',
    'Always rendered.',
    'Fits the timeline to width; aria-pressed mirrors autoFit. Shift+Z shortcut.',
    `${PANEL}:5799-5808`,
  ),

  // Drawers
  row(
    'toolbar.curves',
    'Curves',
    'toolbar.drawers',
    'Always rendered in the toolbar.',
    'Toggles the Properties and Curves drawer; aria-expanded mirrors curvesDrawerOpen.',
    `${PANEL}:5818-5828`,
  ),
  row(
    'toolbar.captions',
    'Captions',
    'toolbar.drawers',
    'Always rendered in the toolbar.',
    'Toggles the Captions drawer; aria-expanded mirrors ccDrawerOpen.',
    `${PANEL}:5829-5839`,
  ),
  row(
    'toolbar.data-lanes',
    'Data Lanes',
    'toolbar.data-lanes',
    'Data lanes are available (dataLanes defined). Accessible name is the visible text plus the item count.',
    'Toggles the data-lanes panel; aria-expanded mirrors the open state.',
    `${PANEL}:5841-5856`,
  ),

  // Runways (conditional)
  row(
    'track-list.runway-visual',
    'Visual runway. Open media library to add a layer.',
    'track-list.runway',
    'No visible, unlocked visual track exists (visualRunwayNeeded).',
    'Opens the media library (Enter or Space, or click) to add a visual layer.',
    `${PANEL}:1458-1470`,
  ),
  row(
    'track-list.runway-audio',
    'Audio runway. Open media library to add a layer.',
    'track-list.runway',
    'No visible, unlocked audio track exists (audioRunwayNeeded).',
    'Opens the media library (Enter or Space, or click) to add an audio layer.',
    `${PANEL}:1458-1470`,
  ),

  // Track row header controls (one set per track; <track code> is V1, A1, etc.)
  row(
    'track-row.change-label-color',
    'Change label color for <track name>',
    'track-row.header',
    'Track row is rendered. Unnamed tracks use their track code.',
    'Opens the track color menu (aria-haspopup=menu); aria-expanded mirrors the open state.',
    `${PANEL}:6123-6143`,
  ),
  row(
    'track-row.lock',
    'Lock <track code>',
    'track-row.header',
    'Track is unlocked (aria-pressed=false).',
    'Locks the track. aria-pressed=true afterwards; label switches to Unlock <track code>.',
    `${PANEL}:6144-6153`,
  ),
  row(
    'track-row.unlock',
    'Unlock <track code>',
    'track-row.header',
    'Track is locked (aria-pressed=true).',
    'Unlocks the track. aria-pressed=false afterwards; label switches to Lock <track code>.',
    `${PANEL}:6144-6153`,
  ),
  row(
    'track-row.hide',
    'Hide <track code>',
    'track-row.header',
    'Track is visible (eye button shows the open eye).',
    'Hides the track. Uses TimelineTrackVisibilityButton; aria-pressed mirrors visible.',
    `${VISIBILITY}:4-24 and ${PANEL}:6154-6158`,
  ),
  row(
    'track-row.show',
    'Show <track code>',
    'track-row.header',
    'Track is hidden (eye button shows the crossed-out eye).',
    'Shows the track. Uses TimelineTrackVisibilityButton; aria-pressed mirrors visible.',
    `${VISIBILITY}:4-24 and ${PANEL}:6154-6158`,
  ),
  row(
    'track-row.mute',
    'Mute <track code>',
    'track-row.header',
    'Track is not muted (aria-pressed=false).',
    'Mutes the track. aria-pressed=true afterwards; label switches to Unmute <track code>.',
    `${PANEL}:6159-6168`,
  ),
  row(
    'track-row.unmute',
    'Unmute <track code>',
    'track-row.header',
    'Track is muted (aria-pressed=true).',
    'Unmutes the track. aria-pressed=false afterwards; label switches to Mute <track code>.',
    `${PANEL}:6159-6168`,
  ),
  row(
    'track-row.solo',
    'Solo <track code>',
    'track-row.header',
    'Track is not soloed (aria-pressed=false).',
    'Solos the track. aria-pressed=true afterwards; label switches to Unsolo <track code>.',
    `${PANEL}:6169-6178`,
  ),
  row(
    'track-row.unsolo',
    'Unsolo <track code>',
    'track-row.header',
    'Track is soloed (aria-pressed=true).',
    'Unsolos the track. aria-pressed=false afterwards; label switches to Solo <track code>.',
    `${PANEL}:6169-6178`,
  ),

  // Track color menu (conditional, opened from the color button)
  row(
    'track-row.color-menu',
    'Track color',
    'track-row.color-menu',
    'Track color menu is open for one track (role=menu).',
    'Menu container for the color choices. Closes on outside pointer or Escape.',
    `${COLOR_MENU}:70 and ${PANEL}:6179-6200`,
  ),
  row(
    'track-row.color-default',
    'Default',
    'track-row.color-menu',
    'Track color menu is open.',
    'Clears the track label color (menuitemradio). aria-checked reflects the current color.',
    `${COLOR_MENU}:5-16 and 73-90`,
  ),
  row(
    'track-row.color-violet',
    'Violet',
    'track-row.color-menu',
    'Track color menu is open.',
    'Sets the track label color to violet (menuitemradio).',
    `${COLOR_MENU}:5-27`,
  ),
  row(
    'track-row.color-iris',
    'Iris',
    'track-row.color-menu',
    'Track color menu is open.',
    'Sets the track label color to iris (menuitemradio).',
    `${COLOR_MENU}:5-27`,
  ),
  row(
    'track-row.color-caribbean',
    'Caribbean',
    'track-row.color-menu',
    'Track color menu is open.',
    'Sets the track label color to caribbean (menuitemradio).',
    `${COLOR_MENU}:5-27`,
  ),
  row(
    'track-row.color-lavender',
    'Lavender',
    'track-row.color-menu',
    'Track color menu is open.',
    'Sets the track label color to lavender (menuitemradio).',
    `${COLOR_MENU}:5-27`,
  ),
  row(
    'track-row.color-cerulean',
    'Cerulean',
    'track-row.color-menu',
    'Track color menu is open.',
    'Sets the track label color to cerulean (menuitemradio).',
    `${COLOR_MENU}:5-27`,
  ),
  row(
    'track-row.color-forest',
    'Forest',
    'track-row.color-menu',
    'Track color menu is open.',
    'Sets the track label color to forest (menuitemradio).',
    `${COLOR_MENU}:5-27`,
  ),
  row(
    'track-row.color-rose',
    'Rose',
    'track-row.color-menu',
    'Track color menu is open.',
    'Sets the track label color to rose (menuitemradio).',
    `${COLOR_MENU}:5-27`,
  ),
  row(
    'track-row.color-mango',
    'Mango',
    'track-row.color-menu',
    'Track color menu is open.',
    'Sets the track label color to mango (menuitemradio).',
    `${COLOR_MENU}:5-27`,
  ),

  // Track header context menu (right-click on a track header; menu items, not buttons)
  row(
    'track-row.context-remove-track',
    'Remove Track',
    'track-row.header-context-menu',
    'Track is empty, the timeline has more than one track and the track is unlocked. Otherwise disabled.',
    'Removes the track (timeline.removeTrack).',
    `${COMMANDS} and ${PANEL}:6074-6099`,
  ),
  row(
    'track-row.context-hide-track',
    'Hide Track',
    'track-row.header-context-menu',
    'Track is visible.',
    'Hides the track from the context menu (same state as track-row.hide).',
    `${COMMANDS} and ${PANEL}:6074-6099`,
  ),
  row(
    'track-row.context-show-track',
    'Show Track',
    'track-row.header-context-menu',
    'Track is hidden.',
    'Shows the track from the context menu (same state as track-row.show).',
    `${COMMANDS} and ${PANEL}:6074-6099`,
  ),

  // Track lane (insertion)
  row(
    'track-row.insert-media',
    'Insert media on <track code> track',
    'track-row.lane',
    'Track row is rendered. Enter or Space always opens the media library. A click opens it only on an empty lane; a populated lane click seeks.',
    'Opens the media library to insert media on this track.',
    `${PANEL}:6203-6229`,
  ),

  // TimelineGapSlot (interactive empty span + context menu)
  row(
    'track-row.gap-slot',
    'Empty span in <track label>, <duration>, <start>–<end>',
    'track-row.gap',
    'Track has an empty gap interval between clips or before the first clip.',
    'Selects the gap interval (role=button); Delete/Backspace or right-click opens Ripple Delete Gap when unlocked.',
    `${GAP_SLOT}:105-121`,
  ),
  row(
    'track-row.gap-actions-menu',
    'Gap actions',
    'track-row.gap',
    'Gap context menu is open (right-click on a TimelineGapSlot).',
    'Menu container (role=menu) for gap actions.',
    `${GAP_SLOT}:122-139`,
  ),
  row(
    'track-row.gap-ripple-delete',
    'Ripple Delete Gap',
    'track-row.gap',
    'Gap context menu is open on an unlocked track with onRippleDeleteGap wired.',
    'Ripple-deletes the selected gap interval once.',
    `${GAP_SLOT}:129-137`,
  ),

  // Markers (track row index 0)
  row(
    'track-row.marker-select',
    '<marker label>. Delete to remove.',
    'track-row.marker',
    'At least one marker exists (rendered in the first track row).',
    'Selects the marker and seeks to it (aria-pressed mirrors selection). Right-click removes the marker. Delete shortcut removes it while selected.',
    `${PANEL}:6494-6512`,
  ),
  row(
    'track-row.marker-remove',
    'Remove <marker label>',
    'track-row.marker',
    'At least one marker exists.',
    'Removes this marker only (marker removal, not clip removal).',
    `${PANEL}:6513-6523`,
  ),

  // Clips (per clip in a track row)
  row(
    'track-row.clip-select',
    '<clip label>, <duration>, <start>–<end>',
    'track-row.clip',
    'At least one clip exists. Missing media adds ", media missing" to the name.',
    'Selects the clip (aria-pressed mirrors selection). Keyboard activation follows the clip role=button.',
    `${PANEL}:876-890`,
  ),
  row(
    'track-row.clip-trim-start',
    'Trim start of <clip label>',
    'track-row.clip',
    'Clip is not locked and Rate Stretch tool is inactive.',
    'Trims the clip start. Arrow keys nudge 0.1 s; Shift nudges 1 s.',
    `${PANEL}:1202-1220`,
  ),
  row(
    'track-row.clip-stretch-start',
    'Stretch start of <clip label>',
    'track-row.clip',
    'Clip is not locked and Rate Stretch tool is active on a rate-stretchable clip.',
    'Rate-stretches the clip start edge while keeping the opposite edge fixed.',
    `${PANEL}:1202-1220`,
  ),
  row(
    'track-row.clip-trim-end',
    'Trim end of <clip label>',
    'track-row.clip',
    'Clip is not locked and Rate Stretch tool is inactive.',
    'Trims the clip end. Arrow keys nudge 0.1 s; Shift nudges 1 s.',
    `${PANEL}:1245-1265`,
  ),
  row(
    'track-row.clip-stretch-end',
    'Stretch end of <clip label>',
    'track-row.clip',
    'Clip is not locked and Rate Stretch tool is active on a rate-stretchable clip.',
    'Rate-stretches the clip end edge while keeping the opposite edge fixed.',
    `${PANEL}:1245-1265`,
  ),
  row(
    'track-row.clip-relink-missing',
    'Relink <missing media>',
    'track-row.clip',
    'Clip references missing media and onRelinkMissing is wired.',
    'Opens the relink flow for the missing asset.',
    `${PANEL}:1400-1415`,
  ),
]);
