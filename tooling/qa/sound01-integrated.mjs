// Opt-in only: retains an isolated synthetic Electron profile in this checkout.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
if (process.platform !== 'win32' || root.toLowerCase() !== 'c:\\jgp\\v114-candidate-port-ui-r37')
  throw Error('Wrong checkout or platform');
const electron = join(root, 'apps/desktop/node_modules/electron/dist/electron.exe');
if (!existsSync(electron) || !process.env.SystemRoot)
  throw Error('Existing Electron runtime and SystemRoot required');
const requireFromApp = createRequire(join(root, 'apps/editor-web/package.json'));
const ts = requireFromApp('typescript');
const { build } = await import(pathToFileURL(requireFromApp.resolve('vite')).href);
const read = (path) => readFileSync(join(root, path), 'utf8');
const compile = (source) =>
  ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
const sources = Object.fromEntries(
  [
    'packages/audio-core/src/effects.ts',
    'packages/audio-core/src/processing.ts',
    'packages/audio-core/src/analysis.ts',
    'packages/audio-core/src/offline.ts',
    'packages/audio-core/src/master-limiter-worklet.ts',
    'apps/editor-web/src/preview-master-limiter.ts',
    'apps/editor-web/src/preview-mix-bus.ts',
  ].map((path) => [path, read(path)]),
);
const cache = {};
function load(name) {
  if (cache[name]) return cache[name].exports;
  const path = `packages/audio-core/src/${name}.ts`;
  if (!(path in sources)) throw Error(`Unexpected offline dependency ${name}`);
  const module = (cache[name] = { exports: {} });
  new Function('exports', 'require', 'module', compile(sources[path]))(
    module.exports,
    (specifier) => {
      if (!/^\.\/(effects|processing|analysis)\.js$/.test(specifier))
        throw Error(`Unexpected import ${specifier}`);
      return load(specifier.slice(2, -3));
    },
    module,
  );
  return module.exports;
}
const { renderOfflineAudio } = load('offline');
// Same Vite worker URL import as App.tsx, with output retained in memory only.
const entry = 'virtual:sound01-integrated';
const built = await build({
  configFile: false,
  root,
  logLevel: 'silent',
  plugins: [
    {
      name: 'sound01-integrated',
      resolveId(id) {
        if (id === entry) return id;
      },
      load(id) {
        if (id === entry)
          return "import url from '/packages/audio-core/src/master-limiter-worklet.ts?worker&url'; console.log(url);";
      },
    },
  ],
  build: { write: false, emptyOutDir: false, rollupOptions: { input: entry } },
});
const assets = built.output.filter(
  (item) => item.type === 'asset' && String(item.source).includes('joy-master-limiter'),
);
if (assets.length !== 1) throw Error('Expected one bundled worklet');
const worklet = String(assets[0].source);
const rendererModules = [
  'apps/editor-web/src/preview-master-limiter.ts',
  'apps/editor-web/src/preview-mix-bus.ts',
]
  .map((path) => `(function(){const exports={}; ${compile(sources[path])}\nreturn exports;})()`)
  .join(',');

const sampleRate = 48000,
  length = 1536,
  boundary = 768;
const setting = { enabled: true, ceiling: -6, releaseUs: 200000 };
const signals = [0, 1].map((n) =>
  [0, 1].map((c) =>
    Array.from({ length }, (_, i) =>
      Math.fround(
        i === 0
          ? (n === 0 ? 1.2 : 0.7) * (c ? -0.8 : 1)
          : (((i * (n + 2) + c) % 17) - 8) * (n ? 0.018 : 0.022),
      ),
    ),
  ),
);
function offline(enabled, start = 0, end = length) {
  const clips = signals.map((channels, i) => ({
    clipId: `source${i}`,
    samples: Float32Array.from(channels[0].slice(start, end)),
    channelData: channels.map((channel) => Float32Array.from(channel.slice(start, end))),
    startUs: 0,
    config: { gain: 1, pan: 0, mute: false, solo: false },
    effects: [],
  }));
  const buses = [
    {
      id: 'master',
      gain: 1,
      pan: 0,
      mute: false,
      solo: false,
      inputs: clips.map((c) => c.clipId),
      masterLimiter: { ...setting, enabled },
    },
  ];
  return renderOfflineAudio(clips, buses, {
    sampleRate,
    channels: 2,
    startUs: 0,
    endUs: ((end - start) * 1e6) / sampleRate,
  }).channelData.map((a) => Array.from(a));
}
const enabled = offline(true),
  disabled = offline(false);
const first = offline(true, 0, boundary),
  last = offline(true, boundary, length);
const reset = first.map((channel, c) => channel.concat(last[c]));
if (
  !enabled.some((channel, c) =>
    channel.some((v, i) => i >= boundary && Math.abs(v - reset[c][i]) > 1e-4),
  )
)
  throw Error('Fixture cannot distinguish reset');
if (!enabled.some((channel, c) => channel.some((v, i) => Math.abs(v - disabled[c][i]) > 1e-4)))
  throw Error('Fixture cannot distinguish enabled');
const scratch = mkdtempSync(join(root, 'sound01-integrated-'));
const profile = join(scratch, 'profile'),
  temp = join(scratch, 'temp');
mkdirSync(profile);
mkdirSync(temp);
const systemRoot = process.env.SystemRoot;
const child = spawnSync(
  electron,
  [
    join(root, 'tooling/qa/sound01-integrated-electron.cjs'),
    `--user-data-dir=${profile}`,
    `--disk-cache-dir=${join(scratch, 'cache')}`,
    '--disable-background-networking',
    '--proxy-server=http://127.0.0.1:9',
    '--proxy-bypass-list=<-loopback>',
    '--disable-gpu',
  ],
  {
    cwd: root,
    env: {
      SystemRoot: systemRoot,
      WINDIR: systemRoot,
      PATH: join(systemRoot, 'System32'),
      USERPROFILE: scratch,
      APPDATA: scratch,
      LOCALAPPDATA: scratch,
      TEMP: temp,
      TMP: temp,
    },
    input: JSON.stringify({
      profile,
      temp,
      worklet,
      rendererModules,
      sampleRate,
      length,
      boundary,
      setting,
      signals,
      enabled,
      disabled,
      reset,
    }),
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  },
);
const marker = child.stdout?.split(/\r?\n/).find((line) => line.startsWith('SOUND01_INTEGRATED:'));
if (child.error || child.status !== 0 || !marker)
  throw Error(
    `Electron failed: ${child.error?.message ?? child.status}; scratch=${scratch}; ${(child.stderr ?? '').slice(-3000)} ${(child.stdout ?? '').slice(-3000)}`,
  );
const result = JSON.parse(marker.slice('SOUND01_INTEGRATED:'.length));
const hashes = Object.fromEntries(
  [
    ...Object.entries(sources),
    ['vite-worklet', worklet],
    ['renderer-modules', rendererModules],
  ].map(([key, value]) => [key, createHash('sha256').update(value).digest('hex')]),
);
console.log(JSON.stringify({ scratch, hashes, ...result }, null, 2));
if (!result.passed) process.exitCode = 1;
