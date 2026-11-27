import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../cli.js';

describe('asset library pagination', () => {
  it('rejects paging flags before dispatching other asset actions', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (const action of ['import', 'relink', 'inspect']) {
        await runCli(['assets', action, '--limit', '1']);
        expect(error.mock.calls.at(-1)?.join(' ')).toContain(
          '--limit and --cursor are supported only by assets list',
        );
        error.mockClear();
      }
    } finally {
      error.mockRestore();
    }
  });
  it('pages a filtered catalog and refuses a cursor after the catalog changes', async () => {
    const library = mkdtempSync(join(tmpdir(), 'joy-assets-page-'));
    const catalog = {
      assets: ['a', 'b', 'c'].map((id) => ({
        id,
        kind: 'image',
        bytes: 1,
        displayName: `Cover ${id}`,
        relativePath: `${id}.png`,
      })),
    };
    const file = join(library, 'catalog.json');
    writeFileSync(file, JSON.stringify(catalog));
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await runCli(['assets', 'list', '--library', library, '--json'])).toBe(0);
      expect(Array.isArray(JSON.parse(String(output.mock.calls.at(-1)?.[0])))).toBe(true);
      output.mockClear();
      expect(
        await runCli([
          'assets',
          'list',
          '--search',
          'cover',
          '--limit',
          '2',
          '--library',
          library,
          '--json',
        ]),
      ).toBe(0);
      const first = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
      expect(first.assets.map((item: { id: string }) => item.id)).toEqual(['a', 'b']);
      expect(first.nextCursor).toBeTruthy();
      output.mockClear();
      expect(
        await runCli([
          'assets',
          'list',
          '--search',
          'different',
          '--cursor',
          first.nextCursor,
          '--library',
          library,
          '--json',
        ]),
      ).toBe(1);
      expect(JSON.parse(String(output.mock.calls.at(-1)?.[0])).code).toBe('stale_cursor');
      output.mockClear();
      expect(
        await runCli(['assets', 'list', '--cursor', '!!!', '--library', library, '--json']),
      ).toBe(2);
      expect(JSON.parse(String(output.mock.calls.at(-1)?.[0])).code).toBe('invalid_cursor');
      output.mockClear();
      expect(
        await runCli([
          'assets',
          'list',
          '--search',
          'cover',
          '--limit',
          '2',
          '--cursor',
          first.nextCursor,
          '--library',
          library,
          '--json',
        ]),
      ).toBe(0);
      const second = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
      expect(second.assets.map((item: { id: string }) => item.id)).toEqual(['c']);
      expect(second.nextCursor).toBeNull();
      catalog.assets.push({
        id: 'd',
        kind: 'image',
        bytes: 1,
        displayName: 'Cover d',
        relativePath: 'd.png',
      });
      writeFileSync(file, JSON.stringify(catalog));
      output.mockClear();
      expect(
        await runCli([
          'assets',
          'list',
          '--search',
          'cover',
          '--limit',
          '2',
          '--cursor',
          first.nextCursor,
          '--library',
          library,
          '--json',
        ]),
      ).toBe(1);
      expect(JSON.parse(String(output.mock.calls.at(-1)?.[0])).code).toBe('stale_cursor');
    } finally {
      output.mockRestore();
    }
  });
});
