import { afterEach, describe, expect, it } from 'vitest';
import {
  acknowledgeCustomEndpoint,
  assertCustomEndpointConsentHolds,
  isCustomEndpointAcknowledged,
  mayRestoreProviderProfile,
  requiresCustomEndpointConsent,
  resetCustomEndpointAcknowledgementsForTests,
  revokeCustomEndpointAcknowledgement,
  revokeCustomEndpointAcknowledgementsForUrl,
} from './custom-endpoint-acknowledgement.js';

afterEach(resetCustomEndpointAcknowledgementsForTests);

describe('custom endpoint acknowledgement', () => {
  it('trusts only each provider exact HTTPS endpoint', () => {
    expect(requiresCustomEndpointConsent('openrouter', 'https://openrouter.ai/api/v1')).toBe(false);
    expect(requiresCustomEndpointConsent('openrouter', 'https://openrouter.ai/api/v1/')).toBe(
      false,
    );
    expect(requiresCustomEndpointConsent('openrouter', 'https://openrouter.ai:443/api/v1')).toBe(
      false,
    );
    // A sub-path is a different configured endpoint and needs consent.
    expect(requiresCustomEndpointConsent('openrouter', 'https://openrouter.ai/api/v1/chat')).toBe(
      true,
    );
    expect(requiresCustomEndpointConsent('custom', 'https://api.kilo.ai/v1')).toBe(true);
    expect(requiresCustomEndpointConsent('custom', 'https://joyst.ir/api/v1/agent')).toBe(true);
    expect(
      requiresCustomEndpointConsent('openrouter', 'https://openrouter.ai.evil.example/api/v1'),
    ).toBe(true);
    expect(requiresCustomEndpointConsent('openrouter', 'http://openrouter.ai/api/v1')).toBe(true);
    expect(
      requiresCustomEndpointConsent('openrouter', 'https://user:pass@openrouter.ai/api/v1'),
    ).toBe(true);
    expect(requiresCustomEndpointConsent('openrouter', 'https://@openrouter.ai/api/v1')).toBe(true);
    expect(requiresCustomEndpointConsent('openrouter', 'https://openrouter.ai:8443/api/v1')).toBe(
      true,
    );
    expect(requiresCustomEndpointConsent('openrouter', 'https://openrouter.ai/api/v10')).toBe(true);
    expect(requiresCustomEndpointConsent('openrouter', 'https://other.example/v1')).toBe(true);
  });

  it('requires acknowledgement for OpenRouter-labeled custom profiles before startup restore', () => {
    const profile = {
      provider: 'openrouter',
      baseUrl: 'https://custom.example/api/v1',
      profileId: 'p1',
    };
    expect(mayRestoreProviderProfile(profile)).toBe(false);
    acknowledgeCustomEndpoint({ ...profile, provider: 'custom' });
    expect(mayRestoreProviderProfile(profile)).toBe(true);
    expect(mayRestoreProviderProfile({ ...profile, baseUrl: 'https://other.example/api/v1' })).toBe(
      false,
    );
  });

  it('allows startup restore of profiles only at still-trusted provider endpoints', () => {
    expect(
      mayRestoreProviderProfile({
        provider: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
      }),
    ).toBe(true);
    expect(
      mayRestoreProviderProfile({ provider: 'custom', baseUrl: 'https://api.kilo.ai/v1' }),
    ).toBe(false);
    expect(
      mayRestoreProviderProfile({ provider: 'custom', baseUrl: 'https://joyst.ir/api/v1/agent' }),
    ).toBe(false);
  });

  it('withdraws consent when the acknowledgement is revoked', () => {
    const endpoint = { provider: 'custom', baseUrl: 'https://custom.example/v1' };
    acknowledgeCustomEndpoint(endpoint);
    expect(isCustomEndpointAcknowledged(endpoint)).toBe(true);
    revokeCustomEndpointAcknowledgement({ ...endpoint, baseUrl: 'https://custom.example/v1/' });
    expect(isCustomEndpointAcknowledged(endpoint)).toBe(false);
  });

  it('assertCustomEndpointConsentHolds throws once consent for the URL is withdrawn', () => {
    expect(() =>
      assertCustomEndpointConsentHolds('openrouter', 'https://openrouter.ai/api/v1'),
    ).not.toThrow();
    acknowledgeCustomEndpoint({
      provider: 'custom',
      baseUrl: 'https://c.example/v1',
      profileId: 'p',
    });
    expect(() => assertCustomEndpointConsentHolds('custom', 'https://c.example/v1')).not.toThrow();
    expect(() =>
      assertCustomEndpointConsentHolds('custom', 'https://c.example/v1/', 'other'),
    ).not.toThrow();
    revokeCustomEndpointAcknowledgementsForUrl('https://c.example/v1');
    expect(() => assertCustomEndpointConsentHolds('custom', 'https://c.example/v1', 'p')).toThrow(
      /consent was withdrawn/,
    );
    expect(() => assertCustomEndpointConsentHolds('custom', 'https://never.example/v1')).toThrow();
  });

  it('revokes profile-bound acknowledgements for a URL too', () => {
    const bound = { provider: 'custom', baseUrl: 'https://custom.example/v1', profileId: 'p1' };
    const other = { provider: 'custom', baseUrl: 'https://other.example/v1', profileId: 'p2' };
    acknowledgeCustomEndpoint(bound);
    acknowledgeCustomEndpoint({ provider: 'custom', baseUrl: 'https://custom.example/v1' });
    acknowledgeCustomEndpoint(other);
    revokeCustomEndpointAcknowledgementsForUrl('https://custom.example/v1/');
    expect(isCustomEndpointAcknowledged(bound)).toBe(false);
    expect(
      isCustomEndpointAcknowledged({ provider: 'custom', baseUrl: 'https://custom.example/v1' }),
    ).toBe(false);
    expect(isCustomEndpointAcknowledged(other)).toBe(true);
  });

  it('blocks startup restore before consent and permits only the acknowledged exact profile', () => {
    const profile = { provider: 'custom', baseUrl: 'https://custom.example/v1/', profileId: 'p1' };
    expect(mayRestoreProviderProfile(profile)).toBe(false);
    acknowledgeCustomEndpoint(profile);
    expect(mayRestoreProviderProfile({ ...profile, baseUrl: 'https://custom.example/v1' })).toBe(
      true,
    );
    expect(mayRestoreProviderProfile({ ...profile, baseUrl: 'https://other.example/v1' })).toBe(
      false,
    );
    expect(mayRestoreProviderProfile({ ...profile, profileId: 'p2' })).toBe(false);
  });

  it('exempts Strata bridge profiles (loopback and opted-in LAN) from custom-endpoint consent', () => {
    expect(requiresCustomEndpointConsent('strata', 'http://127.0.0.1:8080/v1')).toBe(false);
    expect(requiresCustomEndpointConsent('strata', 'http://192.168.1.50:8080/v1')).toBe(false);
    expect(() =>
      assertCustomEndpointConsentHolds('strata', 'http://192.168.1.50:8080/v1', 'prof-strata-lan'),
    ).not.toThrow();
    expect(
      mayRestoreProviderProfile({ provider: 'strata', baseUrl: 'http://192.168.1.50:8080/v1' }),
    ).toBe(true);
  });
});
