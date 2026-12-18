import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import './designer-ui-polish.css';
import { ChevronDownIcon } from './icons.js';
import type { WorkspacePresetId } from './panel-metadata.js';
import { POPUP_PORTAL_ATTRIBUTE, POPUP_TRIGGER_ATTRIBUTE, usePopup } from './popup-manager.js';
import { POPUP_IDS } from './popup-ids.js';
import { WORKSPACE_PRESETS, workspacePresetLabel } from './workspace-presets.js';

export const EDITOR_WORKBENCHES = [
  { id: 'edit', label: 'Edit', panel: 'timeline' },
  { id: 'board', label: 'Linked Shot Board', panel: 'shot-board' },
  { id: 'grade', label: 'Grade', panel: 'color' },
  { id: 'screening', label: 'Screening', panel: 'monitor' },
] as const;
export type EditorWorkbench = (typeof EDITOR_WORKBENCHES)[number]['id'];

export function WorkspaceSwitcher({
  value,
  onChange,
  onReset,
  onOpenWorkbench,
}: {
  readonly value: WorkspacePresetId;
  readonly onChange: (value: WorkspacePresetId) => void;
  readonly onReset: () => void;
  readonly onOpenWorkbench?: (workbench: EditorWorkbench) => void;
}) {
  // Opening this menu closes any other header popup; outside click and Escape close it (OB-18).
  const popup = usePopup(POPUP_IDS.workspaceSwitcher);
  const open = popup.open;
  const optionRefs = useRef(new Map<WorkspacePresetId, HTMLButtonElement>());

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>();
  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const bounds = trigger.getBoundingClientRect();
      const width = Math.min(
        Math.max(240, menuRef.current?.offsetWidth ?? 0),
        Math.max(0, window.innerWidth - 16),
      );
      const below = Math.max(0, window.innerHeight - bounds.bottom - 12);
      const above = Math.max(0, bounds.top - 12);
      const placeAbove = below < 240 && above > below;
      setMenuStyle({
        position: 'fixed',
        boxSizing: 'border-box',
        minWidth: 0,
        width,
        left: Math.max(8, Math.min(bounds.right - width, window.innerWidth - width - 8)),
        right: 'auto',
        top: placeAbove ? 'auto' : bounds.bottom + 4,
        bottom: placeAbove ? window.innerHeight - bounds.top + 4 : 'auto',
        maxHeight: placeAbove ? above : below,
        overflowY: 'auto',
      });
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open]);
  useLayoutEffect(() => {
    if (open) optionRefs.current.get(value)?.focus();
  }, [open, value]);

  return (
    <div className="workspace-switcher" ref={popup.rootRef}>
      <button
        type="button"
        className="workspace-switcher-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Workspace preset"
        ref={triggerRef}
        {...{ [POPUP_TRIGGER_ATTRIBUTE]: POPUP_IDS.workspaceSwitcher }}
        onPointerDown={(event) => {
          if (document.querySelector('[data-monitor-draft-active]') !== null)
            event.preventDefault();
        }}
        onClick={(event) => {
          const draft = document.querySelector('[data-monitor-draft-active]');
          if (draft !== null) {
            document.querySelector<HTMLButtonElement>('[data-monitor-draft-save]')?.focus();
            return;
          }
          popup.toggle(event.currentTarget);
        }}
      >
        <span className="workspace-switcher-chevron" aria-hidden="true">
          <ChevronDownIcon />
        </span>
        <span className="workspace-switcher-label">{`Workspace: ${workspacePresetLabel(value)}`}</span>
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            className="workspace-switcher-menu"
            role="menu"
            aria-label="Workspace presets"
            style={menuStyle}
            {...{ [POPUP_PORTAL_ATTRIBUTE]: POPUP_IDS.workspaceSwitcher }}
            onKeyDown={(event) => {
              if (event.key === 'Tab') {
                // Return to the trigger before the browser's ordinary Tab traversal.
                popup.close();
                return;
              }
              if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
              const buttons = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
              );
              if (buttons.length === 0) return;
              event.preventDefault();
              event.stopPropagation();
              const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
              const next =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? buttons.length - 1
                    : current < 0
                      ? event.key === 'ArrowDown'
                        ? 0
                        : buttons.length - 1
                      : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) %
                        buttons.length;
              buttons[next]?.focus();
            }}
          >
            {WORKSPACE_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                role="menuitemradio"
                aria-checked={preset.id === value}
                ref={(element) => {
                  if (element === null) optionRefs.current.delete(preset.id);
                  else optionRefs.current.set(preset.id, element);
                }}
                onClick={() => {
                  onChange(preset.id);
                  popup.close();
                }}
              >
                <span>
                  <strong>{preset.label}</strong>
                  <small>{preset.description}</small>
                </span>
                {preset.id === value && <span aria-label="Current workspace">✓</span>}
              </button>
            ))}
            {onOpenWorkbench !== undefined && (
              <>
                <span className="workspace-switcher-section" role="presentation">
                  Workbenches · current edit
                </span>
                {EDITOR_WORKBENCHES.map((workbench) => (
                  <button
                    key={workbench.id}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      popup.close();
                      onOpenWorkbench(workbench.id);
                    }}
                  >
                    <span>
                      <strong>{workbench.label} workbench</strong>
                    </span>
                  </button>
                ))}
              </>
            )}
            <button
              type="button"
              role="menuitem"
              className="workspace-switcher-reset"
              onClick={() => {
                popup.close();
                onReset();
              }}
            >
              Reset Workspace
            </button>
          </div>,
          document.body,
        )}
    </div>
  );
}
