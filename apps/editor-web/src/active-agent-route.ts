import { useCallback, useEffect, useState } from 'react';
import type { ByokSessionStatus } from './joy-agent/protocol.js';
import { findRegistryProvider, findRegistryRegion } from '@joy-media/provider-sdk';
import type { DesktopProviderProfile } from './desktop-client.js';
import type { ActiveAgentConnectionRoute } from './AgentPanel.js';
import { isLoopbackOrLocalHost } from './joy-agent/transfer-controls.js';

/** Derive route solely from the current bound desktop profile; return no credentials. */
export function routeForDesktopProfile(
  profile: DesktopProviderProfile,
): ActiveAgentConnectionRoute | undefined {
  if (profile.bound === false || (profile.state !== undefined && profile.state !== 'active'))
    return undefined;
  try {
    const endpoint = new URL(profile.baseUrl);
    const local =
      (profile.provider === 'custom' ||
        profile.provider === 'openai-compatible' ||
        profile.provider === 'strata') &&
      isLoopbackOrLocalHost(endpoint.host);
    const region = findRegistryRegion(profile.provider, profile.baseUrl);
    if (
      profile.provider === 'chatgpt' &&
      (profile.bound !== true || profile.authentication !== 'chatgpt-oauth' || region === undefined)
    )
      return undefined;
    const oauth =
      (profile.provider === 'xai' &&
        region !== undefined &&
        typeof profile.xaiAuthorizationExpiresAt === 'number' &&
        Number.isFinite(profile.xaiAuthorizationExpiresAt) &&
        profile.xaiAuthorizationExpiresAt > 0) ||
      (profile.provider !== 'xai' &&
        region !== undefined &&
        (region.route === 'oauth' || findRegistryProvider(profile.provider)?.signInOnly === true));
    endpoint.username = '';
    endpoint.password = '';
    endpoint.search = '';
    endpoint.hash = '';
    return {
      connectionId: profile.id,
      baseUrl: endpoint.toString(),
      category: local ? 'local-endpoint' : oauth ? 'subscription-oauth' : 'api-key',
      routeKind: local ? 'local-loopback' : oauth ? 'oauth' : 'api-key',
    };
  } catch {
    return undefined;
  }
}

/** Resolve only the current configured profile and retry unavailable metadata. */
export function useDesktopAgentRoute(input: {
  readonly enabled: boolean;
  readonly status: ByokSessionStatus | undefined;
  readonly getProfileId: () => string | undefined;
  readonly listProfiles: () => Promise<readonly DesktopProviderProfile[]>;
  readonly retryMs?: number;
}): { readonly route: ActiveAgentConnectionRoute | undefined; readonly refresh: () => void } {
  const [refreshEpoch, setRefreshEpoch] = useState(0);
  const refresh = useCallback(() => setRefreshEpoch((value) => value + 1), []);
  const [resolved, setResolved] = useState<{
    readonly profileId: string;
    readonly status: ByokSessionStatus;
    readonly route: ActiveAgentConnectionRoute;
    readonly refreshEpoch: number;
  }>();
  const { enabled, status: activeStatus, getProfileId, listProfiles, retryMs } = input;
  const profileId = getProfileId();
  useEffect(() => {
    if (!enabled || activeStatus === undefined || profileId === undefined) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const status = activeStatus;
    let attempts = 0;
    const retry = () => {
      if (!cancelled && attempts < 3)
        timer = setTimeout(lookup, (retryMs ?? 5000) * 2 ** (attempts - 1));
    };
    const lookup = () => {
      attempts += 1;
      void listProfiles()
        .then((profiles) => {
          if (cancelled || getProfileId() !== profileId) return;
          const profile = profiles.find((item) => item.id === profileId);
          const route = profile === undefined ? undefined : routeForDesktopProfile(profile);
          if (route === undefined) {
            retry();
            return;
          }
          setResolved({ profileId, status, route, refreshEpoch });
        })
        .catch(retry);
    };
    lookup();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [enabled, activeStatus, getProfileId, listProfiles, retryMs, profileId, refreshEpoch]);
  const route =
    enabled &&
    activeStatus !== undefined &&
    resolved?.status === activeStatus &&
    resolved.profileId === profileId &&
    resolved.refreshEpoch === refreshEpoch
      ? resolved.route
      : undefined;
  return { route, refresh };
}
