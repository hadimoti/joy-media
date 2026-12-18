import { useEffect, useId, useRef, useState } from 'react';
import { APP_MENU_GROUPS, type AppMenuActionId, type AppMenuItem } from './app-menu.js';
import { PANEL_INTENT_LABELS } from './panel-metadata.js';
import { usePopupManager } from './popup-manager.js';
import { appMenuPopupId } from './popup-ids.js';
import {
  agentTargetIdentity,
  useAgentPresenceSnapshot,
  type JoyAgentTarget,
} from './agent-presence.js';
import { panelLabel } from './panel-tab-icons.js';
import { horizontalMenuStep } from './shell-direction.js';

// An action that deliberately focused its destination can retain that focus on dismissal.
export type AppMenuActionResult = void | 'preserve-focus';

export interface AppMenuBarProps {
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly hasSelection: boolean;
  /** True when the selected clip is a video clip, the only kind with a Speed tab. */
  readonly supportsSpeed: boolean;
  readonly exporting: boolean;
  readonly followedAgentRunId?: string | undefined;
  readonly onAction: (id: AppMenuActionId) => AppMenuActionResult;
  readonly onToggleFollowAgentTarget: () => void;
  readonly onClearFollowAgentTarget: (runId: string) => void;
  readonly onShowAgentTarget?: (target: JoyAgentTarget, automatic?: boolean) => void;
  readonly onStopAgentRun?: (runId: string) => void;
}

export type MenuRuleState = Pick<
  AppMenuBarProps,
  'canUndo' | 'canRedo' | 'hasSelection' | 'supportsSpeed' | 'exporting'
>;

/** Whether a menu item is greyed out right now. The command palette uses the same rule. */
export function itemDisabled(item: AppMenuItem, props: MenuRuleState): boolean {
  if (item.disabled === true) return true;
  switch (item.id) {
    case 'edit.undo':
      return !props.canUndo;
    case 'edit.redo':
      return !props.canRedo;
    case 'clip.copy':
    case 'clip.cut':
    case 'clip.delete':
    case 'clip.duplicate':
    case 'clip.split':
      return !props.hasSelection;
    case 'clip.speed':
      return !props.hasSelection || !props.supportsSpeed;
    case 'file.export':
      return props.exporting;
    default:
      return false;
  }
}

export function AppMenuBar(props: AppMenuBarProps) {
  const {
    onAction,
    onShowAgentTarget,
    onStopAgentRun,
    followedAgentRunId,
    onToggleFollowAgentTarget,
    onClearFollowAgentTarget,
  } = props;
  const activity = useAgentPresenceSnapshot();
  // Presence overlay settles a failed run back to `idle` after ~430ms so the
  // floating avatar can hide, while the Joy Code menu must keep `View error ·`
  // actionable until the user inspects it, starts another run, or switches projects.
  const [lastFailedActivity, setLastFailedActivity] = useState<
    | {
        readonly runId: string;
        readonly projectId: string | undefined;
        readonly target: JoyAgentTarget | undefined;
      }
    | undefined
  >(undefined);
  useEffect(() => {
    if (activity.status === 'failed' && activity.runId !== undefined) {
      const origin =
        activity.targets.find((entry) => entry.panelId !== 'agent') ??
        activity.targets[0] ??
        activity.terminalTarget;
      setLastFailedActivity({
        runId: activity.runId,
        projectId: activity.projectId,
        target: origin,
      });
      return;
    }
    if (
      activity.status === 'active' ||
      activity.status === 'completed' ||
      activity.status === 'cancelled'
    ) {
      setLastFailedActivity(undefined);
      return;
    }
    setLastFailedActivity((current) =>
      current !== undefined && current.projectId !== activity.projectId ? undefined : current,
    );
  }, [activity]);
  const retainedFailed =
    activity.status === 'idle' &&
    lastFailedActivity !== undefined &&
    lastFailedActivity.projectId === activity.projectId
      ? lastFailedActivity
      : undefined;
  const effectiveFailed = activity.status === 'failed' || retainedFailed !== undefined;
  const showTargetRef = useRef(onShowAgentTarget);
  const targetRef = useRef<JoyAgentTarget | undefined>(undefined);
  showTargetRef.current = onShowAgentTarget;
  const target =
    activity.targets.find((entry) => entry.panelId !== 'agent') ??
    activity.targets[0] ??
    activity.terminalTarget ??
    retainedFailed?.target;
  const terminal =
    activity.status === 'completed' ||
    activity.status === 'failed' ||
    activity.status === 'cancelled';
  const followAgentTarget =
    followedAgentRunId !== undefined && activity.runId === followedAgentRunId && !terminal;
  const phase =
    activity.phase === 'awaiting-approval'
      ? 'Needs approval'
      : activity.phase === 'idle'
        ? 'Idle'
        : activity.phase[0]!.toUpperCase() + activity.phase.slice(1).replaceAll('-', ' ');
  const targetText =
    target === undefined
      ? 'JOY workspace'
      : target.sectionId === undefined
        ? panelLabel(target.panelId)
        : `${panelLabel(target.panelId)} · ${target.sectionId}`;
  const targetKey = agentTargetIdentity(target);
  targetRef.current = target;
  const { openId, open, toggle, close, registerRoot } = usePopupManager();
  const menuRefs = useRef(new Map<string, HTMLUListElement>());
  const triggerRefs = useRef(new Map<string, HTMLButtonElement>());
  const joyCodePreviousInput = useRef<HTMLTextAreaElement | null>(null);
  // The menu a hover just opened. The click that follows on the same title keeps it open instead of closing it.
  const openedByHover = useRef<string | null>(null);
  const baseId = useId();
  useEffect(() => {
    const currentTarget = targetRef.current;
    if (!followAgentTarget || currentTarget === undefined) return;
    showTargetRef.current?.(currentTarget, true);
  }, [followAgentTarget, targetKey]);
  useEffect(() => {
    if (followedAgentRunId !== undefined && !followAgentTarget) {
      onClearFollowAgentTarget(followedAgentRunId);
    }
  }, [followAgentTarget, followedAgentRunId, onClearFollowAgentTarget]);
  // Which menu-bar group is open, if any. Outside click and Escape are handled by the manager.
  const openGroupId =
    APP_MENU_GROUPS.find((group) => appMenuPopupId(group.id) === openId)?.id ?? null;

  useEffect(() => {
    if (openGroupId === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey
      )
        return;
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const menu = menuRefs.current.get(openGroupId);
      if (menu === undefined || !(event.target instanceof Node) || !menu.contains(event.target))
        return;
      const buttons = [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
      if (buttons.length === 0) return;
      event.preventDefault();
      const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? buttons.length - 1
            : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    const focusTimer = window.setTimeout(() => {
      const firstEnabled = menuRefs.current
        .get(openGroupId)
        ?.querySelector<HTMLButtonElement>('button:not(:disabled)');
      // A menu can contain only disabled commands. Keep the menubar keyboard
      // entry alive on the owning trigger rather than falling back to body.
      (firstEnabled ?? triggerRefs.current.get(openGroupId))?.focus();
    }, 0);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [openGroupId]);

  return (
    <nav
      className="app-menubar"
      aria-label="Application menu"
      dir="ltr"
      onKeyDown={(event) => {
        if (
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          event.ctrlKey ||
          event.altKey ||
          event.metaKey ||
          event.shiftKey
        )
          return;
        const step = horizontalMenuStep(event.key, 'ltr');
        if (step === 0 || !(event.target instanceof Element)) return;
        const trigger = event.target.closest<HTMLButtonElement>('.app-menu-trigger');
        const currentId =
          trigger === null
            ? openGroupId
            : APP_MENU_GROUPS.find((group) => triggerRefs.current.get(group.id) === trigger)?.id;
        const index = APP_MENU_GROUPS.findIndex((group) => group.id === currentId);
        if (index < 0) return;
        const next =
          APP_MENU_GROUPS[(index + step + APP_MENU_GROUPS.length) % APP_MENU_GROUPS.length]!;
        const nextTrigger = triggerRefs.current.get(next.id);
        if (!nextTrigger) return;
        event.preventDefault();
        event.stopPropagation();
        openedByHover.current = null;
        // Keyboard entry must never inherit a textarea captured by a previous pointer gesture.
        joyCodePreviousInput.current = null;
        // Keep focus on the next trigger immediately while the old item's
        // subtree unmounts. The menu effect can then focus an enabled item.
        nextTrigger.focus();
        if (openGroupId !== null) open(appMenuPopupId(next.id), nextTrigger);
      }}
    >
      {APP_MENU_GROUPS.map((group) => {
        const popupId = appMenuPopupId(group.id);
        const menuId = `${baseId}-${group.id}`;
        const isOpen = openGroupId === group.id;
        const items = group.items;
        return (
          <div key={group.id} className="app-menu" ref={registerRoot(popupId)}>
            <button
              type="button"
              className="app-menu-trigger"
              ref={(element) => {
                if (element === null) triggerRefs.current.delete(group.id);
                else triggerRefs.current.set(group.id, element);
              }}
              aria-describedby={group.id === 'agent' ? `${menuId}-activity` : undefined}
              aria-haspopup="menu"
              aria-expanded={isOpen}
              aria-controls={menuId}
              onPointerDown={
                group.id === 'agent'
                  ? () => {
                      const active = document.activeElement;
                      joyCodePreviousInput.current =
                        active instanceof HTMLTextAreaElement ? active : null;
                    }
                  : undefined
              }
              onClick={(event) => {
                if (openedByHover.current === popupId) {
                  openedByHover.current = null;
                  return;
                }
                if (group.id === 'agent' && event.detail === 0) joyCodePreviousInput.current = null;
                toggle(popupId, event.currentTarget);
              }}
              onMouseEnter={(event) => {
                if (openGroupId !== null && openGroupId !== group.id) {
                  if (group.id === 'agent') joyCodePreviousInput.current = null;
                  openedByHover.current = popupId;
                  open(popupId, event.currentTarget);
                }
              }}
              onMouseLeave={() => {
                if (openedByHover.current === popupId) openedByHover.current = null;
              }}
            >
              {group.label}
              {group.id === 'agent' && (
                <span
                  className={`app-menu-activity-mark is-${activity.status} is-${activity.phase}`}
                  aria-hidden="true"
                />
              )}
            </button>
            {group.id === 'agent' && (
              <span id={`${menuId}-activity`} className="sr-only" role="status">
                {activity.phase === 'awaiting-approval' ? 'Approval required' : phase}
              </span>
            )}
            {isOpen && (
              <ul
                className="app-menu-dropdown"
                role="menu"
                id={menuId}
                ref={(element) => {
                  if (element === null) menuRefs.current.delete(group.id);
                  else menuRefs.current.set(group.id, element);
                }}
              >
                {items.map((item, index) => {
                  const disabled =
                    item.id === 'agent.active'
                      ? activity.phase !== 'awaiting-approval' && !effectiveFailed
                      : item.id === 'agent.showTarget'
                        ? target === undefined
                        : item.id === 'agent.follow'
                          ? activity.runId === undefined || terminal
                          : item.id === 'agent.stop'
                            ? activity.runId === undefined || terminal
                            : itemDisabled(item, props);
                  const showSeparator = item.separatorAfter === true && index < items.length - 1;
                  const previous = items[index - 1];
                  const sectionHeading =
                    item.section !== undefined && item.section !== previous?.section
                      ? PANEL_INTENT_LABELS[item.section]
                      : undefined;
                  return (
                    <li key={item.id} role="none">
                      {sectionHeading !== undefined && (
                        <h4 className="app-menu-section-heading">{sectionHeading}</h4>
                      )}
                      <button
                        type="button"
                        role={item.id === 'agent.follow' ? 'menuitemcheckbox' : 'menuitem'}
                        className="app-menu-item"
                        disabled={disabled}
                        aria-checked={item.id === 'agent.follow' ? followAgentTarget : undefined}
                        onClick={() => {
                          if (disabled) return;
                          let actionResult: AppMenuActionResult = undefined;
                          if (item.id === 'agent.showTarget' && target !== undefined)
                            onShowAgentTarget?.(target);
                          else if (item.id === 'agent.follow') onToggleFollowAgentTarget();
                          else if (item.id === 'agent.stop' && activity.runId !== undefined)
                            onStopAgentRun?.(activity.runId);
                          else if (item.id === 'agent.active') {
                            const origin =
                              activity.targets.find((entry) => entry.panelId === 'agent') ??
                              activity.terminalTarget ??
                              retainedFailed?.target;
                            if (retainedFailed !== undefined) setLastFailedActivity(undefined);
                            if (onShowAgentTarget === undefined)
                              actionResult = onAction('agent.open');
                            else
                              onShowAgentTarget({
                                panelId: 'agent',
                                capability:
                                  origin?.panelId === 'agent'
                                    ? (origin.capability ?? 'edit')
                                    : 'edit',
                              });
                          } else actionResult = onAction(item.id);
                          close(popupId, { restoreFocus: actionResult !== 'preserve-focus' });
                          if (item.id === 'agent.follow') {
                            const previousInput = joyCodePreviousInput.current;
                            joyCodePreviousInput.current = null;
                            if (previousInput?.isConnected)
                              previousInput.focus({ preventScroll: true });
                          }
                        }}
                      >
                        <span className="app-menu-item-label">
                          {item.id === 'agent.active'
                            ? effectiveFailed
                              ? `View error · ${targetText}`
                              : `${phase} · ${targetText}${activity.progress === undefined ? '' : ` · ${activity.progress.current} of ${activity.progress.total}`}`
                            : item.label}
                        </span>
                        {item.id === 'agent.follow' && (
                          <span aria-hidden="true">{followAgentTarget ? '✓' : ''}</span>
                        )}
                        {item.shortcut !== undefined && (
                          <kbd className="app-menu-item-shortcut">{item.shortcut}</kbd>
                        )}
                      </button>
                      {showSeparator && <hr className="app-menu-separator" aria-hidden="true" />}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })}
    </nav>
  );
}
