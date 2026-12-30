// Renders the whole static site to a map of output path to file contents. Pure: the build script
// writes the map to dist/, and the tests read the same map. The site has no scripts, forms, cookies,
// analytics, /api calls or payment links (PLAN-v4 section 7a).

import { createHash } from 'node:crypto';
import {
  PLACEHOLDER_HASH,
  REPOSITORY_URL,
  assertReleaseTag,
  downloadUrl,
  payloadNames,
  toPersianDigits,
  versionNumber,
} from './release.mjs';

/** Links in the page header. Everything else is in the footer. */
export const NAV = [
  ['/download', 'Download'],
  ['/providers', 'AI & ACP'],
  ['/fa', 'فارسی'],
  [REPOSITORY_URL, 'GitHub'],
];

const NAV_FA = [
  ['/download', 'دانلود'],
  ['/providers', 'هوش مصنوعی و ACP'],
  ['/', 'English'],
  [REPOSITORY_URL, 'گیت‌هاب'],
];

/** Links in the footer. */
const FOOTER_NAV = [
  ['/providers', 'AI & ACP Harnesses'],
  ['/privacy', 'Privacy'],
  ['/source', 'Source and licence'],
  ['/fa', 'نسخه فارسی'],
  [`${REPOSITORY_URL}/releases`, 'All releases'],
];

const FOOTER_NAV_FA = [
  ['/providers', 'هوش مصنوعی و ACP'],
  ['/privacy', 'حریم خصوصی'],
  ['/source', 'سورس و مجوز'],
  ['/', 'English'],
  [`${REPOSITORY_URL}/releases`, 'همه نسخه‌ها'],
];

/** Clean path to output file. */
export const PAGE_FILES = {
  '/': 'index.html',
  '/fa': 'fa.html',
  '/download': 'download.html',
  '/providers': 'providers.html',
  '/privacy': 'privacy.html',
  '/source': 'source.html',
};

/**
 * @param {unknown} value
 * @returns {string} HTML-escaped text
 */
function esc(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * @param {{ tag: string, title: string, active?: string, body: string, lang?: 'en' | 'fa', dir?: 'ltr' | 'rtl', description?: string, cssFile?: string }} options
 * @returns {string} a complete HTML document
 */
function layout({
  tag,
  title,
  active,
  body,
  lang = 'en',
  dir = 'ltr',
  description = `JOY Media ${tag} is a free, local-first video editor, headless CLI, worker, and agentic MCP studio for Windows, Linux (.tar.gz/.deb/AppImage), and macOS. Up to 40× Color Grading and 8.7× compositor speedups, 10 live QA fixes, local Strata & WanGP bridges, native Persian RTL, and 36 local ACP harnesses.`,
  cssFile = CSS_FILE,
}) {
  const navItems = lang === 'fa' ? NAV_FA : NAV;
  const nav = navItems
    .map(
      ([href, label]) =>
        `        <li><a href="${href}"${href === active ? ' aria-current="page"' : ''}>${esc(label)}</a></li>`,
    )
    .join('\n');
  const footerItems = lang === 'fa' ? FOOTER_NAV_FA : FOOTER_NAV;
  const footerNav = footerItems
    .map(([href, label]) => `        <li><a href="${href}">${esc(label)}</a></li>`)
    .join('\n');
  const docTitle =
    lang === 'fa'
      ? 'JOY Media | استودیو ویدیو محلی و آزاد با پشتیبانی بومی فارسی'
      : title === 'Home'
        ? 'JOY Media — Local-First Video Editor & Agentic Studio'
        : `${title} | JOY Media`;
  const footerCredit =
    lang === 'fa'
      ? `JOY Media نرم‌افزار آزاد و متن‌باز تحت <a href="${REPOSITORY_URL}/blob/main/LICENSE">مجوز MIT</a> است. موسیقی فیلم معرفی: Sascha Ende، ende.app (CC BY 4.0).`
      : `JOY Media is free and open-source software under the <a href="${REPOSITORY_URL}/blob/main/LICENSE">MIT License</a>. Showcase film music: Sascha Ende, ende.app (CC BY 4.0).`;
  return `<!doctype html>
<html lang="${lang}" dir="${dir}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(docTitle)}</title>
  <meta name="description" content="${esc(description)}">
  <link rel="icon" type="image/png" href="/img/joy-media-mark.png">
  <link rel="stylesheet" href="/${cssFile}">
</head>
<body>
  <a class="skip-link" href="#main">${lang === 'fa' ? 'پرش به محتوا' : 'Skip to content'}</a>
  <header class="site-header">
    <a class="brand" href="${lang === 'fa' ? '/fa' : '/'}"><img src="/img/joy-media-mark.png" alt="" aria-hidden="true" width="32" height="32"><span>JOY Media</span><span class="brand-badge">${esc(tag)}</span></a>
    <nav aria-label="${lang === 'fa' ? 'منوی اصلی' : 'Main'}">
      <ul>
${nav}
      </ul>
    </nav>
  </header>
  <main id="main">
${body}
  </main>
  <footer class="site-footer">
    <nav aria-label="${lang === 'fa' ? 'پاورقی' : 'Footer'}">
      <ul>
${footerNav}
      </ul>
    </nav>
    <p>${footerCredit}</p>
  </footer>
</body>
</html>
`;
}

/**
 * @param {string} tag
 * @param {Map<string, string> | null} sums null when no SHA256SUMS.txt was supplied
 */
function downloadBody(tag, sums) {
  const rows = payloadNames(tag)
    .map((name) => {
      const hash = sums?.get(name);
      const hashCell = hash
        ? `<code data-sha256-state="published">${hash}</code>`
        : `<code data-sha256-state="placeholder">${PLACEHOLDER_HASH}: available after ${esc(tag)} is tagged</code>`;
      return `          <tr>
            <th scope="row"><code>${esc(name)}</code></th>
            <td>${hashCell}</td>
            <td><a href="${downloadUrl(tag, name)}">Download</a></td>
          </tr>`;
    })
    .join('\n');
  const [installer, zip] = payloadNames(tag);
  const note = sums
    ? ''
    : `
      <p class="notice" role="status">Checksums for ${esc(tag)} are not published yet. Final immutable release artifacts are pending, so the hash cells below are placeholders and must not be trusted.</p>`;
  const tableCaption = sums
    ? `Verified payload files in ${esc(tag)}`
    : `Planned payload files in ${esc(tag)} (checksums pending release publication)`;
  return `    <section class="page-head">
      <p class="eyebrow">Release ${esc(tag)}</p>
      <h1>Download JOY Media</h1>
      <p class="lead">Version <strong>${esc(tag)}</strong> — free, MIT open source, with Linux Desktop/CLI/Worker packaging support, up to 40× Color Grading &amp; 8.7× compositor speedups, 10 live QA fixes, zero cloud upload, and zero telemetry.</p>${note}
    </section>

    <div class="cards">
      <section class="card card-primary" aria-labelledby="installer">
        <h2 id="installer">Windows Installer <span class="tag">recommended</span></h2>
        <p>Installs JOY Media for your Windows user, adds Desktop and Start Menu shortcuts, and puts <code>joy</code> &amp; <code>joy-media</code> on your PATH. Your projects and vault keys stay intact on upgrade or uninstall.</p>
        <p><a class="button" href="${downloadUrl(tag, installer)}">Download ${esc(installer)}</a></p>
        <p class="small">Windows 10 / 11 x64 · Includes Electron desktop studio, CLI, and 15-tool stdio MCP server.</p>
      </section>
      <section class="card" aria-labelledby="portable">
        <h2 id="portable">Portable ZIP</h2>
        <p>Zero install footprint. Extract anywhere and launch <code>joy-media.exe</code> directly from the folder.</p>
        <p><a class="button button-quiet" href="${downloadUrl(tag, zip)}">Download ${esc(zip)}</a></p>
        <p class="small">Ideal for USB drives, isolated lab machines, or side-by-side testing.</p>
      </section>
    </div>

    <section class="callout" aria-labelledby="signing">
      <h2 id="signing">Verify your SHA-256 before launching</h2>
      <p>The Windows binaries are not code-signed yet, so Windows SmartScreen may prompt before first launch. Verify your download in PowerShell first:</p>
      <pre><code>Get-FileHash .\\${esc(installer)} -Algorithm SHA256</code></pre>
      <p>Continue only if the hash matches the exact SHA-256 entry for that file in the table below.</p>
    </section>

    <section class="section-block" aria-labelledby="checksums">
      <h2 id="checksums">All ${esc(tag)} release files &amp; SHA-256 checksums</h2>
      <table>
        <caption>${tableCaption}</caption>
        <thead>
          <tr><th scope="col">File</th><th scope="col">SHA-256</th><th scope="col">Link</th></tr>
        </thead>
        <tbody>
${rows}
        </tbody>
      </table>
    </section>

    <section class="section-block" aria-labelledby="platforms">
      <h2 id="platforms">Platform support &amp; notes</h2>
      <ul>
        <li><strong>Windows x64:</strong> Pre-built installer &amp; portable ZIP (Electron desktop studio, CLI, worker, and 15-tool stdio MCP server).</li>
        <li><strong>Linux Desktop, CLI &amp; Worker:</strong> Full desktop, headless CLI, and worker support with <code>.tar.gz</code>, <code>.deb</code>, and <code>AppImage</code> packaging from source/release builds.</li>
        <li><strong>macOS:</strong> Desktop studio and CLI built from source.</li>
        <li><strong>Offline by default:</strong> JOY Media does not auto-update or phone home. Return here or to the <a href="${REPOSITORY_URL}/releases">GitHub releases page</a> for updates.</li>
        <li>The installer, ZIP, and <code>joy-media.exe</code> are the desktop app. <code>joy-worker.exe</code>, the bundle, and manifest power headless CLI rendering and release verification.</li>
      </ul>
    </section>`;
}

const PROVIDERS = [
  ['Claude Code (ACP)', 'Local CLI harness via stdio ACP', '36-harness local runner'],
  ['Codex CLI (ACP)', 'Local CLI harness via stdio ACP', '36-harness local runner'],
  ['Grok Build / xAI', 'Local CLI (ACP) · API key or sign-in', 'International'],
  ['Qwen Code (ACP)', 'Local CLI harness (Qwen4-Max)', 'International, China'],
  ['Kimi (Moonshot AI)', 'Local CLI (ACP) · API key or sign-in', 'International, China'],
  ['MiniMax mcode (ACP)', 'Local CLI harness · API key', 'International, China'],
  [
    'OpenCode / ZCode / DeepSeek / Kilo / Cursor / Gemini / Antigravity',
    'Local CLI harnesses via stdio ACP',
    '36 harnesses total',
  ],
  [
    'OpenAI / Anthropic / Google Gemini / OpenRouter',
    'Direct API key (encrypted locally)',
    'International',
  ],
  [
    'Strata Local LLM Bridge (MIT)',
    'Loopback OpenAI-compatible + GPU VRAM handoff',
    '100% offline · Local-only safe',
  ],
  [
    'WanGP Local Visual Bridge (MCP v2.1)',
    'Streamable HTTP MCP (None / Bearer / OAuth 2.1)',
    '100% offline · 0 credits · separate process',
  ],
  [
    'Runway & Kling (Personal AI Media)',
    'Chrome OAuth 2.1 + PKCE (local vault)',
    'Spend-gated on approval',
  ],
  [
    'Local Ollama / LM Studio / OpenAI-compatible',
    'Localhost endpoint (no key required)',
    '100% offline',
  ],
];

function providerRows() {
  return PROVIDERS.map(
    ([name, sign, regions]) =>
      `        <tr><th scope="row">${esc(name)}</th><td>${esc(sign)}</td><td>${esc(regions)}</td></tr>`,
  ).join('\n');
}

/** @param {string} tag */
function homeBody(tag) {
  return `    <section class="hero">
      <div class="hero-mark">
        <img class="hero-logo" src="/img/joy-media-mark.png" alt="" aria-hidden="true" width="76" height="76">
      </div>
      <p class="eyebrow">Open-Source MIT · Release ${esc(tag)}</p>
      <h1>The local-first video editor built for creators &amp; coding agents.</h1>
      <p class="lead">Now on Windows and Linux (<code>.tar.gz</code> / <code>.deb</code> / <code>AppImage</code>) with up to 40× Color Grading &amp; 8.7× compositor speedups, 10 live QA fixes, local Strata &amp; WanGP bridges, native Persian RTL typography, and 36 local ACP coding harnesses — zero cloud upload.</p>
      <p class="actions">
        <a class="button" href="/download">Download for Windows (${esc(tag)})</a>
        <a class="button button-quiet" href="${REPOSITORY_URL}">View source on GitHub</a>
        <a class="button button-quiet" href="/fa">نسخه فارسی</a>
      </p>
      <p class="small hero-meta">Windows x64 installer &amp; portable ZIP · Linux Desktop, CLI &amp; Worker (.tar.gz/.deb/AppImage) · macOS from source · MIT License</p>

      <figure class="media-stage">
        <div class="monitor-frame">
          <video class="showcase-video" controls playsinline muted loop preload="metadata" poster="/img/video-poster.webp" width="1920" height="1080">
            <source src="/video/joy-media-v123-showcase.webm" type="video/webm">
          </video>
        </div>
        <figcaption class="media-caption">JOY Media studio showcase film — edited, staged, and verified locally. Watch with sound for the studio tour.</figcaption>
      </figure>
    </section>

    <section class="spec-strip" aria-label="${esc(tag)} highlights">
      <div class="spec-cell"><strong>Linux &amp; Windows</strong><span>Linux Desktop, CLI, Worker &amp; .tar.gz / .deb / AppImage packaging</span></div>
      <div class="spec-cell"><strong>Up to 40× Faster</strong><span>40× Color Grading &amp; 8.7× compositor runtime speedups</span></div>
      <div class="spec-cell"><strong>10 Live QA Fixes</strong><span>Engine, ACP, openfilm &amp; UI reliability fixes verified live</span></div>
      <div class="spec-cell"><strong>Local Bridges</strong><span>Strata LLM + WanGP GPU visuals with automatic VRAM handoff</span></div>
    </section>

    <section class="feature" aria-labelledby="workspace">
      <div class="feature-text">
        <p class="eyebrow">Obsidian Studio Workspace · ${esc(tag)}</p>
        <h2 id="workspace">Embedded Color Wheels, up to 40× Color Grading &amp; 8.7× Faster Compositing.</h2>
        <p>Grade shots right inside <code>Inspector → Color</code> with circular 3-Way Lift/Gamma/Gain + Offset Color Wheels, RGB Curves, 8-Band HSL, Looks, and Live Scopes — accelerated by hoisted v2 color-grade prep, optimized BT.709 I420 conversion, and row-level compositing for up to 40× Color Grading and 8.7× compositor speedups. Every project lives in a portable WAL SQLite <code>.joyproj</code> folder with 10 live QA fixes across engine, ACP, <code>openfilm</code>, and UI, an adaptive 60fps ruler, unified track gutter, safe-margin Persian RTL anchoring, and immediate MP4 export after live edits.</p>
      </div>
      <figure class="shot-frame">
        <img class="shot" src="/img/hero.webp" width="1920" height="1038" alt="JOY Media ${esc(tag)} Obsidian workspace showing embedded circular 3-Way Color Wheels in Inspector, 3D sculpture in Program Monitor, offline Audio and 3D Asset Library, Joy Code sidebar, and 60fps precision multi-track timeline.">
      </figure>
    </section>

    <section class="feature feature-grid" aria-labelledby="agent-workflow">
      <div class="feature-text">
        <p class="eyebrow">New in ${esc(tag)} · Linux Packaging, 10 Live QA Fixes &amp; Local Open-Weight Bridges</p>
        <h2 id="agent-workflow">Strata LLM, WanGP GPU visuals, 36 ACP harnesses &amp; optional Telegram <code>/rc</code></h2>
        <p>Ship and automate on Linux Desktop, CLI, and Worker with <code>.tar.gz</code>, <code>.deb</code>, and <code>AppImage</code> packaging alongside Windows x64, backed by 10 live QA fixes and incremental SQLite snapshot writes. Connect your own user-hosted Strata (MIT) LLM/vision server and WanGP (WanGP Community License 2.0, zero code or weights bundled) visual generator via <code>Joy Code → Local Bridges</code> with automatic single-GPU VRAM handoff, 0-credit preflight, and I2V frame staging — allowed even inside Local-only privacy mode. Combine local bridges with 36 local ACP coding harnesses, Point-to-Agent <code>[1]</code> canvas pills, live Program Monitor build stages, and optional desktop-hosted Telegram remote control (<code>/rc</code>, off by default, now with final MP4 export attachment). When enabled and paired with your own BotFather bot (token stored in OS-encrypted local storage), Telegram traffic reaches Telegram servers and model calls go to your selected provider or audited ACP harness (currently Qwen Code; unverified harnesses fail closed), supporting remote timeline editing, authorized <code>/workspace</code> coding controls, and session-scoped approval modes (<code>/approve off</code>, <code>/approve auto</code>, and <code>/approve all</code> — where <code>/approve all</code> includes destructive timeline edits while destructive coding actions still require approval; use <code>/undo</code> or <code>/approve off</code>).</p>
      </div>
      <figure class="shot-frame">
        <img class="shot" src="/img/local-bridges.webp" width="1920" height="1038" alt="Settings Local Models and Runtimes dialog showing Strata Local LLM Bridge and WanGP Local Visual Bridge with single-GPU VRAM coexistence handoff.">
        <figcaption>Local Open-Weight Bridges: Strata LLM + WanGP MCP v2.1 visuals with automatic VRAM handoff.</figcaption>
      </figure>
      <figure class="shot-frame">
        <img class="shot" src="/img/acp-harnesses.webp" width="1920" height="1038" alt="Joy Code Settings showing the Local Coding Harnesses (ACP) accordion with Grok Build, Qwen Code, Claude Code, Codex, Antigravity, MiniMax Code, Kimi, OpenCode, ZCode, and DeepSeek Harness.">
        <figcaption>36 Local ACP Harnesses auto-detected with completion summaries, model pickers, and staged write safety.</figcaption>
      </figure>
    </section>

    <section class="feature feature-grid" aria-labelledby="finishing">
      <div class="feature-text">
        <p class="eyebrow">Full-Stack Finishing</p>
        <h2 id="finishing">Studio Audio Console, 37 GPU Effects, MIT Persian Speech &amp; Personal AI</h2>
        <p>Mix every track in the full-width Audio Mixer console with Master Bus Limiter and LUFS normalization. Audition 37 GPU effects, 38 animated GL transition strips, live clip/output Looks with <code>Grade in Inspector</code> handoff, MIT Persian Chatterbox studio voices + Persian Whisper v2 STT, beat-reactive <code>openfilm-0.1</code> HTML scenes with non-destructive <code>domOverrides</code>, and Runway or Kling personal AI plans via Chrome OAuth 2.1 + PKCE with explicit spend approval.</p>
      </div>
      <figure class="shot-frame">
        <img class="shot" src="/img/audio-mixer.webp" width="1920" height="1038" alt="Full-width Studio Audio Mixer console below the timeline with Master Bus fader, pan, limiter, LUFS normalize, and per-track mute, solo, gain, and pan strips.">
        <figcaption>Full-width Studio Audio Mixer Console with real-time master metering &amp; limiter.</figcaption>
      </figure>
      <figure class="shot-frame">
        <img class="shot" src="/img/enhance-effects.webp" width="1920" height="1038" alt="Enhance panel showing live GPU effects thumbnails alongside the Program Monitor and embedded circular Color Wheels.">
        <figcaption>37 GPU effects, 38 GL transitions, live Looks, and embedded Color Wheels — all offline.</figcaption>
      </figure>
      <figure class="shot-frame shot-frame-wide">
        <img class="shot" src="/img/personal-ai.webp" width="1920" height="1038" alt="Unified Settings dialog showing AI Models and Providers with Runway and Kling Personal AI OAuth cards and local encrypted vault status.">
        <figcaption>Personal AI Media Providers (Runway &amp; Kling) via local OS-encrypted OAuth 2.1 + PKCE alongside local WanGP.</figcaption>
      </figure>
    </section>

    <section class="feature" aria-labelledby="openfilm-interchange">
      <div class="pillars">
        <article class="pillar">
          <p class="eyebrow">HTML Scenes &amp; Beat Runtime</p>
          <h3 id="openfilm-interchange">Freeform <code>openfilm-0.1</code> &amp; Beat-Reactive <code>f(t)</code></h3>
          <p>Author deterministic animated HTML scenes under a strict offline CSP with stateless beat-reactive envelopes and non-destructive <code>domOverrides</code> re-applied after every frame.</p>
        </article>
        <article class="pillar">
          <p class="eyebrow">Throughput &amp; Interchange</p>
          <h3>Parallel Chromium Pool &amp; ProRes 4444</h3>
          <p>Bounded parallel scene workers with Windows commit-memory guards and NVENC stall recovery. Auto-bake HTML and 3D clips to ProRes 4444 alpha MOVs for XMEML, FCPXML, and CapCut export.</p>
        </article>
        <article class="pillar">
          <p class="eyebrow">Extensibility</p>
          <h3>Skill-Bundled Extensions</h3>
          <p>Sandboxed plugins ship <code>skills/&lt;name&gt;/SKILL.md</code> and <code>agentAbout</code> metadata directly into Joy Code's catalog drawer — toggleable with Safe Mode.</p>
        </article>
      </div>
    </section>

    <section class="feature feature-plain" aria-labelledby="cli">
      <p class="eyebrow">Headless Automation &amp; MCP</p>
      <h2 id="cli">One command line (6x faster startup) &amp; 15-tool stdio MCP server</h2>
      <p>The Windows installer puts <code>joy</code> and <code>joy-media</code> on your PATH. Inspect projects, check local Strata/WanGP bridges, apply CAS-protected timeline operations, write and inspect offline HTML scenes, render decode-verified 4K masters, or attach external coding agents over 15-tool stdio MCP.</p>
      <pre><code>joy-media project list --json
joy-media bridges status --json
joy-media inspect --project ./Launch.joyproj --json
joy-media render master --project ./Launch.joyproj --out release.mp4
joy-media mcp --project ./Launch.joyproj</code></pre>
      <p class="small">Every subcommand supports <code>--json</code> for deterministic pipelines. See <a href="/providers">AI &amp; ACP Harnesses</a> and <a href="/privacy">Privacy</a>.</p>
    </section>

    <section class="callout" aria-labelledby="start">
      <h2 id="start">Ready to edit locally with JOY Media ${esc(tag)}?</h2>
      <p>Free forever under the MIT License. No login wall, no cloud lock-in, and full SHA-256 verification on every tagged release artifact.</p>
      <p><a class="button" href="/download">Go to Downloads (${esc(tag)})</a></p>
    </section>`;
}

/** @param {string} tag */
function persianHomeBody(tag) {
  const faVersion = toPersianDigits(versionNumber(tag));
  return `    <section class="hero">
      <div class="hero-mark">
        <img class="hero-logo" src="/img/joy-media-mark.png" alt="" aria-hidden="true" width="76" height="76">
      </div>
      <p class="eyebrow">متن‌باز تحت مجوز MIT · نسخه ${esc(tag)}</p>
      <h1>ویرایشگر ویدیوی محلی و آزاد؛ ساخته‌شده برای تدوین‌گران و عامل‌های هوشمند</h1>
      <p class="lead">پشتیبانی از ویندوز و لینوکس (دسکتاپ، CLI، Worker و بسته‌های <code>.tar.gz</code> / <code>.deb</code> / <code>AppImage</code>)، شتاب تا ۴۰× در اصلاح رنگ و ۸.۷× در کامپوزیتور، ۱۰ رفع اشکال QA زنده، پل‌های محلی Strata و WanGP، تایپوگرافی بومی فارسی و ۳۶ عامل کدنویسی محلی (ACP) — بدون آپلود ابری.</p>
      <p class="actions">
        <a class="button" href="/download">دانلود برای ویندوز (${esc(tag)})</a>
        <a class="button button-quiet" href="${REPOSITORY_URL}">مشاهده کد در گیت‌هاب</a>
        <a class="button button-quiet" href="/">English Version</a>
      </p>
      <p class="small hero-meta">نصب‌کننده و نسخه قابل‌حمل ویندوز ۶۴بیتی · لینوکس دسکتاپ، CLI و Worker (.tar.gz/.deb/AppImage) · نسخه مک از سورس · متن‌باز MIT</p>

      <figure class="media-stage">
        <div class="monitor-frame">
          <video class="showcase-video" controls playsinline muted loop preload="metadata" poster="/img/video-poster.webp" width="1920" height="1080">
            <source src="/video/joy-media-v123-showcase.webm" type="video/webm">
          </video>
        </div>
        <figcaption class="media-caption">ویدیوی معرفی استودیوی JOY Media — تدوین و رندر محلی روی دسکتاپ بدون سرور واسط.</figcaption>
      </figure>
    </section>

    <section class="spec-strip" aria-label="ویژگی‌های کلیدی نسخه ${faVersion}">
      <div class="spec-cell"><strong>لینوکس و ویندوز</strong><span>دسکتاپ، CLI و Worker لینوکس با بسته‌بندی .tar.gz / .deb / AppImage</span></div>
      <div class="spec-cell"><strong>تا ۴۰× سریع‌تر</strong><span>شتاب ۴۰× اصلاح رنگ و ۸.۷× کامپوزیتور در زمان اجرا</span></div>
      <div class="spec-cell"><strong>۱۰ رفع اشکال QA زنده</strong><span>بهبود پایداری موتور، ACP، openfilm و رابط کاربری</span></div>
      <div class="spec-cell"><strong>پل‌های مدل محلی</strong><span>اتصال محلی Strata LLM و تولید ویدیوی WanGP با مدیریت خودکار VRAM</span></div>
    </section>

    <section class="feature" aria-labelledby="fa-workspace">
      <div class="feature-text">
        <p class="eyebrow">محیط کار ابسیدین سه‌طیف · نسخه ${faVersion}</p>
        <h2 id="fa-workspace">چرخ‌های رنگ یکپارچه با شتاب ۴۰× و کامپوزیتور ۸.۷× سریع‌تر</h2>
        <p>تمام پروژه‌ها در پوشه مستقل <code>.joyproj</code> با SQLite WAL ذخیره می‌شوند و بین نسخه دسکتاپ و خط فرمان مشترک هستند. در نسخه ${faVersion} شتاب پردازش رنگ تا ۴۰× و سرعت کامپوزیتور تا ۸.۷× افزایش یافته، ۱۰ اشکال QA زنده در موتور و ACP و <code>openfilm</code> و رابط کاربری برطرف شده و پنل کامل اصلاح رنگ با چرخ‌های دایره‌ای، منحنی‌ها و اسکوپ زنده مستقیماً در تب <code>Color</code> بازرس با اجرای فوری خروجی MP4 در دسترس است.</p>
      </div>
      <figure class="shot-frame">
        <img class="shot" src="/img/hero.webp" width="1920" height="1038" alt="نمای محیط کار JOY Media نسخه ${faVersion} با چرخ‌های رنگ دایره‌ای در بازرس، مجسمه سه‌بعدی در مانیتور، کتابخانه رسانه، Joy Code و تایم‌لاین دقیق ۶۰ فریم.">
      </figure>
    </section>

    <section class="feature feature-grid" aria-labelledby="fa-agent">
      <div class="feature-text">
        <p class="eyebrow">جدید در نسخه ${faVersion} · بسته‌بندی لینوکس، ۱۰ رفع اشکال QA زنده و پل‌های محلی Strata و WanGP</p>
        <h2 id="fa-agent">مدل‌های وزن‌باز محلی، ۳۶ عامل ACP و ارسال خودکار خروجی ویدیو در تلگرام</h2>
        <p>نسخه ${faVersion} پشتیبانی کامل از لینوکس (دسکتاپ، CLI، Worker و بسته‌های <code>.tar.gz</code>، <code>.deb</code> و <code>AppImage</code>) را در کنار ویندوز ۶۴بیتی ارائه می‌دهد. سرور محلی Strata (مدل زبانی و بینایی MIT) و WanGP (تولید ویدیو و تصویر روی کارت گرافیک بدون اعتبار و بدون گنجاندن کد WanGP در اپ) را با آزادسازی خودکار VRAM در منوی <code>Joy Code → Local Bridges</code> متصل کنید — حتی در حالت حریم خصوصی Local-only. نسخه ${faVersion} در کنار ۳۶ عامل ACP و انتخاب ناحیه روی مانیتور، کنترل از راه دور اختیاری در تلگرام (<code>/rc</code>، به‌صورت پیش‌فرض خاموش با دروازه روی دسکتاپ و همراه با ارسال فایل ویدیوی نهایی در چت) را ارائه می‌دهد. با اتصال و جفت‌سازی ربات شخصی BotFather روی دسکتاپ (توکن در حافظه رمزنگاری‌شده سیستم‌عامل می‌ماند)، پیام‌ها، پاسخ‌ها، دیف‌ها، خلاصه عملیات و جزئیات تأیید از سرورهای تلگرام عبور می‌کنند و درخواست‌های مدل مستقیماً به ارائه‌دهنده ابری/محلی انتخابی شما یا عامل ACP تأییدشده (فعلاً Qwen Code؛ سایر عامل‌های تأییدنشده در تلگرام مسدود می‌مانند) ارسال می‌شوند. این قابلیت از ویرایش تایم‌لاین از راه دور، کنترل پوشه کدنویسی مجاز <code>/workspace</code> و حالت‌های تأیید <code>/approve off</code> (پرسش برای هر تغییر)، <code>/approve auto</code> (افزودنی‌های ایمن تایم‌لاین؛ تغییرات مخرب و کدنویسی نیازمند تأیید) و <code>/approve all</code> (اجرای خودکار ویرایش‌های تایم‌لاین در همان نشست از جمله ویرایش‌های مخرب تایم‌لاین با قابلیت بازگشت با <code>/undo</code> و بازنشانی با <code>/approve off</code> یا خروج/ریستارت، در حالی که اقدامات مخرب کدنویسی همچنان نیازمند تأیید هستند) پشتیبانی می‌کند.</p>
      </div>
      <figure class="shot-frame">
        <img class="shot" src="/img/local-bridges.webp" width="1920" height="1038" alt="تنظیمات پل‌های محلی Strata و WanGP با مدیریت خودکار حافظه کارت گرافیک VRAM.">
        <figcaption>پل‌های محلی Strata LLM و WanGP MCP v2.1 با تبادل خودکار حافظه گرافیکی.</figcaption>
      </figure>
      <figure class="shot-frame">
        <img class="shot" src="/img/acp-harnesses.webp" width="1920" height="1038" alt="لیست عامل‌های کدنویسی محلی ACP در تنظیمات Joy Code شامل Grok، Qwen، Claude، Codex و Kimi.">
        <figcaption>شناسایی خودکار ۳۶ عامل کدنویسی محلی با انتخاب مدل و سیاست ایمنی.</figcaption>
      </figure>
    </section>

    <section class="feature feature-grid" aria-labelledby="fa-finishing">
      <div class="feature-text">
        <p class="eyebrow">تکمیل و خروجی استودیویی</p>
        <h2 id="fa-finishing">میکسر صوتی، ۳۷ افکت GPU، صداهای فارسی MIT و هوش مصنوعی شخصی</h2>
        <p>صدا را با میکسر تمام‌عرض، لیمیتر مستر و استانداردسازی LUFS تنظیم کنید. از ۳۷ افکت GPU، ۳۸ ترنزیشن متحرک GL، استایل‌های رنگ با انتقال مستقیم به چرخ‌های رنگ بازرس، صداهای فارسی MIT Chatterbox و زیرنویس Whisper v2 فارسی، صحنه‌های HTML واکنش‌پذیر به ضرب‌آهنگ و اتصال امن حساب‌های شخصی Runway و Kling با تأیید صریح هزینه استفاده کنید.</p>
      </div>
      <figure class="shot-frame">
        <img class="shot" src="/img/audio-mixer.webp" width="1920" height="1038" alt="میکسر صوتی تمام‌عرض زیر تایم‌لاین با فیدر مستر، لیمیتر، LUFS و کنترل جداگانه هر ترک.">
        <figcaption>میکسر صوتی استودیویی با متر لحظه‌ای مستر و لیمیتر.</figcaption>
      </figure>
      <figure class="shot-frame">
        <img class="shot" src="/img/enhance-effects.webp" width="1920" height="1038" alt="پنل افکت‌های زنده GPU در کنار مانیتور برنامه و چرخ‌های رنگ دایره‌ای.">
        <figcaption>۳۷ افکت زنده GPU، ۳۸ ترنزیشن GL، استایل‌های رنگ و چرخ‌های رنگ به‌صورت کاملاً آفلاین.</figcaption>
      </figure>
      <figure class="shot-frame shot-frame-wide">
        <img class="shot" src="/img/personal-ai.webp" width="1920" height="1038" alt="بخش اتصال حساب‌های شخصی Runway و Kling در تنظیمات با احراز هویت امن محلی OAuth.">
        <figcaption>اتصال امن حساب‌های شخصی Runway و Kling با رمزنگاری محلی در کنار WanGP آفلاین.</figcaption>
      </figure>
    </section>

    <section class="callout" aria-labelledby="fa-download">
      <h2 id="fa-download">شروع کار با JOY Media ${esc(tag)}</h2>
      <p>رایگان و متن‌باز تحت مجوز MIT. فایل‌های نسخه ویندوز به همراه وضعیت کد بررسی اصالت SHA-256 در صفحه دانلود قرار دارند.</p>
      <p><a class="button" href="/download">ورود به صفحه دانلود (${esc(tag)})</a></p>
    </section>`;
}

const PROVIDERS_BODY = `    <section class="page-head">
      <p class="eyebrow">Bring Your Own Model or Local CLI</p>
      <h1>AI Providers &amp; 36 Local ACP Harnesses</h1>
      <p class="lead">JOY Media works 100% offline with zero AI connected. When you opt in, requests go directly from your computer to the provider or local CLI harness you choose — keys stay encrypted in your OS vault and never touch a JOY server.</p>
    </section>

    <table>
      <caption>Supported AI models, personal media providers, and local ACP harnesses</caption>
      <thead>
        <tr><th scope="col">Provider / Harness</th><th scope="col">Connection Mode</th><th scope="col">Availability</th></tr>
      </thead>
      <tbody>
${providerRows()}
      </tbody>
    </table>

    <section class="section-block" aria-labelledby="acp-safety">
      <h2 id="acp-safety">Staged Approval, Scoped Skills &amp; Optional Telegram Remote Control</h2>
      <p>External coding harnesses run locally over stdio ACP and connect to JOY Media's Live-Editor MCP bridge. Protected SQLite project files and secret files are blocked from direct shell writes, Joy Code creative skills enforce host-owned operation scopes with read-only QC isolation, and desktop timeline edits or personal media generation (Runway &amp; Kling) default to explicit approval.</p>
      <p>Optional desktop-hosted Telegram remote control (<code>/rc</code>) is off by default with zero startup network traffic. You connect and pair your own BotFather bot on desktop, share a conversation with <code>/rc</code>, select it via <code>/sessions</code> if needed, and detach or revoke anytime. Telegram remote editing and authorized <code>/workspace</code> coding controls work with configured providers and audited ACP harnesses that enforce a verified zero-tool boundary — currently Qwen Code (<code>qwen</code>) built-in (other local ACP harnesses without a verified boundary fail closed on Telegram; legacy replies-only grants do not define new shares). Approval mode always starts at <code>/approve off</code> (asks every time): <code>/approve auto</code> permits safe timeline additions only while keeping destructive and coding confirmation; <code>/approve all</code> enables session-scoped automatic timeline edits including destructive timeline edits (and non-destructive coding actions) while destructive coding actions remain excluded and still require approval. <code>/approve all</code> resets on <code>/approve off</code>, session switch, <code>/detach</code>, revocation, or restart, and edits/checkpoints can be reverted with <code>/undo</code>.</p>
    </section>

    <section class="section-block" aria-labelledby="local-models">
      <h2 id="local-models">100% Offline Local Bridges (Strata, WanGP &amp; Ollama)</h2>
      <p>Point Joy Code at your own user-hosted <strong>Strata</strong> (MIT, <code>http://127.0.0.1:8080/v1</code>) LLM/vision server, <strong>WanGP</strong> (MCP v2.1, <code>http://127.0.0.1:8000/mcp</code> or <code>:7866/mcp</code>) visual generator with automatic single-GPU VRAM handoff, or Ollama / LM Studio on localhost with no API key required. Loopback Strata and WanGP bridges continue working inside <strong>Local-only privacy mode</strong>.</p>
      <p class="small"><strong>Third-party notice:</strong> Zero Strata or WanGP source code, model weights, or binaries are bundled in JOY Media. WanGP is an independent external project by DeepBeepMeep distributed under the WanGP Community License 2.0 and connected strictly as a separate process over MCP HTTP; see <a href="${REPOSITORY_URL}/blob/main/THIRD_PARTY_NOTICES.md">Third-party notices</a> for full details.</p>
    </section>`;

const PRIVACY_BODY = `    <section class="page-head">
      <p class="eyebrow">Local-First Guarantee</p>
      <h1>Privacy</h1>
      <p class="lead">Your footage, timelines, and keys stay on your machine.</p>
    </section>
    <ul>
      <li><strong>No sign-up wall.</strong> JOY Media never asks you to register or log into a JOY service.</li>
      <li><strong>No telemetry.</strong> Zero usage tracking, analytics, or crash pings leave your computer.</li>
      <li><strong>No JOY server in the loop.</strong> Core editing, 3D rendering, HTML scenes, and 4K encoding run completely offline.</li>
      <li><strong>OS-encrypted local vault (storage only).</strong> Optional AI keys, OAuth tokens, and optional personal Telegram bot tokens are stored locally using Windows DPAPI / OS secure storage with fail-closed encryption checks and no plaintext fallback.</li>
      <li><strong>Direct model provider &amp; local bridge calls when invoked.</strong> Prompts and bounded context go directly from your machine to the local bridge (Strata / WanGP on loopback, permitted in Local-only mode), cloud provider, or local ACP harness you select — never through a JOY server.</li>
      <li><strong>Opt-in Telegram server transport.</strong> Telegram remote control (<code>/rc</code>) is off by default and runs its gateway on desktop, not on a JOY server. When you explicitly enable and pair your bot, Telegram traffic reaches Telegram servers (<code>api.telegram.org</code>), carrying your messages, session label, status, screened replies, diffs, action summaries, and approval details; messages already delivered to Telegram remain outside JOY's control. Turning on Local-only mode blocks Telegram traffic and remote turns.</li>
    </ul>
    <p>This website itself is 100% static HTML and CSS with zero JavaScript, zero cookies, zero forms, and zero analytics.</p>`;

const SOURCE_BODY = `    <section class="page-head">
      <p class="eyebrow">Open Source</p>
      <h1>Source and licence</h1>
      <p class="lead">JOY Media is free and open-source software released under the <a href="${REPOSITORY_URL}/blob/main/LICENSE">MIT License</a>.</p>
    </section>
    <p>Copyright (c) 2026 JOY Media contributors.</p>
    <ul>
      <li><a href="${REPOSITORY_URL}">Source code on GitHub</a></li>
      <li><a href="${REPOSITORY_URL}/blob/main/THIRD_PARTY_NOTICES.md">Third-party notices</a> (MIT, Apache-2.0, SIL OFL-1.1, MPL-2.0, and CC BY 4.0 showcase film music by Sascha Ende, ende.app)</li>
      <li><a href="${REPOSITORY_URL}/releases">All GitHub releases</a></li>
    </ul>`;

const NOT_FOUND_BODY = `    <h1>Page not found</h1>
    <p>There is nothing at this address. Try one of these pages:</p>
    <ul>
      <li><a href="/">Home</a></li>
      <li><a href="/fa">صفحه اصلی فارسی</a></li>
      <li><a href="/download">Download</a></li>
    </ul>`;

const CSS = `@font-face {
  font-family: "Vazirmatn";
  src: url("/fonts/Vazirmatn-VF.woff2") format("woff2-variations"),
       url("/fonts/Vazirmatn-VF.woff2") format("woff2");
  font-weight: 100 900;
  font-style: normal;
  font-display: swap;
}
:root {
  color-scheme: dark;
  --bg: #09090b;
  --panel: #111114;
  --elevated: #18181c;
  --inset: #000000;
  --rule: rgba(255, 255, 255, 0.09);
  --rule-strong: rgba(255, 255, 255, 0.16);
  --fg: #f4f4f6;
  --muted: #a8a8b3;
  --faint: #9898a6;
  --link: #ffd568;
  --accent: #ffd568;
  --accent-hover: #ffe08a;
  --accent-fg: #09090b;
  --radius: 12px;
  --radius-sm: 8px;
  --elevation: 0 24px 64px rgba(0, 0, 0, 0.72);
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font: 16px/1.68 "Inter", "Segoe UI", "Vazirmatn", system-ui, -apple-system, sans-serif;
  font-variant-numeric: tabular-nums;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}
html[dir="rtl"] body {
  font-family: "Vazirmatn", "Segoe UI", system-ui, sans-serif;
  line-height: 1.82;
}
html[dir="rtl"] h1,
html[dir="rtl"] h2,
html[dir="rtl"] h3,
html[dir="rtl"] .eyebrow {
  letter-spacing: 0;
}
a { color: var(--link); text-underline-offset: 3px; transition: color 140ms ease; }
a:hover { color: var(--accent-hover); }
a:focus-visible, .button:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
.skip-link {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
}
.skip-link:focus {
  position: fixed;
  inset-inline-start: 16px;
  top: 16px;
  z-index: 100;
  width: auto;
  height: auto;
  margin: 0;
  overflow: visible;
  clip-path: none;
  background: var(--panel);
  border: 1px solid var(--accent);
  padding: 8px 14px;
  border-radius: var(--radius-sm);
}

.site-header, main, .site-footer { max-width: 1140px; margin: 0 auto; padding-inline: 24px; }
.site-header {
  display: flex;
  flex-wrap: wrap;
  gap: 12px 24px;
  align-items: center;
  justify-content: space-between;
  padding-top: 18px;
  padding-bottom: 18px;
  border-bottom: 1px solid var(--rule);
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-weight: 700;
  text-decoration: none;
  color: var(--fg);
  font-size: 1.08rem;
  letter-spacing: -0.015em;
}
.brand img { display: block; border-radius: 7px; }
.brand-badge {
  font-size: 0.72rem;
  font-weight: 700;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--elevated);
  border: 1px solid rgba(255, 213, 104, 0.34);
  color: var(--accent);
}
.site-header ul, .site-footer ul { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 10px 26px; }
.site-header nav a { color: var(--muted); text-decoration: none; font-weight: 500; font-size: 0.94rem; }
.site-header nav a:hover, .site-header nav a[aria-current] { color: var(--fg); }
.site-header nav a[aria-current] { color: var(--accent); }

main { padding-top: clamp(36px, 5vw, 60px); padding-bottom: 84px; }
.eyebrow {
  margin: 0 0 12px;
  font-size: 0.76rem;
  font-weight: 700;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--accent);
}
h1 { font-size: clamp(2.2rem, 4.7vw, 3.5rem); line-height: 1.08; letter-spacing: -0.035em; margin: 0 0 18px; color: #ffffff; text-wrap: balance; }
h2 { font-size: clamp(1.5rem, 2.6vw, 2.1rem); line-height: 1.18; margin: 0 0 12px; letter-spacing: -0.025em; color: #ffffff; text-wrap: balance; }
h3 { font-size: 1.12rem; line-height: 1.32; margin: 0 0 10px; color: #ffffff; }
p { margin: 0 0 16px; color: #d4d4dc; }
.lead { font-size: clamp(1.04rem, 1.4vw, 1.18rem); color: var(--muted); max-width: 58ch; line-height: 1.65; }
.small { font-size: 0.88rem; color: var(--faint); }

.hero { text-align: center; padding-top: 8px; }
.hero-mark { display: flex; justify-content: center; margin: 0 0 18px; }
.hero-logo {
  display: block;
  width: 76px;
  height: 76px;
  object-fit: contain;
  border-radius: 18px;
  filter: drop-shadow(0 14px 28px rgba(0, 0, 0, 0.75));
}
.hero h1 { max-width: 20ch; margin-inline: auto; }
.hero .lead { margin-inline: auto; }
.hero-meta { margin-bottom: 0; }
.actions { display: flex; flex-wrap: wrap; gap: 12px; justify-content: center; margin: 28px 0 16px; }
.button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--accent);
  color: var(--accent-fg);
  padding: 12px 22px;
  border-radius: var(--radius-sm);
  text-decoration: none;
  font-weight: 700;
  font-size: 0.95rem;
  border: 1px solid var(--accent);
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}
.button:hover { background: var(--accent-hover); border-color: var(--accent-hover); color: var(--accent-fg); }
.button-quiet {
  background: var(--panel);
  color: var(--fg);
  border-color: var(--rule-strong);
}
.button-quiet:hover { background: var(--elevated); border-color: rgba(255, 213, 104, 0.45); color: #ffffff; }

.media-stage { margin: clamp(32px, 4.5vw, 48px) auto 0; max-width: 1080px; }
.monitor-frame {
  border-radius: var(--radius);
  border: 1px solid var(--rule-strong);
  background: var(--inset);
  overflow: hidden;
  box-shadow: var(--elevation);
}
.showcase-video { display: block; width: 100%; height: auto; background: var(--inset); }
.media-caption { margin: 14px 0 0; font-size: 0.88rem; color: var(--faint); }

.spec-strip {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  margin-top: clamp(48px, 6vw, 72px);
  border-top: 1px solid var(--rule);
  border-bottom: 1px solid var(--rule);
}
.spec-cell {
  padding: 22px 20px;
  border-inline-end: 1px solid var(--rule);
}
.spec-cell:last-child { border-inline-end: 0; }
.spec-cell strong { display: block; color: var(--fg); font-size: 1.02rem; font-weight: 700; margin-bottom: 6px; }
.spec-cell strong::before { content: ""; display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: var(--accent); margin-inline-end: 8px; vertical-align: middle; }
.spec-cell span { display: block; font-size: 0.88rem; color: var(--muted); line-height: 1.55; }

.feature { margin-top: clamp(68px, 8vw, 108px); }
.feature-text { max-width: 62ch; margin-bottom: 28px; }
.feature-plain { max-width: 72ch; }
.shot-frame {
  margin: 0;
  border-radius: var(--radius);
  border: 1px solid var(--rule-strong);
  background: var(--inset);
  overflow: hidden;
  box-shadow: var(--elevation);
}
.shot-frame-wide { grid-column: 1 / -1; }
.shot { display: block; width: 100%; height: auto; background: var(--inset); }
.shot-frame figcaption {
  margin: 0;
  padding: 12px 16px;
  font-size: 0.88rem;
  color: var(--muted);
  background: var(--panel);
  border-top: 1px solid var(--rule);
}
.feature-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 24px;
  align-items: start;
}
.feature-grid .feature-text { grid-column: 1 / -1; margin-bottom: 4px; }

.pillars {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 24px;
  padding-top: 32px;
  border-top: 1px solid var(--rule);
}
.pillar { padding: 4px 0; }
.pillar p:last-child { margin-bottom: 0; color: var(--muted); }

.page-head { margin-bottom: 32px; }
.section-block { margin-top: 52px; }
.callout {
  margin-top: clamp(68px, 8vw, 96px);
  padding: 32px;
  background: var(--panel);
  border: 1px solid var(--rule-strong);
  border-top: 2px solid var(--accent);
  border-radius: var(--radius);
}
.callout h2 { margin-top: 0; font-size: 1.4rem; }
.callout p:last-child { margin-bottom: 0; }

.cards { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 22px; margin: 28px 0; }
.card {
  padding: 24px;
  background: var(--panel);
  border: 1px solid var(--rule);
  border-radius: var(--radius);
}
.card h2 { margin-top: 0; font-size: 1.3rem; }
.card-primary { border-color: rgba(255, 213, 104, 0.45); }
.tag { font-size: 0.72rem; font-weight: 700; letter-spacing: 0.07em; text-transform: uppercase; color: var(--accent); margin-inline-start: 8px; }

table { width: 100%; border-collapse: collapse; margin: 16px 0; background: var(--panel); border-radius: var(--radius); overflow: hidden; border: 1px solid var(--rule); }
th, td { text-align: start; vertical-align: top; padding: 12px 14px; border-bottom: 1px solid var(--rule); }
thead th { background: var(--elevated); color: #ffffff; font-weight: 600; }
caption { text-align: start; font-weight: 600; padding-bottom: 10px; color: var(--muted); }

code, pre { font-family: ui-monospace, "Cascadia Mono", Consolas, "Courier New", monospace; font-size: 0.88rem; }
code { background: var(--inset); border: 1px solid var(--rule); padding: 2px 6px; border-radius: 5px; overflow-wrap: anywhere; color: #f4f4f6; }
pre { background: var(--inset); padding: 18px 20px; border-radius: var(--radius-sm); overflow-x: auto; border: 1px solid var(--rule-strong); direction: ltr; text-align: left; }
pre code { background: none; border: 0; padding: 0; }

.notice { border-inline-start: 4px solid var(--accent); padding: 10px 14px; background: var(--panel); border-radius: var(--radius-sm); }
.site-footer { border-top: 1px solid var(--rule); padding-top: 28px; padding-bottom: 48px; color: var(--faint); font-size: 0.88rem; }
.site-footer a { color: var(--muted); }
.site-footer nav { margin-bottom: 14px; }

@media (max-width: 900px) {
  .spec-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .spec-cell { border-bottom: 1px solid var(--rule); }
  .spec-cell:nth-child(2n) { border-inline-end: 0; }
  .spec-cell:nth-last-child(-n+2) { border-bottom: 0; }
  .pillars { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 720px) {
  .feature-grid, .cards, .spec-strip { grid-template-columns: minmax(0, 1fr); }
  .spec-cell { border-inline-end: 0; border-bottom: 1px solid var(--rule); }
  .spec-cell:last-child { border-bottom: 0; }
  .hero-logo { width: 64px; height: 64px; }
}
@media (max-width: 600px) {
  .site-header, main, .site-footer { padding-inline: 16px; }
  table, thead, tbody, tr, th, td { display: block; }
  thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  tr { border-bottom: 1px solid var(--rule); padding: 10px 12px; }
  th, td { border: 0; padding: 4px 0; }
}
@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  a, .button { transition: none; }
}
`;

const CSS_TEXT = CSS.replace(/\r\n/g, '\n');
const CSS_HASH = createHash('sha256').update(CSS_TEXT).digest('hex').slice(0, 8);
const CSS_FILE = `site.${CSS_HASH}.css`;

/**
 * @param {{ tag: string, commit: string, sums?: Map<string, string> | null, sumsSha256?: string | null }} options
 * @returns {Record<string, string>} output path to contents
 */
export function renderSite({ tag, commit, sums = null, sumsSha256 = null }) {
  assertReleaseTag(tag);
  if (sums && !sumsSha256) {
    throw new Error('sumsSha256 must be given when sums are supplied');
  }
  const faVersion = toPersianDigits(versionNumber(tag));
  const files = {
    'index.html': layout({ tag, title: 'Home', active: '/', body: homeBody(tag) }),
    'fa.html': layout({
      tag,
      title: 'خانه',
      active: '/fa',
      lang: 'fa',
      dir: 'rtl',
      description: `JOY Media نسخه ${faVersion}؛ ویرایشگر ویدیوی محلی و آزاد با پشتیبانی لینوکس (دسکتاپ/CLI/Worker و بسته‌های .tar.gz/.deb/AppImage)، شتاب رنگ تا ۴۰× و کامپوزیتور ۸.۷×، ۱۰ رفع اشکال QA زنده، پل‌های محلی Strata و WanGP و ۳۶ عامل کدنویسی محلی ACP.`,
      body: persianHomeBody(tag),
    }),
    'download.html': layout({
      tag,
      title: 'Download',
      active: '/download',
      body: downloadBody(tag, sums),
    }),
    'providers.html': layout({
      tag,
      title: 'AI & ACP Harnesses',
      active: '/providers',
      body: PROVIDERS_BODY,
    }),
    'privacy.html': layout({ tag, title: 'Privacy', active: '/privacy', body: PRIVACY_BODY }),
    'source.html': layout({
      tag,
      title: 'Source and licence',
      active: '/source',
      body: SOURCE_BODY,
    }),
    '404.html': layout({ tag, title: 'Page not found', body: NOT_FOUND_BODY }),
    [CSS_FILE]: CSS_TEXT,
    'site.css': CSS_TEXT,
    _headers: [
      '/*',
      "  Content-Security-Policy: default-src 'self'; script-src 'none'; style-src 'self'; img-src 'self'; media-src 'self'; font-src 'self'; connect-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
      '  X-Content-Type-Options: nosniff',
      '  Referrer-Policy: strict-origin-when-cross-origin',
      '',
      '/site.*.css',
      '  Cache-Control: public, max-age=31536000, immutable',
      '',
    ].join('\n'),
    'build.txt': [
      `site_commit=${commit}`,
      `release_tag=${tag}`,
      `hash_source=${sums ? 'SHA256SUMS.txt' : 'placeholder'}`,
      ...(sumsSha256 ? [`sha256sums_sha256=${sumsSha256}`] : []),
      '',
    ].join('\n'),
  };
  return files;
}
