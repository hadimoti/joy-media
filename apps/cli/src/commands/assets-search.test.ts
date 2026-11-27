import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../cli.js';

describe('asset library text search', () => {
  it('refuses search on other asset actions or blank search text', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runCli(['assets', 'import', '--search', 'x'])).toBe(2);
      expect(await runCli(['assets', 'list', '--search', '  '])).toBe(2);
      expect(error).toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
  it('filters names and IDs case-insensitively while retaining the kind filter', async () => {
    const library = mkdtempSync(join(tmpdir(), 'joy-assets-search-'));
    writeFileSync(
      join(library, 'catalog.json'),
      JSON.stringify({
        assets: [
          {
            id: 'cover-one',
            kind: 'image',
            bytes: 1,
            displayName: 'سلام Cover',
            relativePath: 'a.png',
          },
          {
            id: 'music-one',
            kind: 'audio',
            bytes: 2,
            displayName: 'COVER Music',
            relativePath: 'b.wav',
          },
          { id: 'other', kind: 'image', bytes: 3, displayName: 'Different', relativePath: 'c.png' },
        ],
      }),
    );
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(
        await runCli([
          'assets',
          'list',
          '--search',
          'cover',
          '--kind',
          'image',
          '--library',
          library,
          '--json',
        ]),
      ).toBe(0);
      expect(
        JSON.parse(String(output.mock.calls.at(-1)?.[0])).map((asset: { id: string }) => asset.id),
      ).toEqual(['cover-one']);
      output.mockClear();
      expect(
        await runCli(['assets', 'list', '--search', 'MUSIC-ONE', '--library', library, '--json']),
      ).toBe(0);
      expect(
        JSON.parse(String(output.mock.calls.at(-1)?.[0])).map((asset: { id: string }) => asset.id),
      ).toEqual(['music-one']);
    } finally {
      output.mockRestore();
    }
  });
});
