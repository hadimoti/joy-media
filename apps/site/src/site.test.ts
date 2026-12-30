import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PAGE_FILES, renderSite } from './render.mjs';
import {
  DEFAULT_RELEASE_TAG,
  HISTORICAL_RELEASE_TAGS,
  PLACEHOLDER_HASH,
  REPOSITORY_URL,
  downloadUrl,
  parseSha256Sums,
  payloadNames,
  toPersianDigits,
  versionNumber,
} from './release.mjs';

const TAG = DEFAULT_RELEASE_TAG;
const NAMES = payloadNames(TAG);
const HERE = dirname(fileURLToPath(import.meta.url));
const SITE_DIR = join(HERE, '..');
const BUILD_SCRIPT = join(SITE_DIR, 'scripts', 'build.mjs');

/** A SHA256SUMS.txt with distinct, valid hashes for the payload set (unit-test fixture only). */
function sumsText(names: string[] = NAMES): string {
  return names.map((name, index) => `${String(index + 1).repeat(64)}  ${name}`).join('\n') + '\n';
}

function build(sums?: string, tag: string = TAG, commit = 'abc123def456') {
  if (sums === undefined) return renderSite({ tag, commit });
  const parsed = parseSha256Sums(sums, tag);
  return renderSite({ tag, commit, sums: parsed, sumsSha256: 'f'.repeat(64) });
}

function hrefs(html: string): string[] {
  return [...html.matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
}

describe('parseSha256Sums (PLAN-v4 7b)', () => {
  it('accepts a file whose names equal the payload set', () => {
    const parsed = parseSha256Sums(sumsText(), TAG);
    expect([...parsed.keys()].sort()).toEqual([...NAMES].sort());
    expect(parsed.get('joy-media-setup.exe')).toBe('1'.repeat(64));
    expect(parsed.get('joy-media.exe')).toBe('3'.repeat(64));
  });

  it('rejects a missing payload name', () => {
    expect(() => parseSha256Sums(sumsText(NAMES.slice(1)), TAG)).toThrow(/do not match/);
  });

  it('rejects an extra name', () => {
    expect(() => parseSha256Sums(sumsText([...NAMES, 'extra.bin']), TAG)).toThrow(/do not match/);
  });

  it('rejects a line that lists SHA256SUMS.txt itself', () => {
    const text = sumsText() + `${'a'.repeat(64)}  SHA256SUMS.txt\n`;
    expect(() => parseSha256Sums(text, TAG)).toThrow(/must not list itself/);
  });

  it('rejects uppercase or non-hex hashes', () => {
    const upper = sumsText().replace(/^1{64}/, 'A'.repeat(64));
    expect(() => parseSha256Sums(upper, TAG)).toThrow(/lowercase hex/);
    const short = sumsText().replace(/^1{64}/, '1'.repeat(63));
    expect(() => parseSha256Sums(short, TAG)).toThrow(/lowercase hex/);
  });

  it('rejects a duplicate entry', () => {
    const text = sumsText() + sumsText().split('\n')[0] + '\n';
    expect(() => parseSha256Sums(text, TAG)).toThrow(/more than once/);
  });

  it('rejects historical v1.2.1 SHA256SUMS.txt when validated against v1.2.2', () => {
    const v121Sums = readFileSync(join(SITE_DIR, 'release', 'v1.2.1', 'SHA256SUMS.txt'), 'utf8');
    expect(() => parseSha256Sums(v121Sums, 'v1.2.2')).toThrow(/do not match/);
  });
});

describe('release tag and download links', () => {
  it('defaults to the version in apps/site/package.json (v1.2.5)', () => {
    const pkg = JSON.parse(readFileSync(join(SITE_DIR, 'package.json'), 'utf8')) as {
      version: string;
    };
    expect(DEFAULT_RELEASE_TAG).toBe(`v${pkg.version}`);
    expect(DEFAULT_RELEASE_TAG).toBe('v1.2.5');
  });

  it('rejects tags that are not vX.Y.Z', () => {
    expect(() => renderSite({ tag: 'latest', commit: 'x' })).toThrow(/v1\.2\.5/);
    expect(() => renderSite({ tag: '1.1.0', commit: 'x' })).toThrow(/v1\.2\.5/);
  });

  it('builds tag-specific GitHub URLs, never /latest/download/', () => {
    for (const name of NAMES) {
      const url = downloadUrl(TAG, name);
      expect(url).toBe(`${REPOSITORY_URL}/releases/download/${TAG}/${name}`);
      expect(url).not.toContain('/latest/');
    }
  });

  it('renders the target tag dynamically across English and Persian markup with zero stale v1.2.1/v1.2.3 leakage', () => {
    const files = build();
    const faVersion = toPersianDigits(versionNumber(TAG));
    for (const [path, html] of Object.entries(files).filter(([key]) => key.endsWith('.html'))) {
      expect(html, `${path} brand badge`).toContain(`<span class="brand-badge">${TAG}</span>`);
      expect(html, `${path} must not leak v1.2.1`).not.toContain('v1.2.1');
      expect(html, `${path} must not leak ۱.۲.۱`).not.toContain('۱.۲.۱');
      expect(html, `${path} must not leak v1.2.3`).not.toContain('v1.2.3');
      expect(html, `${path} must not leak ۱.۲.۳`).not.toContain('۱.۲.۳');
    }
    expect(files['index.html']).toContain(`Release ${TAG}`);
    expect(files['index.html']).toContain(`aria-label="${TAG} highlights"`);
    expect(files['index.html']).toContain('40× Color Grading');
    expect(files['index.html']).toContain('8.7× compositor');
    expect(files['index.html']).toContain('AppImage');
    expect(files['index.html']).toContain('10 live QA fixes');
    expect(files['fa.html']).toContain(`نسخه ${TAG}`);
    expect(files['fa.html']).toContain(`نسخه ${faVersion}`);
    expect(files['fa.html']).toContain('AppImage');
    expect(files['fa.html']).toContain('۴۰×');
    expect(files['fa.html']).toContain('۸.۷×');
    expect(files['download.html']).toContain('Linux Desktop, CLI &amp; Worker');
  });
});

describe('placeholder build (no SHA256SUMS.txt supplied)', () => {
  const files = build();

  it('marks every hash cell as a placeholder and never shows a digest', () => {
    const html = files['download.html'];
    expect(html.match(/data-sha256-state="placeholder"/g)).toHaveLength(NAMES.length);
    expect(html).not.toMatch(/data-sha256-state="published"/);
    expect(html).toContain(`${PLACEHOLDER_HASH}: available after ${TAG} is tagged`);
    expect(html).toContain('not published yet');
    expect(html).toContain('checksums pending release publication');
  });

  it('records hash_source=placeholder, explicit release tag, and explicit commit in build.txt', () => {
    expect(files['build.txt']).toContain('hash_source=placeholder');
    expect(files['build.txt']).toContain(`release_tag=${TAG}`);
    expect(files['build.txt']).toContain('site_commit=abc123def456');
    expect(files['build.txt']).not.toContain('sha256sums_sha256=');
  });

  it('links every payload file to its tag-specific URL', () => {
    const links = hrefs(files['download.html']).filter((href) =>
      href.includes('/releases/download/'),
    );
    // The page may link a file more than once (a button and the table row), but never anything else.
    expect([...new Set(links)].sort()).toEqual(NAMES.map((name) => downloadUrl(TAG, name)).sort());
  });
});

describe('published build (SHA256SUMS.txt supplied)', () => {
  const text = sumsText();
  const files = build(text);

  it('shows each displayed hash equal to that tag line', () => {
    const parsed = parseSha256Sums(text, TAG);
    for (const name of NAMES) {
      expect(files['download.html']).toContain(
        `<code data-sha256-state="published">${parsed.get(name)}</code>`,
      );
    }
    expect(files['download.html']).not.toContain('data-sha256-state="placeholder"');
    expect(files['download.html']).toContain(`Verified payload files in ${TAG}`);
  });

  it('records the SHA256SUMS.txt digest in build.txt', () => {
    expect(files['build.txt']).toContain('hash_source=SHA256SUMS.txt');
    expect(files['build.txt']).toContain(`sha256sums_sha256=${'f'.repeat(64)}`);
  });

  it('refuses sums without their digest', () => {
    expect(() =>
      renderSite({ tag: TAG, commit: 'x', sums: parseSha256Sums(text, TAG), sumsSha256: null }),
    ).toThrow(/sumsSha256 must be given/);
  });
});

describe('release records and build script truthfulness', () => {
  it('keeps all historical release SHA256SUMS.txt records intact and valid', () => {
    for (const historicalTag of HISTORICAL_RELEASE_TAGS) {
      const sumsFile = join(SITE_DIR, 'release', historicalTag, 'SHA256SUMS.txt');
      expect(existsSync(sumsFile), `${historicalTag} SHA256SUMS.txt exists`).toBe(true);
      const text = readFileSync(sumsFile, 'utf8');
      expect([...parseSha256Sums(text, historicalTag).keys()].sort()).toEqual(
        [...payloadNames(historicalTag)].sort(),
      );
    }
  });

  it('handles current release target honestly (pre-release placeholder or verified distinct hashes)', () => {
    const currentSumsFile = join(SITE_DIR, 'release', TAG, 'SHA256SUMS.txt');
    if (existsSync(currentSumsFile)) {
      const currentText = readFileSync(currentSumsFile, 'utf8');
      const currentMap = parseSha256Sums(currentText, TAG);
      expect([...currentMap.keys()].sort()).toEqual([...NAMES].sort());
      // Guard against accidentally copying historical hashes into v1.2.5.
      for (const prevTag of ['v1.2.1', 'v1.2.2', 'v1.2.3']) {
        const prevText = readFileSync(join(SITE_DIR, 'release', prevTag, 'SHA256SUMS.txt'), 'utf8');
        const prevHashes = new Set(parseSha256Sums(prevText, prevTag).values());
        for (const [name, hash] of currentMap.entries()) {
          expect(prevHashes.has(hash), `${name} must not reuse a ${prevTag} hash`).toBe(false);
        }
      }
      return;
    }

    // Pre-release state: build script must emit explicit placeholder state and never fall back to a previous tag.
    const outDir = mkdtempSync(join(tmpdir(), 'joy-site-v125-'));
    try {
      execFileSync(process.execPath, [BUILD_SCRIPT, '--out', outDir], {
        cwd: SITE_DIR,
        env: {
          ...process.env,
          SITE_RELEASE_TAG: TAG,
          SITE_COMMIT: 'deadbeef1234',
        },
        stdio: 'pipe',
      });
      const buildTxt = readFileSync(join(outDir, 'build.txt'), 'utf8');
      expect(buildTxt).toContain(`release_tag=${TAG}`);
      expect(buildTxt).toContain('site_commit=deadbeef1234');
      expect(buildTxt).toContain('hash_source=placeholder');
      expect(buildTxt).not.toContain('sha256sums_sha256=');

      const downloadHtml = readFileSync(join(outDir, 'download.html'), 'utf8');
      expect(downloadHtml.match(/data-sha256-state="placeholder"/g)).toHaveLength(NAMES.length);
      expect(downloadHtml).not.toContain('v1.2.1');
      expect(downloadHtml).not.toContain('v1.2.3');

      // Publish guard must fail closed when checksums are required but not yet published.
      expect(() =>
        execFileSync(process.execPath, [BUILD_SCRIPT, '--out', outDir, '--require-sums'], {
          cwd: SITE_DIR,
          env: {
            ...process.env,
            SITE_RELEASE_TAG: TAG,
            SITE_COMMIT: 'deadbeef1234',
          },
          stdio: 'pipe',
        }),
      ).toThrow();
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('builds a historical tagged release with explicit tag/commit and its published checksums', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'joy-site-v121-'));
    try {
      execFileSync(process.execPath, [BUILD_SCRIPT, '--out', outDir, '--require-sums'], {
        cwd: SITE_DIR,
        env: {
          ...process.env,
          SITE_RELEASE_TAG: 'v1.2.1',
          SITE_COMMIT: 'cafebabe5678',
        },
        stdio: 'pipe',
      });
      const buildTxt = readFileSync(join(outDir, 'build.txt'), 'utf8');
      expect(buildTxt).toContain('release_tag=v1.2.1');
      expect(buildTxt).toContain('site_commit=cafebabe5678');
      expect(buildTxt).toContain('hash_source=SHA256SUMS.txt');
      expect(buildTxt).toMatch(/^sha256sums_sha256=[0-9a-f]{64}$/m);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('builds the landing page from apps/account-web, never the retired account page', () => {
    const pkg = JSON.parse(
      readFileSync(join(SITE_DIR, '..', 'account-web', 'package.json'), 'utf8'),
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts.build).toContain('site/scripts/build.mjs');
    expect(pkg.scripts.build).not.toContain('vite');
  });
});

describe('static checks (PLAN-v4 7e, source and build)', () => {
  const files = build();
  const markup = Object.entries(files).filter(([path]) => path.endsWith('.html'));

  it('contains no fetch, XHR, beacon, form, WebSocket or script', () => {
    for (const [path, html] of markup) {
      expect(html, path).not.toMatch(/fetch\(/);
      expect(html, path).not.toMatch(/XMLHttpRequest/);
      expect(html, path).not.toMatch(/sendBeacon/);
      expect(html, path).not.toMatch(/<form/i);
      expect(html, path).not.toMatch(/WebSocket/);
      expect(html, path).not.toMatch(/<script/i);
    }
  });

  it('loads only same-site images from /img/ and videos from /video/ with appropriate alt/poster attributes', () => {
    const assets = join(SITE_DIR, 'assets');
    for (const [path, html] of markup) {
      for (const tagText of html.match(/<[a-z]+[^>]*\ssrc=[^>]*>/gi) ?? []) {
        const src = /\ssrc="([^"]+)"/.exec(tagText)?.[1] ?? '';
        if (/^<source\s/i.test(tagText)) {
          expect(src.startsWith('/video/'), `${path} video source ${src}`).toBe(true);
          expect(existsSync(join(assets, src.slice(1))), `${path} video ${src} exists`).toBe(true);
          continue;
        }
        expect(tagText, path).toMatch(/^<img\s/);
        expect(src.startsWith('/img/'), `${path} image ${src}`).toBe(true);
        if (src === '/img/joy-media-mark.png') {
          expect(tagText).toMatch(/\salt=""/u);
          expect(tagText).toMatch(/\saria-hidden="true"/u);
        } else {
          expect(/\salt="[^"]{8,}"/.test(tagText), `${path} image ${src} needs a description`).toBe(
            true,
          );
        }
        expect(existsSync(join(assets, src.slice(1))), `${path} image ${src} exists`).toBe(true);
      }
      for (const posterMatch of html.matchAll(/<video[^>]*\sposter="([^"]+)"/gi)) {
        const poster = posterMatch[1] ?? '';
        expect(poster.startsWith('/img/'), `${path} video poster ${poster}`).toBe(true);
        expect(existsSync(join(assets, poster.slice(1))), `${path} poster ${poster} exists`).toBe(
          true,
        );
      }
    }
  });

  it('has no account, sign-in or billing wording on any page', () => {
    for (const [path, html] of markup) {
      expect(html, path).not.toMatch(
        /sign in \/ account|manage account|account &amp; devices|subscription/i,
      );
    }
  });

  it('serves no /api routes and links to none', () => {
    for (const [path, html] of markup) {
      for (const href of hrefs(html)) {
        expect(href.startsWith('/api'), `${path} links to ${href}`).toBe(false);
      }
    }
  });

  it('allows only GitHub-repository links externally, and internal links resolve', () => {
    const served = new Set(Object.keys(files));
    const assets = join(SITE_DIR, 'assets');
    for (const [path, html] of markup) {
      for (const href of hrefs(html)) {
        if (href.startsWith('#')) {
          expect(html.includes(`id="${href.slice(1)}"`), `${path} fragment ${href}`).toBe(true);
        } else if (href.startsWith('https://')) {
          expect(href.startsWith(REPOSITORY_URL), `${path} external link ${href}`).toBe(true);
        } else if (href.startsWith('/')) {
          const target = href.split('#')[0];
          const page =
            target === '/' ? 'index.html' : (PAGE_FILES as Record<string, string>)[target];
          const asset = target.slice(1);
          const resolves =
            page !== undefined
              ? served.has(page)
              : served.has(asset) || (asset.startsWith('img/') && existsSync(join(assets, asset)));
          expect(resolves, `${path} internal link ${href}`).toBe(true);
        } else {
          throw new Error(`${path} has a link that is neither internal nor https: ${href}`);
        }
      }
    }
  });

  it('sends a strict CSP without scripts, plus media-src self and nosniff', () => {
    expect(files['_headers']).toContain("script-src 'none'");
    expect(files['_headers']).toContain("media-src 'self'");
    expect(files['_headers']).toContain("connect-src 'none'");
    expect(files['_headers']).toContain('X-Content-Type-Options: nosniff');
  });

  it('includes a static Persian RTL landing page at /fa with self-hosted Vazirmatn font and hero logo', () => {
    const assets = join(SITE_DIR, 'assets');
    expect(files['fa.html']).toContain('<html lang="fa" dir="rtl">');
    expect(files['fa.html']).toContain('/video/joy-media-v123-showcase.webm');
    expect(files['fa.html']).toContain('class="hero-logo"');
    expect(files['fa.html']).toContain('همه نسخه‌ها');
    expect(files['index.html']).toContain('class="hero-logo"');
    expect(files['site.css']).toContain('/fonts/Vazirmatn-VF.woff2');
    expect(existsSync(join(assets, 'fonts', 'Vazirmatn-VF.woff2'))).toBe(true);
  });

  it('has a 404 page that is not the home page', () => {
    expect(files['404.html']).toContain('Page not found');
  });

  it('rejects misleading Telegram privacy/capability claims and states accurate transport, ACP/Qwen limits, and /approve modes in EN and FA', () => {
    const misleadingPatterns = [
      /local-only Telegram/i,
      /strictly replies-only/i,
      /replies-only session continuation/i,
      /zero project mutation access/i,
      /cannot (?:approve|mutate|change) (?:a )?project/i,
      /auto-apply non-destructive edits in this session/i,
      /فقط پاسخ‌گو/u,
      /بدون اجازه تغییر پروژه/u,
    ];
    for (const [path, html] of markup) {
      for (const pattern of misleadingPatterns) {
        expect(html, `${path} must not contain misleading claim ${pattern}`).not.toMatch(pattern);
      }
    }

    // English pages accurately disclose Telegram transport, Qwen/ACP limits, and /approve all destructive timeline vs coding exclusion
    expect(files['index.html']).toContain('/rc');
    expect(files['index.html']).toContain('Telegram servers');
    expect(files['index.html']).toContain('destructive timeline edits');
    expect(files['index.html']).toContain('destructive coding actions still require approval');
    expect(files['index.html']).toContain('/undo');

    expect(files['providers.html']).toContain('Qwen Code');
    expect(files['providers.html']).toContain('fail closed');
    expect(files['providers.html']).toContain('/approve off');
    expect(files['providers.html']).toContain('/approve auto');
    expect(files['providers.html']).toContain('/approve all');
    expect(files['providers.html']).toContain('destructive timeline edits');
    expect(files['providers.html']).toContain('destructive coding actions remain excluded');
    expect(files['providers.html']).toContain('/undo');

    expect(files['privacy.html']).toContain('api.telegram.org');
    expect(files['privacy.html']).toContain('OS-encrypted local vault');
    expect(files['privacy.html']).toContain('Telegram servers');
    expect(files['privacy.html']).toContain('diffs, action summaries, and approval details');

    // Persian RTL page accurately discloses Telegram transport, Qwen/ACP limits, and /approve modes
    expect(files['fa.html']).toContain('/rc');
    expect(files['fa.html']).toContain('سرورهای تلگرام');
    expect(files['fa.html']).toContain('Qwen Code');
    expect(files['fa.html']).toContain('/approve off');
    expect(files['fa.html']).toContain('/approve auto');
    expect(files['fa.html']).toContain('/approve all');
    expect(files['fa.html']).toContain('ویرایش‌های مخرب تایم‌لاین');
    expect(files['fa.html']).toContain('اقدامات مخرب کدنویسی همچنان نیازمند تأیید هستند');
    expect(files['fa.html']).toContain('/undo');
  });
});
