import { expect, it } from 'vitest';
import { routeForDesktopProfile } from './active-agent-route.js';
import type { DesktopProviderProfile } from './desktop-client.js';

const profile = (provider: string, baseUrl: string): DesktopProviderProfile => ({
  id: 'profile',
  provider,
  baseUrl,
  modelId: 'model',
  createdAt: '',
  updatedAt: '',
  bound: true,
});
it('derives OAuth and API-key routes from the configured desktop profile without exposing URL secrets', () => {
  const chatgpt = profile('chatgpt', 'https://api.openai.com/v1');
  expect(routeForDesktopProfile(chatgpt)).toBeUndefined();
  expect(routeForDesktopProfile({ ...chatgpt, authentication: 'chatgpt-oauth' })).toMatchObject({
    category: 'subscription-oauth',
    routeKind: 'oauth',
  });
  expect(
    routeForDesktopProfile(profile('kimi', 'https://api.moonshot.ai/v1?key=private')),
  ).toMatchObject({
    category: 'api-key',
    routeKind: 'api-key',
    baseUrl: 'https://api.moonshot.ai/v1',
  });
  expect(
    routeForDesktopProfile({
      ...profile('chatgpt', 'https://api.openai.com/v1'),
      authentication: 'chatgpt-oauth',
      bound: false,
    }),
  ).toBeUndefined();
  expect(
    routeForDesktopProfile({
      ...chatgpt,
      authentication: 'chatgpt-oauth',
      state: 'credential-unavailable',
    }),
  ).toBeUndefined();
});

it('distinguishes xAI credentials on the shared endpoint and classifies custom loopback', () => {
  const xai = profile('xai', 'https://api.x.ai/v1');
  expect(routeForDesktopProfile({ ...xai, xaiAuthorizationExpiresAt: 123456789 })).toMatchObject({
    category: 'subscription-oauth',
    routeKind: 'oauth',
  });
  expect(routeForDesktopProfile(xai)).toMatchObject({ category: 'api-key', routeKind: 'api-key' });
  expect(
    routeForDesktopProfile({
      ...xai,
      baseUrl: 'https://other.example/v1',
      xaiAuthorizationExpiresAt: 123456789,
    }),
  ).toMatchObject({ category: 'api-key', routeKind: 'api-key' });
  expect(routeForDesktopProfile(profile('custom', 'http://127.0.0.1:11434/v1'))).toMatchObject({
    category: 'local-endpoint',
    routeKind: 'local-loopback',
  });
  expect(routeForDesktopProfile(profile('custom', 'https://example.test/v1'))).toMatchObject({
    category: 'api-key',
    routeKind: 'api-key',
  });
  expect(routeForDesktopProfile(profile('strata', 'http://127.0.0.1:8080/v1'))).toMatchObject({
    category: 'local-endpoint',
    routeKind: 'local-loopback',
  });
  expect(routeForDesktopProfile(profile('strata', 'http://192.168.1.50:8080/v1'))).toMatchObject({
    category: 'api-key',
    routeKind: 'api-key',
  });
  const sanitized = routeForDesktopProfile({
    ...xai,
    xaiAuthorizationExpiresAt: 123456789,
    baseUrl: 'https://name:secret@api.x.ai/v1?token=hidden#private',
  });
  expect(JSON.stringify(sanitized)).not.toMatch(/secret|hidden|private|123456789|name/);
});
