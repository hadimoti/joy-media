export interface ShortcutReferenceRow {
  readonly keys: string;
  readonly action: string;
}

export interface ShortcutReferenceGroup {
  readonly title: 'Playback' | 'Editing' | 'View';
  readonly rows: readonly ShortcutReferenceRow[];
}

/** What the Keyboard Shortcuts dialog lists, in three groups. */
export const SHORTCUT_REFERENCE: readonly ShortcutReferenceGroup[] = [
  {
    title: 'Playback',
    rows: [
      { keys: 'Space', action: 'Toggle playback' },
      { keys: '← / →', action: 'Step back / forward 1s' },
      { keys: 'Shift+← / Shift+→', action: 'Fine step 100ms' },
      { keys: 'Home / End', action: 'Go to start / end' },
      { keys: ', / .', action: 'Step back / forward one frame' },
      { keys: '← / → (Monitor)', action: 'Step one frame when the Monitor has focus' },
      {
        keys: 'J / K / L',
        action: 'Reverse / stop / forward; press J or L again to go faster (up to 8x)',
      },
      { keys: 'I / O', action: 'Set in point / out point' },
      { keys: 'Shift+X', action: 'Clear in and out points' },
      { keys: '/', action: 'Play in to out' },
      { keys: '\\', action: 'Loop on or off' },
    ],
  },
  {
    title: 'Editing',
    rows: [
      { keys: 'Ctrl+Z', action: 'Undo' },
      { keys: 'Ctrl+Y', action: 'Redo' },
      { keys: 'Ctrl+C', action: 'Copy selected clips' },
      { keys: 'Ctrl+X', action: 'Cut selected clips' },
      { keys: 'Ctrl+V', action: 'Paste clips at playhead' },
      { keys: 'Ctrl+D', action: 'Duplicate the selected clips' },
      { keys: 'Delete / Backspace', action: 'Delete selected clip or marker' },
      { keys: 'S', action: 'Split clip at playhead' },
      { keys: 'N', action: 'Toggle timeline snapping' },
      { keys: 'V / B / R', action: 'Select / Split / Rate Stretch tool (Timeline)' },
      { keys: 'M', action: 'Add a marker at the playhead (Timeline)' },
      { keys: 'T / A', action: 'Add a visual / audio track (Timeline)' },
      { keys: '= / -', action: 'Zoom the Timeline in / out' },
      { keys: 'Shift+Z', action: 'Fit the Timeline to its width' },
      { keys: 'Shift+F', action: 'Freeze frame at the playhead (Timeline)' },
      { keys: 'Shift+R', action: 'Reverse the selected clip (Timeline)' },
      { keys: 'Shift+Delete', action: 'Ripple delete the selected clip (Timeline)' },
      { keys: 'Ctrl+I', action: 'Import media (Timeline)' },
      {
        keys: 'Tab / Shift+Tab (Monitor picture)',
        action: 'Select the next / previous element; past the last or first, focus leaves',
      },
      { keys: '← ↑ → ↓ (Monitor picture)', action: 'Move the selected element 1 pixel' },
      { keys: 'Shift+← ↑ → ↓ (Monitor picture)', action: 'Move the selected element 10 pixels' },
      {
        keys: 'Alt+← ↑ → ↓ (Monitor picture)',
        action: 'Scale the selected element 1% (Shift: 10%); Up and Right grow it',
      },
      {
        keys: '[ / ] (Monitor picture)',
        action: 'Rotate the selected element 1 degree (with Shift: 15 degrees)',
      },
      { keys: 'Esc (Monitor picture)', action: 'Leave the Monitor picture' },
    ],
  },
  {
    title: 'View',
    rows: [
      { keys: 'Ctrl+K', action: 'Command palette' },
      { keys: 'F', action: 'Full-screen preview (Esc leaves)' },
      { keys: '?', action: 'Toggle this panel' },
    ],
  },
];
