import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
      rmSync(library, { recursive: true, force: true });
    }
  });

  it('preserves pagination parity across pages when invalid, escaping, or junction entries are interleaved or trailing', async () => {
    const library = mkdtempSync(join(tmpdir(), 'joy-assets-lazy-parity-'));
    const outside = mkdtempSync(join(tmpdir(), 'joy-assets-lazy-outside-'));
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      mkdirSync(join(library, 'images'), { recursive: true });
      writeFileSync(join(library, 'images', 'v1.png'), 'ok');
      writeFileSync(join(library, 'images', 'v2.png'), 'ok');
      writeFileSync(join(library, 'images', 'v3.png'), 'ok');
      writeFileSync(join(outside, 'secret.png'), 'outside');
      symlinkSync(outside, join(library, 'images', 'linked-out'), 'junction');

      const catalog = {
        assets: [
          {
            id: 'valid-1',
            kind: 'image',
            bytes: 2,
            displayName: 'Alpha',
            relativePath: 'images/v1.png',
          },
          {
            id: 'escape-rel',
            kind: 'image',
            bytes: 2,
            displayName: 'Bad Relative',
            relativePath: '../escape.png',
          },
          {
            id: 'valid-2',
            kind: 'image',
            bytes: 2,
            displayName: 'Beta',
            relativePath: 'images/v2.png',
          },
          {
            id: 'escape-junction',
            kind: 'image',
            bytes: 2,
            displayName: 'Bad Junction',
            relativePath: 'images/linked-out/secret.png',
          },
          {
            id: 'valid-3',
            kind: 'image',
            bytes: 2,
            displayName: 'Gamma',
            relativePath: 'images/v3.png',
          },
          {
            id: 'trailing-escape',
            kind: 'image',
            bytes: 2,
            displayName: 'Trailing Bad',
            relativePath: '../trailing.png',
          },
        ],
      };
      writeFileSync(join(library, 'catalog.json'), JSON.stringify(catalog));

      // Page 1 (limit 2): must return valid-1, valid-2 and a nextCursor (valid-3 follows).
      expect(await runCli(['assets', 'list', '--limit', '2', '--library', library, '--json'])).toBe(
        0,
      );
      const page1 = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
      expect(page1.assets.map((item: { id: string }) => item.id)).toEqual(['valid-1', 'valid-2']);
      expect(page1.nextCursor).toBeTruthy();

      // Page 2 (limit 2): must return [valid-3] and nextCursor === null (trailing-escape is rejected).
      output.mockClear();
      expect(
        await runCli([
          'assets',
          'list',
          '--limit',
          '2',
          '--cursor',
          page1.nextCursor,
          '--library',
          library,
          '--json',
        ]),
      ).toBe(0);
      const page2 = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
      expect(page2.assets.map((item: { id: string }) => item.id)).toEqual(['valid-3']);
      expect(page2.nextCursor).toBeNull();

      // Kind filter change invalidates cursor cleanly.
      output.mockClear();
      expect(
        await runCli([
          'assets',
          'list',
          '--kind',
          'image',
          '--cursor',
          page1.nextCursor,
          '--library',
          library,
          '--json',
        ]),
      ).toBe(1);
      expect(JSON.parse(String(output.mock.calls.at(-1)?.[0])).code).toBe('stale_cursor');
    } finally {
      output.mockRestore();
      error.mockRestore();
      rmSync(library, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('supports Persian and Unicode NFC/NFD search queries with pagination', async () => {
    const library = mkdtempSync(join(tmpdir(), 'joy-assets-lazy-nfc-'));
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      mkdirSync(join(library, 'audio'), { recursive: true });
      writeFileSync(join(library, 'audio', 'fa1.wav'), 'ok');
      writeFileSync(join(library, 'audio', 'fa2.wav'), 'ok');
      writeFileSync(join(library, 'audio', 'cafe.wav'), 'ok');
      writeFileSync(
        join(library, 'catalog.json'),
        JSON.stringify({
          assets: [
            {
              id: 'fa-1',
              kind: 'audio',
              bytes: 2,
              displayName: 'صدای فارسی اول'.normalize('NFC'),
              relativePath: 'audio/fa1.wav',
            },
            {
              id: 'fa-2',
              kind: 'audio',
              bytes: 2,
              displayName: 'صدای فارسی دوم'.normalize('NFC'),
              relativePath: 'audio/fa2.wav',
            },
            {
              id: 'cafe-1',
              kind: 'audio',
              bytes: 2,
              displayName: 'Café Ambience'.normalize('NFC'),
              relativePath: 'audio/cafe.wav',
            },
          ],
        }),
      );

      expect(
        await runCli([
          'assets',
          'list',
          '--search',
          'فارسی'.normalize('NFD'),
          '--limit',
          '1',
          '--library',
          library,
          '--json',
        ]),
      ).toBe(0);
      const p1 = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
      expect(p1.assets.map((item: { id: string }) => item.id)).toEqual(['fa-1']);
      expect(p1.nextCursor).toBeTruthy();

      output.mockClear();
      expect(
        await runCli([
          'assets',
          'list',
          '--search',
          'فارسی'.normalize('NFD'),
          '--limit',
          '1',
          '--cursor',
          p1.nextCursor,
          '--library',
          library,
          '--json',
        ]),
      ).toBe(0);
      const p2 = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
      expect(p2.assets.map((item: { id: string }) => item.id)).toEqual(['fa-2']);
      expect(p2.nextCursor).toBeNull();

      output.mockClear();
      expect(
        await runCli([
          'assets',
          'list',
          '--search',
          'café'.normalize('NFD'),
          '--limit',
          '5',
          '--library',
          library,
          '--json',
        ]),
      ).toBe(0);
      const cafe = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
      expect(cafe.assets.map((item: { id: string }) => item.id)).toEqual(['cafe-1']);
      expect(cafe.nextCursor).toBeNull();
    } finally {
      output.mockRestore();
      rmSync(library, { recursive: true, force: true });
    }
  });
});
