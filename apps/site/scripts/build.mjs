// Builds the static site into apps/site/dist (Cloudflare Pages output).
//
// Environment:
//   SITE_RELEASE_TAG   release tag the site describes (default DEFAULT_RELEASE_TAG, currently v1.2.2)
//   SITE_SHA256SUMS    path to that tag's staged SHA256SUMS.txt. Unset: the committed copy in
//                      apps/site/release/<tag>/SHA256SUMS.txt is used, and if that is missing too the hash
//                      cells stay as explicit placeholders (build.txt says hash_source=placeholder).
//   SITE_REQUIRE_SUMS  when "1" or "true" (or with --require-sums), abort if no real SHA256SUMS.txt exists
//                      for the target tag so a pre-release placeholder site cannot be published by mistake.
//   SITE_COMMIT        site commit recorded in build.txt (default: git HEAD, else "unknown")
// Argument:
//   --out <dir>        output folder (default apps/site/dist)
//   --require-sums     fail closed if SHA256SUMS.txt is missing for SITE_RELEASE_TAG

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderSite } from '../src/render.mjs';
import { DEFAULT_RELEASE_TAG, assertReleaseTag, parseSha256Sums } from '../src/release.mjs';

const siteDir = join(dirname(fileURLToPath(import.meta.url)), '..');
// `--out <dir>` writes the site somewhere else (relative to the current folder). apps/account-web uses it so that
// its `build` script publishes this static landing page and never the retired account page.
const outFlag = process.argv.indexOf('--out');
const outDir =
  outFlag >= 0 && process.argv[outFlag + 1]
    ? resolve(process.cwd(), process.argv[outFlag + 1])
    : join(siteDir, 'dist');
const requireSums =
  process.argv.includes('--require-sums') ||
  process.env.SITE_REQUIRE_SUMS === '1' ||
  process.env.SITE_REQUIRE_SUMS === 'true';

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: siteDir, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

const tag = assertReleaseTag(process.env.SITE_RELEASE_TAG ?? DEFAULT_RELEASE_TAG);
const commit = process.env.SITE_COMMIT?.trim() || gitHead();

let sums = null;
let sumsSha256 = null;
// Without SITE_SHA256SUMS, look up only the exact target tag's committed SHA256SUMS.txt
// (apps/site/release/<tag>/SHA256SUMS.txt). Never fall back to another release tag's checksums.
const committedSums = join(siteDir, 'release', tag, 'SHA256SUMS.txt');
const sumsPath = process.env.SITE_SHA256SUMS ?? (existsSync(committedSums) ? committedSums : null);
if (sumsPath) {
  const raw = readFileSync(sumsPath);
  sums = parseSha256Sums(raw.toString('utf8'), tag);
  sumsSha256 = createHash('sha256').update(raw).digest('hex');
} else if (requireSums) {
  throw new Error(
    `Refusing to build publishable site for ${tag}: no SHA256SUMS.txt supplied via SITE_SHA256SUMS or committed at release/${tag}/SHA256SUMS.txt.`,
  );
}

const files = renderSite({ tag, commit, sums, sumsSha256 });

rmSync(outDir, { recursive: true, force: true });
for (const [path, contents] of Object.entries(files)) {
  const target = join(outDir, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents, 'utf8');
}

// Plain static hosts serve /download as /download/index.html, while Cloudflare Pages
// serves it from download.html. Write both, from the same text, so every host resolves the clean paths.
for (const [path, contents] of Object.entries(files)) {
  if (!path.endsWith('.html') || path === 'index.html' || path === '404.html') continue;
  const target = join(outDir, path.slice(0, -'.html'.length), 'index.html');
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents, 'utf8');
}

// Static images (real screenshots of the app) are copied as they are.
cpSync(join(siteDir, 'assets'), outDir, { recursive: true });

console.log(
  `site built: ${Object.keys(files).length} files, release ${tag}, commit ${commit}, hashes ${sums ? 'from SHA256SUMS.txt' : 'PLACEHOLDER (pre-release; no SHA256SUMS.txt supplied)'}`,
);
