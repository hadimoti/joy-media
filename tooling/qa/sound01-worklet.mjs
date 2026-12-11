// Opt-in synthetic qualification. This creates and retains an isolated profile.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
if (process.platform !== 'win32' || root.toLowerCase() !== 'c:\\jgp\\v114-candidate-port-ui-r37')
  throw Error('Run only from the specified Windows checkout');
const electron = join(root, 'apps/desktop/node_modules/electron/dist/electron.exe');
if (!existsSync(electron))
  throw Error('Existing local Electron runtime is required; installation is forbidden');
const systemRoot = process.env.SystemRoot;
if (!systemRoot) throw Error('SystemRoot is required');
const read = (name) => readFileSync(join(root, 'packages/audio-core/src', name), 'utf8');
const effects = read('effects.ts');
const worklet = read('master-limiter-worklet.ts');
const compile = (source) =>
  ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
// The only runtime import of the worklet is effects.js. Bundle both unmodified
// sources in memory and fail closed if another runtime dependency appears.
const effectsJs = compile(effects);
const workletJs = compile(worklet);
const bundle =
  `const effects = (() => { const exports = {};\n${effectsJs}\nreturn exports; })();\n` +
  `(() => { const exports = {}; const require = name => { if (name !== './effects.js') throw Error('Unexpected dependency: ' + name); return effects; };\n${workletJs}\n})();`;
const offline = { exports: {} };
new Function('exports', effectsJs)(offline.exports);
const sampleRate = 48000,
  length = 512,
  boundary = 256;
const setting = { enabled: true, ceiling: -6, releaseUs: 200000 };
const left = new Float32Array(length),
  right = new Float32Array(length);
for (let i = 0; i < length; i++) {
  left[i] = i === 0 ? 2 : ((i % 7) - 3) * 0.055;
  right[i] = i === 0 ? -1.3 : ((i % 11) - 5) * 0.035;
}
const expected = (reset) => {
  const limiter = new offline.exports.StereoPeakLimiter(
    setting.ceiling,
    setting.releaseUs,
    sampleRate,
  );
  const channels = limiter.process(left.subarray(0, boundary), right.subarray(0, boundary));
  const next = reset
    ? new offline.exports.StereoPeakLimiter(setting.ceiling, setting.releaseUs, sampleRate)
    : limiter;
  const tail = next.process(left.subarray(boundary), right.subarray(boundary));
  return channels.map((channel, n) => [...channel, ...tail[n]]);
};
const cases = [
  { name: 'default-bypass', setting: null, expected: [Array.from(left), Array.from(right)] },
  {
    name: 'disabled-bypass',
    setting: { ...setting, enabled: false },
    expected: [Array.from(left), Array.from(right)],
  },
  { name: 'enabled-state-across-blocks', setting, expected: expected(false) },
  { name: 'reset-at-boundary', setting, reset: true, expected: expected(true) },
];
if (
  !cases[2].expected.some((channel, c) =>
    channel.some((v, i) => i >= boundary && Math.abs(v - cases[3].expected[c][i]) > 1e-4),
  )
)
  throw Error('Reset fixture does not distinguish retained limiter state');
const scratch = mkdtempSync(join(root, 'sound01-synthetic-'));
const profile = join(scratch, 'profile'),
  temp = join(scratch, 'temp');
mkdirSync(profile);
mkdirSync(temp);
const childEnv = {
  SystemRoot: systemRoot,
  WINDIR: systemRoot,
  PATH: join(systemRoot, 'System32'),
  USERPROFILE: scratch,
  APPDATA: scratch,
  LOCALAPPDATA: scratch,
  TEMP: temp,
  TMP: temp,
};
const payload = {
  profile,
  temp,
  bundle,
  sampleRate,
  boundary,
  left: Array.from(left),
  right: Array.from(right),
  cases,
};
const child = spawnSync(
  electron,
  [
    join(root, 'tooling/qa/sound01-worklet-electron.cjs'),
    `--user-data-dir=${profile}`,
    `--disk-cache-dir=${join(scratch, 'cache')}`,
    '--disable-background-networking',
    '--proxy-server=http://127.0.0.1:9',
    '--proxy-bypass-list=<-loopback>',
    '--disable-gpu',
  ],
  {
    cwd: root,
    env: childEnv,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  },
);
const marker = child.stdout?.split(/\r?\n/u).find((line) => line.startsWith('SOUND01_RESULT:'));
if (child.error || child.status !== 0 || !marker)
  throw Error(
    `Electron failed (${child.error?.message ?? child.status}); scratch: ${scratch}; ${(child.stderr ?? '').slice(-2000)} ${(child.stdout ?? '').slice(-2000)}`,
  );
const result = JSON.parse(marker.slice('SOUND01_RESULT:'.length));
console.log(
  JSON.stringify(
    {
      scratch,
      hashes: Object.fromEntries(
        [
          ['effects.ts', effects],
          ['master-limiter-worklet.ts', worklet],
          ['bundle', bundle],
        ].map(([name, source]) => [name, createHash('sha256').update(source).digest('hex')]),
      ),
      ...result,
    },
    null,
    2,
  ),
);
if (!result.passed) process.exitCode = 1;
