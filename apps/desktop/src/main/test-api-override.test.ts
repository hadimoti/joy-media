import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveTestApiBaseUrl, resolveTestDownloadDirectory } from './test-api-override.js';

describe('resolveTestApiBaseUrl', () => {
  it('ignores test endpoint configuration unless explicit test mode is enabled', () => {
    expect(
      resolveTestApiBaseUrl({
        argv: [],
        env: { JOY_MEDIA_TEST_API_BASE_URL: 'https://example.test/api' },
      }),
    ).toBeUndefined();
  });

  it('ignores the test flag when no endpoint is configured', () => {
    expect(resolveTestApiBaseUrl({ argv: ['--joy-media-test-mode'], env: {} })).toBeUndefined();
  });

  it('accepts an explicit loopback HTTP endpoint for packaged acceptance tests', () => {
    expect(
      resolveTestApiBaseUrl({
        argv: ['--joy-media-test-mode'],
        env: { JOY_MEDIA_TEST_API_BASE_URL: 'http://127.0.0.1:4174/' },
      }),
    ).toBe('http://127.0.0.1:4174');
  });

  it('rejects a configured endpoint that is not a valid URL', () => {
    expect(() =>
      resolveTestApiBaseUrl({
        argv: ['--joy-media-test-mode'],
        env: { JOY_MEDIA_TEST_API_BASE_URL: 'not a URL' },
      }),
    ).toThrow(/must be a valid URL/);
  });

  it.each([
    'https://media.example.test/api',
    'http://127.0.0.1:4174/api',
    'http://user:synthetic-fixture-password-01@127.0.0.1:4174',
    'http://127.0.0.1:4174/?token=secret',
  ])('fails closed for an invalid test endpoint: %s', (endpoint) => {
    expect(() =>
      resolveTestApiBaseUrl({
        argv: ['--joy-media-test-mode'],
        env: { JOY_MEDIA_TEST_API_BASE_URL: endpoint },
      }),
    ).toThrow(/loopback HTTP origin/);
  });
});

describe('resolveTestDownloadDirectory', () => {
  const userDataDirectory = path.join(tmpdir(), 'joy-media-profile');
  const downloadDirectory = path.join(userDataDirectory, 'downloads');

  it('requires desktop test mode and confines test downloads to the disposable profile', () => {
    expect(
      resolveTestDownloadDirectory({
        argv: ['--joy-media-test-mode'],
        env: { JOY_MEDIA_TEST_DOWNLOAD_DIRECTORY: downloadDirectory },
        userDataDirectory,
      }),
    ).toBe(downloadDirectory);
    expect(
      resolveTestDownloadDirectory({
        argv: [],
        env: { JOY_MEDIA_TEST_DOWNLOAD_DIRECTORY: path.join(tmpdir(), 'Downloads') },
        userDataDirectory,
      }),
    ).toBeUndefined();
  });

  it('ignores the test flag when no download directory is configured', () => {
    expect(
      resolveTestDownloadDirectory({
        argv: ['--joy-media-test-mode'],
        env: {},
        userDataDirectory,
      }),
    ).toBeUndefined();
  });

  it.each([path.join(tmpdir(), 'Downloads'), userDataDirectory, 'downloads'])(
    'rejects configured download paths outside the disposable profile: %s',
    (directory) => {
      expect(() =>
        resolveTestDownloadDirectory({
          argv: ['--joy-media-test-mode'],
          env: { JOY_MEDIA_TEST_DOWNLOAD_DIRECTORY: directory },
          userDataDirectory,
        }),
      ).toThrow(/inside the disposable user-data directory/);
    },
  );
});
