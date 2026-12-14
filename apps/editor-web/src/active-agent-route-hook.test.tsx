// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useDesktopAgentRoute } from './active-agent-route.js';
import type { DesktopProviderProfile } from './desktop-client.js';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

it('leaves route unknown for deferred or failed IPC and recovers only for the current profile', async () => {
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  const status = {
    provider: 'openai-compatible' as const,
    modelId: 'model',
    capability: 'tool-loop' as const,
  };
  let profileId = 'oauth-profile';
  const getProfileId = () => profileId;
  const profile: DesktopProviderProfile = {
    id: profileId,
    provider: 'chatgpt',
    authentication: 'chatgpt-oauth',
    baseUrl: 'https://api.openai.com/v1',
    modelId: 'model',
    createdAt: '',
    updatedAt: '',
    bound: true,
  };
  let release!: (profiles: readonly DesktopProviderProfile[]) => void;
  const delayed = new Promise<readonly DesktopProviderProfile[]>((resolve) => {
    release = resolve;
  });
  const listProfiles = vi
    .fn()
    .mockReturnValueOnce(delayed)
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValue([profile]);
  const View = ({ active }: { active: boolean }) => {
    const { route } = useDesktopAgentRoute({
      enabled: active,
      status: active ? status : undefined,
      getProfileId,
      listProfiles,
      retryMs: 1,
    });
    return <span>{route?.category ?? 'unknown'}</span>;
  };
  try {
    await act(async () => root.render(<View active />));
    expect(element.textContent).toBe('unknown');
    await act(async () => {
      release([]);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await vi.waitFor(() => expect(element.textContent).toBe('subscription-oauth'));
    expect(listProfiles.mock.calls.length).toBeGreaterThanOrEqual(3);
    profileId = 'different';
    await act(async () => root.render(<View active />));
    expect(element.textContent).toBe('unknown');
    await act(async () => root.render(<View active={false} />));
    expect(element.textContent).toBe('unknown');
    expect(element.textContent).not.toContain('token');
  } finally {
    await act(async () => root.unmount());
    element.remove();
  }
});

it('stops after three backoff attempts and recovers on an explicit retry', async () => {
  vi.useFakeTimers();
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  const status = {
    provider: 'openai-compatible' as const,
    modelId: 'model',
    capability: 'tool-loop' as const,
  };
  const getProfileId = () => 'profile';
  const profile: DesktopProviderProfile = {
    id: 'profile',
    provider: 'chatgpt',
    authentication: 'chatgpt-oauth',
    baseUrl: 'https://api.openai.com/v1',
    modelId: 'model',
    createdAt: '',
    updatedAt: '',
    bound: true,
  };
  const listProfiles = vi.fn().mockRejectedValue(new Error('unavailable'));
  const View = () => {
    const { route, refresh } = useDesktopAgentRoute({
      enabled: true,
      status,
      getProfileId,
      listProfiles,
      retryMs: 100,
    });
    return <button onClick={refresh}>{route?.category ?? 'unknown'}</button>;
  };
  try {
    await act(async () => root.render(<View />));
    expect(listProfiles).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(99));
    expect(listProfiles).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(listProfiles).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(listProfiles).toHaveBeenCalledTimes(3);
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(listProfiles).toHaveBeenCalledTimes(3);
    expect(element.textContent).toBe('unknown');
    listProfiles.mockResolvedValue([profile]);
    await act(async () => element.querySelector('button')!.click());
    expect(listProfiles).toHaveBeenCalledTimes(4);
    expect(element.textContent).toBe('subscription-oauth');
  } finally {
    await act(async () => root.unmount());
    element.remove();
    vi.useRealTimers();
  }
});
