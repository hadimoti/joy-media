// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { AppMenuBar } from './AppMenuBar.js';
import { PopupProvider } from './popup-manager.js';
import { AgentPresenceProvider, createAgentPresenceStore } from './agent-presence.js';
import {
  horizontalMenuStep,
  normalizeShellDirectionPreference,
  resolveShellDirection,
} from './shell-direction.js';

describe('shell reading direction', () => {
  it.each(['fa-IR', 'ar-SA', 'he-IL', 'ur-PK', 'az-Arab', 'ks-Arab'])(
    'resolves RTL script locale %s',
    (locale) => {
      expect(resolveShellDirection('system', locale)).toBe('rtl');
    },
  );
  it.each(['en-US', 'az-Latn', 'az-AZ', 'fa-Latn', 'not a locale', ''])(
    'resolves LTR or invalid locale %s',
    (locale) => {
      expect(resolveShellDirection('system', locale)).toBe('ltr');
    },
  );
  it('honors an explicit override and normalizes old/invalid preferences', () => {
    expect(resolveShellDirection('ltr', 'fa-IR')).toBe('ltr');
    expect(resolveShellDirection('rtl', 'en-US')).toBe('rtl');
    for (const value of [undefined, null, 'auto', 'bad', false, {}])
      expect(normalizeShellDirectionPreference(value)).toBe('system');
    expect(normalizeShellDirectionPreference('rtl')).toBe('rtl');
  });
  it('moves in physical arrow direction over logical menu order', () => {
    expect(horizontalMenuStep('ArrowLeft', 'rtl')).toBe(1);
    expect(horizontalMenuStep('ArrowRight', 'rtl')).toBe(-1);
    expect(horizontalMenuStep('ArrowLeft', 'ltr')).toBe(-1);
    expect(horizontalMenuStep('ArrowRight', 'ltr')).toBe(1);
    expect(horizontalMenuStep('ArrowDown', 'rtl')).toBe(0);
  });
});

describe('shell menu Follow focus ownership', () => {
  it.each(['ltr', 'rtl'] as const)(
    'clears a stale pointer textarea on keyboard entry (%s)',
    async (direction) => {
      const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
      const previousEnv = env.IS_REACT_ACT_ENVIRONMENT;
      env.IS_REACT_ACT_ENVIRONMENT = true;
      const host = document.createElement('div');
      document.body.append(host);
      const root = createRoot(host);
      const store = createAgentPresenceStore();
      const onToggle = vi.fn();
      store.beginRun('focus-owner', 1);
      store.dispatch({
        protocolVersion: 1,
        runId: 'focus-owner',
        seq: 1,
        at: '2026-11-23T12:00:00.000Z',
        revision: 1,
        kind: 'activity',
        phase: 'thinking',
        targets: [{ panelId: 'timeline' }],
      });
      const tick = async (fn: () => void) => {
        await act(async () => {
          fn();
        });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
        });
      };
      try {
        await tick(() =>
          root.render(
            createElement(
              AgentPresenceProvider,
              { store, children: null },
              createElement(
                PopupProvider,
                null,
                createElement('textarea', { 'aria-label': 'Prior input' }),
                createElement(AppMenuBar, {
                  canUndo: true,
                  canRedo: true,
                  hasSelection: true,
                  supportsSpeed: true,
                  exporting: false,
                  shellDirection: direction,
                  onAction: vi.fn(),
                  onToggleFollowAgentTarget: onToggle,
                  onClearFollowAgentTarget: vi.fn(),
                }),
              ),
            ),
          ),
        );
        const input = host.querySelector('textarea')!;
        const trigger = (label: string) => {
          const el = [...host.querySelectorAll<HTMLButtonElement>('.app-menu-trigger')].find(
            (b) => b.textContent === label,
          );
          expect(el).toBeDefined();
          return el!;
        };
        const joy = trigger('Joy Code'),
          clip = trigger('Clip');
        const follow = () => {
          const button = [
            ...host.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]'),
          ].find((b) => b.textContent?.includes('Follow target'));
          expect(button?.disabled).toBe(false);
          return button!;
        };
        const pointerOpen = async () => {
          input.focus();
          await tick(() => {
            joy.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
            joy.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
          });
        };
        // Same pointer gesture intentionally restores the input.
        await pointerOpen();
        await tick(() => follow().click());
        expect(document.activeElement).toBe(input);
        // A dismissed pointer gesture must not leak its input into a later keyboard gesture.
        await pointerOpen();
        await tick(() =>
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
        );
        expect(document.activeElement).toBe(joy);
        clip.focus();
        await tick(() => clip.click());
        await tick(() =>
          document.activeElement?.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight',
              bubbles: true,
              cancelable: true,
            }),
          ),
        );
        expect(joy.getAttribute('aria-expanded')).toBe('true');
        await tick(() => follow().click());
        expect(onToggle).toHaveBeenCalledTimes(2);
        expect(document.activeElement).toBe(joy);
      } finally {
        await act(async () => root.unmount());
        host.remove();
        if (previousEnv === undefined) delete env.IS_REACT_ACT_ENVIRONMENT;
        else env.IS_REACT_ACT_ENVIRONMENT = previousEnv;
      }
    },
  );
});

describe('shell traversal through all-disabled menus', () => {
  it.each(['ltr', 'rtl'] as const)('keeps horizontal traversal alive (%s)', async (direction) => {
    const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previous = env.IS_REACT_ACT_ENVIRONMENT;
    env.IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host),
      store = createAgentPresenceStore();
    const tick = async (fn: () => void) => {
      await act(async () => {
        fn();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
    };
    try {
      await tick(() =>
        root.render(
          createElement(
            AgentPresenceProvider,
            { store, children: null },
            createElement(
              PopupProvider,
              null,
              createElement(AppMenuBar, {
                canUndo: true,
                canRedo: true,
                hasSelection: false,
                supportsSpeed: false,
                exporting: false,
                shellDirection: direction,
                onAction: vi.fn(),
                onToggleFollowAgentTarget: vi.fn(),
                onClearFollowAgentTarget: vi.fn(),
              }),
            ),
          ),
        ),
      );
      const trigger = (label: string) => {
        const element = [...host.querySelectorAll<HTMLButtonElement>('.app-menu-trigger')].find(
          (b) => b.textContent === label,
        );
        expect(element).toBeDefined();
        return element!;
      };
      const joy = trigger('Joy Code'),
        clip = trigger('Clip'),
        edit = trigger('Edit');
      const previousKey = direction === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
      const nextKey = direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
      const press = async (key: string) =>
        tick(() =>
          document.activeElement?.dispatchEvent(
            new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
          ),
        );
      const assertDisabledClip = () => {
        expect(clip.getAttribute('aria-expanded')).toBe('true');
        const items = [...host.querySelectorAll<HTMLButtonElement>('[role="menu"] button')];
        expect(items.length).toBeGreaterThan(0);
        expect(items.every((item) => item.disabled)).toBe(true);
        expect(document.activeElement).toBe(clip);
      };
      joy.focus();
      await tick(() => joy.click());
      expect(host.querySelector('[role="menu"]')?.contains(document.activeElement)).toBe(true);
      await press(previousKey);
      assertDisabledClip();
      await press(previousKey);
      expect(edit.getAttribute('aria-expanded')).toBe('true');
      expect(host.querySelector('[role="menu"]')?.contains(document.activeElement)).toBe(true);
      await press(nextKey);
      assertDisabledClip();
      await press(nextKey);
      expect(joy.getAttribute('aria-expanded')).toBe('true');
      expect(host.querySelector('[role="menu"]')?.contains(document.activeElement)).toBe(true);
      await press('Escape');
      expect(document.activeElement).toBe(joy);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      if (previous === undefined) delete env.IS_REACT_ACT_ENVIRONMENT;
      else env.IS_REACT_ACT_ENVIRONMENT = previous;
    }
  });
});
