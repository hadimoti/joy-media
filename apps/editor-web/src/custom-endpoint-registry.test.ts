import { describe, expect, it } from 'vitest';
import {
  mayRestoreProviderProfile,
  requiresCustomEndpointConsent,
} from './custom-endpoint-acknowledgement.js';

describe('consent for registry providers', () => {
  it('needs no acknowledgement at a registry region, including the China region', () => {
    expect(requiresCustomEndpointConsent('kimi', 'https://api.moonshot.ai/v1')).toBe(false);
    expect(requiresCustomEndpointConsent('kimi', 'https://api.moonshot.cn/v1/')).toBe(false);
    expect(requiresCustomEndpointConsent('claude', 'https://api.anthropic.com/v1')).toBe(false);
  });

  it('exempts Strata Local Bridge endpoints (loopback and opted-in LAN) and saved Strata profiles from consent gating', () => {
    expect(requiresCustomEndpointConsent('strata', 'http://127.0.0.1:8080/v1')).toBe(false);
    expect(requiresCustomEndpointConsent('strata', 'http://localhost:8080/v1')).toBe(false);
    expect(requiresCustomEndpointConsent('strata', 'http://10.99.99.2:8080/v1')).toBe(false);
    expect(
      mayRestoreProviderProfile({
        provider: 'strata',
        baseUrl: 'http://10.99.99.2:8080/v1',
        profileId: 'strata-lan',
      }),
    ).toBe(true);
  });

  it('still needs acknowledgement for a registry provider at another origin', () => {
    expect(requiresCustomEndpointConsent('grok', 'https://api.x.ai/v2')).toBe(true);
    expect(requiresCustomEndpointConsent('grok', 'https://api.moonshot.ai/v1')).toBe(true);
  });
});
