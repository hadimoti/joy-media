// @vitest-environment jsdom
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentSlotsSection, type AgentSlotsSectionProps } from './AgentSlotsSection.js';
import { AppDialogHost } from './AppDialogs.js';
import { getAppDialogQueue, settleAppDialog } from './app-dialogs.js';
import type { DesktopAgentSlot, DesktopProviderProfile } from './desktop-client.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Clicks the button with this text in the open confirm dialog. */
async function answerDialog(panel: Element, text: string): Promise<void> {
  const button = Array.from(
    panel.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
  ).find((candidate) => candidate.textContent === text);
  if (button === undefined) throw new Error(`Expected dialog button "${text}"`);
  await act(async () => {
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const profile: DesktopProviderProfile = {
  id: 'profile-1',
  name: 'Local LM',
  provider: 'custom',
  baseUrl: 'http://127.0.0.1:1234/v1',
  modelId: 'llama3',
  createdAt: '2026-10-29T00:00:00.000Z',
  updatedAt: '2026-10-29T00:00:00.000Z',
};

const chatGptProfile: DesktopProviderProfile = {
  id: 'chatgpt-profile-1',
  provider: 'chatgpt',
  baseUrl: 'https://chatgpt.com/backend-api/codex',
  modelId: 'gpt-6-luna',
  cachedModels: ['gpt-6.1-sol', 'gpt-6-luna'],
  createdAt: '2026-11-08T00:00:00.000Z',
  updatedAt: '2026-11-08T00:00:00.000Z',
};

function buttonNamed(panel: Element, text: string): HTMLButtonElement | undefined {
  return Array.from(panel.querySelectorAll<HTMLButtonElement>('button')).find(
    (button) => button.textContent === text,
  );
}

function slot(overrides: Partial<DesktopAgentSlot>): DesktopAgentSlot {
  return {
    id: 'workhorse',
    label: 'Workhorse',
    profileId: null,
    profileName: null,
    profileProvider: null,
    model: null,
    instructions: '',
    settings: {},
    ready: false,
    ...overrides,
  };
}

/** Sets a field the way a person does, so React's change handler runs. */
function typeInto(element: Element | null, value: string): void {
  const field = element as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  const prototype = Object.getPrototypeOf(field) as object;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  setter?.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
  field.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('AgentSlotsSection', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    for (const entry of getAppDialogQueue()) settleAppDialog(entry.id, null);
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    delete window.joyDesktop;
    vi.restoreAllMocks();
  });

  async function render(props: AgentSlotsSectionProps): Promise<HTMLDivElement> {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          Fragment,
          null,
          createElement(AgentSlotsSection, props),
          createElement(AppDialogHost),
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // Accordions default to closed; expand them in interactive slot/account tests.
    const triggers = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.joy-accordion-trigger'),
    );
    if (triggers.length > 0) {
      await act(async () => {
        for (const trigger of triggers) {
          if (trigger.getAttribute('aria-expanded') === 'false') trigger.click();
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    return container;
  }

  it('says the slots are set up in the desktop app, outside it', async () => {
    const panel = await render({ profiles: [profile], onUseSlot: vi.fn() });
    expect(panel.textContent).toContain('Agent slots are set up in the desktop app.');
    expect(panel.querySelector('.agent-slot-card')).toBeNull();
  });

  it('keeps the model field off until a provider is chosen, then reads that provider models at once', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'desktop.agent-slots.list') {
        return [slot({}), slot({ id: 'creative', label: 'Creative Brain' })];
      }
      if (channel === 'desktop.provider.models') return [{ id: 'model-a' }, { id: 'model-b' }];
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.agent-slots.list', 'desktop.provider.models'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const panel = await render({ profiles: [profile], onUseSlot: vi.fn() });
    const model = panel.querySelector<HTMLInputElement>('[aria-label="Active model model"]');
    expect(model?.disabled).toBe(true);

    await act(async () => {
      typeInto(panel.querySelector('[aria-label="Active model profile"]'), 'profile-1');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(invoke).toHaveBeenCalledWith('desktop.provider.models', { id: 'profile-1' });
    const picker = panel.querySelector<HTMLSelectElement>(
      'select[aria-label="Active model model"]',
    );
    expect([...(picker?.options ?? [])].map((option) => option.value)).toContain('model-b');
  });

  it('keeps a profile that is chosen but not saved yet when the saved profiles are read again', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'desktop.agent-slots.list') {
        return [slot({}), slot({ id: 'creative', label: 'Creative Brain' })];
      }
      if (channel === 'desktop.provider.models') return [{ id: 'model-a' }];
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.agent-slots.list', 'desktop.provider.models'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const props: AgentSlotsSectionProps = { profiles: [profile], onUseSlot: vi.fn() };
    // Reading the models asks for the profiles again: the page answers with a fresh list of the same profiles.
    const onProfilesChanged = () => {
      setTimeout(() => {
        void act(async () => {
          root?.render(
            createElement(
              Fragment,
              null,
              createElement(AgentSlotsSection, { ...props, profiles: [{ ...profile }] }),
              createElement(AppDialogHost),
            ),
          );
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      }, 0);
    };
    const panel = await render({ ...props, onProfilesChanged });

    await act(async () => {
      typeInto(panel.querySelector('[aria-label="Active model profile"]'), 'profile-1');
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    const chosen = panel.querySelector<HTMLSelectElement>(
      'select[aria-label="Active model profile"]',
    );
    expect(chosen?.value).toBe('profile-1');
    expect(
      panel.querySelector<HTMLSelectElement>('select[aria-label="Active model model"]'),
    ).not.toBeNull();
  });

  it('lists both slots, and saves the model picked from the dropdown for one of them', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'desktop.agent-slots.list') {
        return [slot({}), slot({ id: 'creative', label: 'Creative Brain' })];
      }
      if (channel === 'desktop.provider.models') {
        return [{ id: 'llama3', name: 'llama3' }];
      }
      if (channel === 'desktop.agent-slots.save') {
        return slot({
          profileId: 'profile-1',
          profileName: 'Local LM',
          profileProvider: 'custom',
          model: 'llama3',
          instructions: 'Be brief.',
          settings: { temperature: 0.7, maxOutputTokens: 4096 },
          ready: true,
        });
      }
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.agent-slots.list', 'desktop.agent-slots.save', 'desktop.provider.models'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const panel = await render({ profiles: [profile], onUseSlot: vi.fn() });
    expect(panel.querySelectorAll('.agent-slot-card')).toHaveLength(2);

    await act(async () => {
      typeInto(panel.querySelector('[aria-label="Active model profile"]'), 'profile-1');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      typeInto(panel.querySelector('[aria-label="Active model model"]'), 'llama3');
      typeInto(panel.querySelector('[aria-label="Active model instructions"]'), 'Be brief.');
      typeInto(panel.querySelector('[aria-label="Active model effort level"]'), 'medium');
    });
    const save = Array.from(panel.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent === 'Save Active model',
    );
    await act(async () => {
      save?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(invoke).toHaveBeenCalledWith('desktop.agent-slots.save', {
      id: 'workhorse',
      draft: {
        profileId: 'profile-1',
        model: 'llama3',
        instructions: 'Be brief.',
        settings: { temperature: 0.7, maxOutputTokens: 4096, reasoningEffort: 'medium' },
      },
    });
    expect(panel.textContent).toContain('Active model saved.');
  });

  it('shows two empty slots on first setup and binds Workhorse to a local profile without a key', async () => {
    const emptySlots = [slot({}), slot({ id: 'creative', label: 'Creative Brain' })];
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === 'desktop.agent-slots.list') return emptySlots;
      if (channel === 'desktop.provider.models') return [{ id: 'llama3', name: 'llama3' }];
      if (channel === 'desktop.agent-slots.save') {
        const saved = payload as { id: string; draft: { profileId?: string; model?: string } };
        return slot({
          id: saved.id as 'workhorse',
          label: 'Workhorse',
          profileId: saved.draft.profileId ?? null,
          profileName: 'Local LM',
          profileProvider: 'custom',
          model: saved.draft.model ?? null,
          ready: true,
        });
      }
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.agent-slots.list', 'desktop.agent-slots.save', 'desktop.provider.models'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;

    const panel = await render({ profiles: [profile], onUseSlot: vi.fn() });
    expect(panel.querySelectorAll('.agent-slot-card')).toHaveLength(2);
    expect(panel.querySelector('[aria-label="Active model profile"]')).toHaveProperty('value', '');
    expect(panel.querySelector('[aria-label="Creative model profile"]')).toHaveProperty(
      'value',
      '',
    );
    expect(
      Array.from(
        (panel.querySelector('[aria-label="Active model profile"]') as HTMLSelectElement).options,
      ).map((option) => option.value),
    ).toEqual(['', 'profile-1']);

    await act(async () => {
      typeInto(panel.querySelector('[aria-label="Active model profile"]'), 'profile-1');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      typeInto(panel.querySelector('[aria-label="Active model model"]'), 'llama3');
    });
    const save = Array.from(panel.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent === 'Save Active model',
    );
    await act(async () => {
      save?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const saveCall = invoke.mock.calls.find(([channel]) => channel === 'desktop.agent-slots.save');
    expect(saveCall?.[1]).toMatchObject({
      id: 'workhorse',
      draft: { profileId: 'profile-1', model: 'llama3' },
    });
    expect(JSON.stringify(invoke.mock.calls).toLowerCase()).not.toContain('openrouter');
    expect(JSON.stringify(invoke.mock.calls)).not.toContain('sk-or-');
    expect(panel.textContent).toContain('Active model saved.');
  });

  it('runs the agent in a slot only once the slot is ready, and then with its profile', async () => {
    const onUseSlot = vi.fn(async () => undefined);
    window.joyDesktop = {
      channels: ['desktop.agent-slots.list'],
      invoke: vi.fn(async () => [
        slot({ profileId: 'profile-1', model: 'llama3', ready: true }),
        slot({ id: 'creative', label: 'Creative Brain' }),
      ]),
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const panel = await render({ profiles: [profile], onUseSlot });

    const useButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>('button')).filter(
      (button) => button.textContent === 'Use for agent',
    );
    expect(useButtons.map((button) => button.disabled)).toEqual([false, true]);
    await act(async () => {
      useButtons[0]?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onUseSlot).toHaveBeenCalledWith(expect.objectContaining({ id: 'workhorse' }), profile);
  });

  it('names a ChatGPT connection by its name, never by its id, and offers sign-out and log in again', async () => {
    window.joyDesktop = {
      channels: ['desktop.agent-slots.list'],
      invoke: vi.fn(async () => [slot({}), slot({ id: 'creative', label: 'Creative Brain' })]),
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const panel = await render({ profiles: [chatGptProfile], onUseSlot: vi.fn() });

    expect(panel.textContent).toContain('ChatGPT is connected.');
    expect(panel.textContent).not.toContain('chatgpt-profile-1');
    const options = Array.from(
      (panel.querySelector('[aria-label="Active model profile"]') as HTMLSelectElement).options,
    );
    expect(options.find((option) => option.value === 'chatgpt-profile-1')?.textContent).toBe(
      'ChatGPT',
    );
    expect(buttonNamed(panel, 'Sign in again')).toBeDefined();
    expect(buttonNamed(panel, 'Sign out')).toBeDefined();
    expect(buttonNamed(panel, 'Connect ChatGPT')).toBeUndefined();
  });

  it('offers an opaque copy action only during a pending subscription sign-in', async () => {
    let finish = () => {};
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const copy = vi
      .fn()
      .mockRejectedValueOnce(new Error('synthetic failure marker'))
      .mockResolvedValue(true);
    window.joyDesktop = {
      channels: ['desktop.agent-slots.list', 'desktop.provider-profile.sign-in'],
      copyChatGptSignInLink: copy,
      invoke: async (channel: string) => {
        if (channel === 'desktop.agent-slots.list') return [slot({})];
        if (channel === 'desktop.provider-profile.sign-in') {
          await pending;
          return chatGptProfile;
        }
        return undefined;
      },
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const panel = await render({
      profiles: [profile],
      onUseSlot: vi.fn(),
      onProfilesChanged: vi.fn(),
    });
    const button = () => buttonNamed(panel, 'Copy sign-in link');
    expect(button()).toBeUndefined();
    await act(async () => {
      buttonNamed(panel, 'Connect ChatGPT')?.click();
    });
    expect(copy).not.toHaveBeenCalled();
    expect(button()?.dataset.joyChatgptCopy).toBe('true');
    await act(async () => {
      button()?.click();
    });
    expect(panel.textContent).toContain('Could not copy');
    expect(panel.textContent).not.toContain('synthetic failure marker');
    await act(async () => {
      button()?.click();
    });
    expect(copy.mock.calls).toEqual([[], []]);
    expect(panel.textContent).toContain('Link copied');
    await act(async () => {
      finish();
      await pending;
    });
    expect(button()).toBeUndefined();
  });
  it('offers an explicit Chrome Default choice and keeps the selected account without launching the regular flow', async () => {
    const chrome = vi.fn(async () => true);
    const invoke = vi.fn(async (channel: string) =>
      channel === 'desktop.agent-slots.list' ? [slot({})] : undefined,
    );
    window.joyDesktop = {
      channels: ['desktop.agent-slots.list', 'desktop.provider-profile.sign-in'],
      signInChatGptChrome: chrome,
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const changed = vi.fn();
    const panel = await render({
      profiles: [chatGptProfile],
      onUseSlot: vi.fn(),
      onProfilesChanged: changed,
    });
    expect(chrome).not.toHaveBeenCalled();
    const button = buttonNamed(panel, 'Sign in with Chrome (Default)');
    expect(button?.dataset.joyChatgptChrome).toBe('true');
    await act(async () => {
      button?.click();
    });
    expect(chrome).toHaveBeenCalledExactlyOnceWith(chatGptProfile.id);
    expect(changed).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalledWith('desktop.provider-profile.sign-in', expect.anything());
  });
  it('connects ChatGPT from the slots when no connection is saved', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'desktop.agent-slots.list') return [slot({})];
      if (channel === 'desktop.provider-profile.sign-in') return chatGptProfile;
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.agent-slots.list', 'desktop.provider-profile.sign-in'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const onProfilesChanged = vi.fn();
    const panel = await render({ profiles: [profile], onUseSlot: vi.fn(), onProfilesChanged });

    expect(panel.textContent).toContain('ChatGPT is not connected.');
    await act(async () => {
      buttonNamed(panel, 'Connect ChatGPT')?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(invoke).toHaveBeenCalledWith('desktop.provider-profile.sign-in', {
      provider: 'chatgpt',
    });
    expect(onProfilesChanged).toHaveBeenCalled();
    expect(panel.textContent).toContain('ChatGPT is connected.');
  });

  it('logs out of ChatGPT only after the owner confirms, then reads the profiles again', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'desktop.agent-slots.list') return [slot({})];
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.agent-slots.list', 'desktop.provider-profile.sign-out'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const onProfilesChanged = vi.fn();
    const panel = await render({
      profiles: [chatGptProfile],
      onUseSlot: vi.fn(),
      onProfilesChanged,
    });

    await act(async () => {
      buttonNamed(panel, 'Sign out')?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(invoke).not.toHaveBeenCalledWith('desktop.provider-profile.sign-out', expect.anything());
    expect(panel.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Sign out of ChatGPT?',
    );
    await answerDialog(panel, 'Sign out');

    expect(invoke).toHaveBeenCalledWith('desktop.provider-profile.sign-out', {
      id: 'chatgpt-profile-1',
    });
    expect(onProfilesChanged).toHaveBeenCalled();
    expect(panel.textContent).toContain('Signed out of ChatGPT.');
  });

  it('does not sign-out when the owner declines the confirmation', async () => {
    const invoke = vi.fn(async (channel: string) =>
      channel === 'desktop.agent-slots.list' ? [slot({})] : undefined,
    );
    window.joyDesktop = {
      channels: ['desktop.agent-slots.list', 'desktop.provider-profile.sign-out'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const panel = await render({ profiles: [chatGptProfile], onUseSlot: vi.fn() });

    await act(async () => {
      buttonNamed(panel, 'Sign out')?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await answerDialog(panel, 'Cancel');

    expect(panel.querySelector('[role="alertdialog"]')).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith('desktop.provider-profile.sign-out', expect.anything());
  });

  it('offers the models the profile lists, and saves the one picked', async () => {
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === 'desktop.agent-slots.list') {
        return [slot({ profileId: 'chatgpt-profile-1', model: 'gpt-6.1-sol', ready: true })];
      }
      if (channel === 'desktop.agent-slots.save') {
        const saved = payload as { draft: { model?: string; profileId?: string } };
        return slot({
          profileId: saved.draft.profileId ?? null,
          model: saved.draft.model ?? null,
          ready: true,
        });
      }
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.agent-slots.list', 'desktop.agent-slots.save'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const panel = await render({ profiles: [chatGptProfile], onUseSlot: vi.fn() });

    const picker = panel.querySelector('[aria-label="Active model model"]') as HTMLSelectElement;
    expect(picker.tagName).toBe('SELECT');
    expect(Array.from(picker.options).map((option) => option.value)).toEqual([
      '',
      'gpt-6.1-sol',
      'gpt-6-luna',
    ]);

    await act(async () => {
      typeInto(picker, 'gpt-6-luna');
    });
    await act(async () => {
      buttonNamed(panel, 'Save Active model')?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const saveCall = invoke.mock.calls.find(([channel]) => channel === 'desktop.agent-slots.save');
    expect(saveCall?.[1]).toMatchObject({
      id: 'workhorse',
      draft: { profileId: 'chatgpt-profile-1', model: 'gpt-6-luna' },
    });
  });

  it('reads the models a profile offers automatically into the dropdown and supports SVG refresh', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'desktop.agent-slots.list') {
        return [slot({ profileId: 'chatgpt-profile-1', ready: false })];
      }
      if (channel === 'desktop.provider.models') return [{ id: 'gpt-6-luna', name: 'gpt-6-luna' }];
      return undefined;
    });
    window.joyDesktop = {
      channels: ['desktop.agent-slots.list', 'desktop.provider.models'],
      invoke,
    } as unknown as NonNullable<typeof window.joyDesktop>;
    const withoutList: DesktopProviderProfile = { ...chatGptProfile, cachedModels: undefined };
    const onProfilesChanged = vi.fn();
    const panel = await render({ profiles: [withoutList], onUseSlot: vi.fn(), onProfilesChanged });

    const picker = panel.querySelector<HTMLSelectElement>('[aria-label="Active model model"]');
    expect(picker?.tagName).toBe('SELECT');
    expect(invoke).toHaveBeenCalledWith('desktop.provider.models', { id: 'chatgpt-profile-1' });
    expect(onProfilesChanged).toHaveBeenCalled();
    expect(Array.from(picker?.options ?? []).map((o) => o.value)).toContain('gpt-6-luna');
    const refreshBtn = panel.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh models"]',
    );
    expect(refreshBtn).not.toBeNull();
    await act(async () => {
      refreshBtn?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      invoke.mock.calls.filter(([ch]) => ch === 'desktop.provider.models').length,
    ).toBeGreaterThanOrEqual(2);
  });
});
