import { useState } from 'react';
import { SHORTCUT_REFERENCE } from './shortcut-reference.js';
import {
  CUSTOMIZABLE_SHORTCUTS,
  resetShortcut,
  shortcutConflict,
  shortcutFromEvent,
  type CustomAction,
  type ShortcutOverrides,
} from './custom-shortcuts.js';

export function ShortcutEditor({
  overrides,
  onChange,
}: {
  readonly overrides: ShortcutOverrides;
  readonly onChange: (next: ShortcutOverrides) => void;
}) {
  const [editing, setEditing] = useState<CustomAction | null>(null);
  const [message, setMessage] = useState('');
  return (
    <>
      <section className="shortcut-group" aria-label="Customize global shortcuts">
        <h3 className="shortcut-group-heading">Customize global shortcuts</h3>
        <p>
          Click a shortcut key, then press a Latin letter or number with Ctrl; Shift is available
          for letters. Escape cancels.
        </p>
        <p role="status" aria-live="polite">
          {message}
        </p>
        <button
          type="button"
          onClick={() => {
            onChange({});
            setEditing(null);
            setMessage('All shortcuts reset.');
          }}
        >
          Reset all
        </button>
        {CUSTOMIZABLE_SHORTCUTS.map(([id, label, defaultKeys]) => (
          <div className="shortcut-row" key={id}>
            <span className="shortcut-action">{label}</span>
            <span>
              <button
                type="button"
                className="shortcut-key-button"
                aria-label={`Change ${label} shortcut`}
                onClick={() => {
                  setEditing(id);
                  setMessage(`Press a new shortcut for ${label}.`);
                }}
                onKeyDown={(event) => {
                  if (editing !== id) return;
                  event.preventDefault();
                  event.stopPropagation();
                  if (event.key === 'Escape') {
                    setEditing(null);
                    setMessage('Change cancelled.');
                    return;
                  }
                  if (['Control', 'Meta', 'Shift', 'Alt'].includes(event.key)) return;
                  const binding = shortcutFromEvent(event);
                  const conflict = binding
                    ? shortcutConflict(id, binding, overrides)
                    : 'Use a letter or number, optionally with Ctrl and Shift.';
                  if (conflict) {
                    setMessage(conflict);
                    return;
                  }
                  if (binding) {
                    onChange({ ...overrides, [id]: binding });
                    setEditing(null);
                    setMessage(`${label} changed to ${binding}.`);
                  }
                }}
              >
                {editing === id ? 'Press keys…' : (overrides[id] ?? defaultKeys)}
              </button>{' '}
              <button
                type="button"
                aria-label={`Reset ${label} shortcut`}
                disabled={!overrides[id]}
                onClick={() => {
                  const next = resetShortcut(id, overrides);
                  if (!next) {
                    setMessage(`Reset conflicts with another shortcut. Reset that shortcut first.`);
                    return;
                  }
                  onChange(next);
                  setEditing(null);
                  setMessage(`${label} reset.`);
                }}
              >
                Reset
              </button>
            </span>
          </div>
        ))}
      </section>
      <h3 className="shortcut-group-heading">Default and scoped shortcut reference</h3>
      {SHORTCUT_REFERENCE.map((group) => (
        <section key={group.title} className="shortcut-group" aria-label={group.title}>
          <h3 className="shortcut-group-heading">{group.title}</h3>
          {group.rows.map(({ keys, action }) => (
            <div key={keys} className="shortcut-row">
              <span className="shortcut-action">{action}</span>
              <kbd className="shortcut-keys">{keys}</kbd>
            </div>
          ))}
        </section>
      ))}
    </>
  );
}
