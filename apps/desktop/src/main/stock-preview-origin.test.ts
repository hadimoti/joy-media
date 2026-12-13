import { expect, it } from 'vitest';
import {
  stockPreviewCorsHeaders,
  stockPreviewCorsOrigin,
  stockPreviewErrorResponse,
} from './stock-preview-origin.js';

it('allows only the packaged origin and exact configured development origin', () => {
  expect(stockPreviewCorsOrigin('joy-media-app://renderer', false, 'http://localhost:5173')).toBe(
    'joy-media-app://renderer',
  );
  expect(stockPreviewCorsOrigin('http://localhost:5173', true, 'http://localhost:5173')).toBe(
    'http://localhost:5173',
  );
  expect(
    stockPreviewCorsOrigin('http://localhost:5173', false, 'http://localhost:5173'),
  ).toBeUndefined();
  expect(
    stockPreviewCorsOrigin('http://127.0.0.1:5173', true, 'http://localhost:5173'),
  ).toBeUndefined();
  expect(
    stockPreviewCorsOrigin('https://evil.example', true, 'http://localhost:5173'),
  ).toBeUndefined();
});

it('returns generic no-store errors with restricted origin headers in dev and production', async () => {
  for (const isDev of [false, true])
    for (const origin of [
      'joy-media-app://renderer',
      'http://localhost:5173',
      'https://evil.example',
      null,
    ]) {
      for (const status of [403, 405, 502] as const) {
        const response = stockPreviewErrorResponse(
          status,
          stockPreviewCorsHeaders(origin, isDev, 'http://localhost:5173'),
        );
        expect(response.status).toBe(status);
        expect(response.headers.get('access-control-allow-origin')).toBe(
          stockPreviewCorsOrigin(origin, isDev, 'http://localhost:5173') ?? null,
        );
        expect(response.headers.get('vary')).toBe('Origin');
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
        expect(await response.text()).toBe(
          status === 403
            ? 'Forbidden'
            : status === 405
              ? 'Method Not Allowed'
              : 'Upstream Preview Failed',
        );
      }
    }
});

it('varies cache entries by origin for both allowed and denied dev and production origins', () => {
  for (const isDev of [false, true])
    for (const origin of [
      'joy-media-app://renderer',
      'http://localhost:5173',
      'https://evil.example',
      null,
    ]) {
      const headers = stockPreviewCorsHeaders(origin, isDev, 'http://localhost:5173');
      expect(headers.vary).toBe('Origin');
      expect(headers['access-control-allow-origin']).toBe(
        stockPreviewCorsOrigin(origin, isDev, 'http://localhost:5173'),
      );
    }
});
