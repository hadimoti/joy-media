// Opt-in synthetic qualification; all media is held in memory and passed through pipes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
if (process.platform !== 'win32' || root.toLowerCase() !== 'c:\\jgp\\v114-candidate-port-ui-r37')
  throw Error('This qualification is restricted to the specified Windows checkout');
const ffmpeg = process.argv[2];
const diagnose = process.argv[3] === '--diagnose';
if (
  (process.argv.length !== 3 && !(process.argv.length === 4 && diagnose)) ||
  !ffmpeg ||
  !isAbsolute(ffmpeg) ||
  !existsSync(ffmpeg)
)
  throw Error(
    'Supply the absolute path to an existing local FFmpeg executable and optionally --diagnose',
  );
if (process.env.FFREPORT) throw Error('FFREPORT must be unset before this pipe-only qualification');
const requireFromApp = createRequire(join(root, 'apps/editor-web/package.json'));
const ts = requireFromApp('typescript');
const names = ['effects', 'processing', 'analysis', 'offline'];
const sources = Object.fromEntries(
  names.map((name) => [
    name,
    readFileSync(join(root, `packages/audio-core/src/${name}.ts`), 'utf8'),
  ]),
);
const cache = {};
function load(name) {
  if (cache[name]) return cache[name].exports;
  if (!(name in sources)) throw Error(`Unexpected offline dependency: ${name}`);
  const module = (cache[name] = { exports: {} });
  const js = ts.transpileModule(sources[name], {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  new Function('exports', 'require', 'module', js)(
    module.exports,
    (specifier) => {
      if (!/^\.\/(effects|processing|analysis)\.js$/.test(specifier))
        throw Error(`Unexpected offline import: ${specifier}`);
      return load(specifier.slice(2, -3));
    },
    module,
  );
  return module.exports;
}

const sampleRate = 48_000,
  frames = sampleRate * 2,
  ceiling = 10 ** (-6 / 20);
const source = [440, 660].map((frequency, channel) =>
  Float32Array.from(
    { length: frames },
    (_, i) => (channel ? 0.54 : 0.84) * Math.sin((2 * Math.PI * frequency * i) / sampleRate),
  ),
);
const clip = {
  clipId: 'synthetic',
  samples: source[0],
  channelData: source,
  startUs: 0,
  config: { gain: 1, pan: 0, mute: false, solo: false },
  effects: [],
};
function render(enabled) {
  const bus = {
    id: 'master',
    gain: 1,
    pan: 0,
    mute: false,
    solo: false,
    inputs: ['synthetic'],
    masterLimiter: { enabled, ceiling: -6, releaseUs: 200_000 },
  };
  return load('offline').renderOfflineAudio([clip], [bus], {
    sampleRate,
    channels: 2,
    startUs: 0,
    endUs: 2_000_000,
  }).channelData;
}
function interleave(channels) {
  const bytes = Buffer.alloc(channels[0].length * 2 * 4);
  for (let i = 0; i < channels[0].length; i++)
    for (let c = 0; c < 2; c++) bytes.writeFloatLE(channels[c][i], (i * 2 + c) * 4);
  return bytes;
}
const encodeArgs = [
  '-nostdin',
  '-v',
  'error',
  '-f',
  'f32le',
  '-ar',
  String(sampleRate),
  '-ac',
  '2',
  '-protocol_whitelist',
  'pipe',
  '-i',
  'pipe:0',
  '-map',
  '0:a:0',
  '-c:a',
  'aac',
  '-profile:a',
  'aac_low',
  '-b:a',
  '128000',
  '-movflags',
  'frag_keyframe+empty_moov',
  '-f',
  'mp4',
  'pipe:1',
];
const decodeArgs = [
  '-nostdin',
  '-v',
  'error',
  '-f',
  'mov',
  '-enable_drefs',
  '0',
  '-protocol_whitelist',
  'pipe',
  '-c:a',
  'aac',
  '-i',
  'pipe:0',
  '-map',
  '0:a:0',
  '-c:a',
  'pcm_f32le',
  '-f',
  'f32le',
  'pipe:1',
];
function ffmpegPipe(args, input) {
  const child = spawnSync(ffmpeg, args, {
    cwd: root,
    input,
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  if (child.error || child.status !== 0)
    throw Error(
      `FFmpeg failed (${child.error?.message ?? child.status}): ${child.stderr?.toString('utf8').slice(-2000)}`,
    );
  return child.stdout;
}
const ffmpegVersion = ffmpegPipe(['-version'], Buffer.alloc(0))
  .toString('utf8')
  .split(/\r?\n/, 1)[0];
function stats(channels) {
  return channels.map((channel) => {
    let peak = 0,
      sumSquares = 0;
    for (const value of channel) {
      assert(Number.isFinite(value), 'Non-finite audio sample');
      peak = Math.max(peak, Math.abs(value));
    }
    // Interior one-second window excludes encoder priming and end padding.
    for (let i = sampleRate / 2; i < sampleRate * 1.5; i++) sumSquares += channel[i] ** 2;
    return { peak, rms: Math.sqrt(sumSquares / sampleRate) };
  });
}
function deinterleave(bytes, expectedFrames = frames) {
  assert.equal(bytes.length % 8, 0, 'Decoded float PCM must have whole stereo frames');
  const length = bytes.length / 8;
  assert(
    length >= expectedFrames - 2048 && length <= expectedFrames + 4096,
    `Unexpected decoded length: ${length}`,
  );
  return [0, 1].map((c) =>
    Float32Array.from({ length }, (_, i) => bytes.readFloatLE((i * 2 + c) * 4)),
  );
}

if (diagnose) {
  // Report peaks with sample positions, rather than excluding any inconvenient transient.
  function region(channel, start, end) {
    let peak = 0,
      at = start,
      sum = 0,
      overOne = 0;
    for (let i = start; i < end; i++) {
      const value = Math.abs(channel[i]);
      assert(Number.isFinite(value), 'Non-finite audio sample');
      if (value > peak) {
        peak = value;
        at = i;
      }
      sum += value * value;
      if (value > 1) overOne++;
    }
    return { peak, at, rms: Math.sqrt(sum / (end - start)), overOne };
  }
  function describe(channels, inputFrames, margin = 4096) {
    return channels.map((channel) => ({
      total: region(channel, 0, channel.length),
      first: region(channel, 0, margin),
      interior: region(channel, margin, inputFrames - margin),
      last: region(channel, inputFrames - margin, channel.length),
    }));
  }
  function roundtrip(channels, container = 'mp4') {
    const bytes = interleave(channels);
    let encoded, decoded;
    if (container === 'pcm') {
      decoded = ffmpegPipe(
        [
          '-nostdin',
          '-v',
          'error',
          '-f',
          'f32le',
          '-ar',
          String(sampleRate),
          '-ac',
          '2',
          '-protocol_whitelist',
          'pipe',
          '-i',
          'pipe:0',
          '-map',
          '0:a:0',
          '-c:a',
          'pcm_f32le',
          '-f',
          'f32le',
          'pipe:1',
        ],
        bytes,
      );
    } else if (container === 'adts') {
      encoded = ffmpegPipe(
        [
          '-nostdin',
          '-v',
          'error',
          '-f',
          'f32le',
          '-ar',
          String(sampleRate),
          '-ac',
          '2',
          '-protocol_whitelist',
          'pipe',
          '-i',
          'pipe:0',
          '-map',
          '0:a:0',
          '-c:a',
          'aac',
          '-profile:a',
          'aac_low',
          '-b:a',
          '128000',
          '-f',
          'adts',
          'pipe:1',
        ],
        bytes,
      );
      decoded = ffmpegPipe(
        [
          '-nostdin',
          '-v',
          'error',
          '-f',
          'aac',
          '-protocol_whitelist',
          'pipe',
          '-c:a',
          'aac',
          '-i',
          'pipe:0',
          '-map',
          '0:a:0',
          '-c:a',
          'pcm_f32le',
          '-f',
          'f32le',
          'pipe:1',
        ],
        encoded,
      );
    } else {
      encoded = ffmpegPipe(encodeArgs, bytes);
      decoded = ffmpegPipe(decodeArgs, encoded);
    }
    if (container === 'pcm') assert(decoded.equals(bytes), 'PCM control changed sample bytes');
    return {
      encodedBytes: encoded?.length ?? null,
      decodedSha256: createHash('sha256').update(decoded).digest('hex'),
      decoded: deinterleave(decoded, channels[0].length),
    };
  }
  function excursions(channel, threshold) {
    let count = 0,
      first = null,
      last = null;
    for (let i = 0; i < channel.length; i++)
      if (Math.abs(channel[i]) > threshold) {
        count++;
        first ??= i;
        last = i;
      }
    return { threshold, count, first, last };
  }
  function alignmentError(input, output, shift) {
    let sum = 0;
    for (let i = 24000; i < 72000; i++) sum += (input[i] - output[i + shift]) ** 2;
    return Math.sqrt(sum / 48000);
  }
  console.log(
    JSON.stringify({
      diagnostic: true,
      ffmpegPath: ffmpeg,
      ffmpegVersion,
      sampleRate,
      ceiling,
      encodeArgs,
      decodeArgs,
      sourceSha256: Object.fromEntries(
        Object.entries(sources).map(([name, text]) => [
          name,
          createHash('sha256').update(text).digest('hex'),
        ]),
      ),
    }),
  );
  for (const enabled of [false, true]) {
    const pcm = render(enabled);
    const faded = pcm.map((ch) =>
      Float32Array.from(ch, (v, i) => v * Math.min(1, i / 4096, (frames - 1 - i) / 4096)),
    );
    const padded = pcm.map((ch) => {
      const out = new Float32Array(frames + 16384);
      out.set(ch, 8192);
      return out;
    });
    for (const [fixture, input, container] of [
      ['original', pcm, 'mp4'],
      ['original', pcm, 'adts'],
      ['original', pcm, 'pcm'],
      ['fade-4096', faded, 'mp4'],
      ['silence-pad-8192', padded, 'mp4'],
    ]) {
      const result = roundtrip(input, container);
      console.log(
        JSON.stringify({
          state: enabled ? 'enabled' : 'disabled',
          fixture,
          container,
          inputFrames: input[0].length,
          decodedFrames: result.decoded[0].length,
          encodedBytes: result.encodedBytes,
          decodedSha256: result.decodedSha256,
          pcm: describe(input, input[0].length),
          decoded: describe(result.decoded, input[0].length),
          ...(fixture === 'original' && container === 'mp4'
            ? {
                originalDetails: result.decoded.map((channel, c) => ({
                  abovePcmPlusTolerance: excursions(
                    channel,
                    region(input[c], 0, frames).peak + 0.12,
                  ),
                  aboveCeiling: excursions(channel, ceiling),
                  quarterSecondPeaks: Array.from(
                    { length: 8 },
                    (_, i) => region(channel, i * 12000, (i + 1) * 12000).peak,
                  ),
                  alignmentRmsError: {
                    shift0: alignmentError(input[c], channel, 0),
                    shift1024: alignmentError(input[c], channel, 1024),
                  },
                })),
              }
            : {}),
        }),
      );
    }
  }
  process.exit(0);
}

const results = {};
for (const enabled of [false, true]) {
  const pcm = render(enabled);
  assert(
    pcm.length === 2 && pcm.every((channel) => channel.length === frames),
    'Unexpected offline output',
  );
  if (!enabled)
    for (let c = 0; c < 2; c++)
      for (let i = 0; i < frames; i++)
        assert(
          Math.abs(pcm[c][i] - source[c][i]) <= 1e-6,
          `Bypassed PCM differs at channel ${c}, frame ${i}`,
        );
  const encoded = ffmpegPipe(encodeArgs, interleave(pcm));
  assert(
    encoded.length > 100 && encoded.toString('ascii', 4, 8) === 'ftyp',
    'Expected encoded MP4',
  );
  const decoded = deinterleave(ffmpegPipe(decodeArgs, encoded));
  const before = stats(pcm),
    after = stats(decoded);
  console.log(
    JSON.stringify({
      state: enabled ? 'enabled' : 'disabled',
      encodedBytes: encoded.length,
      decodedFrames: decoded[0].length,
      pcm: before,
      decoded: after,
    }),
  );
  for (let c = 0; c < 2; c++) {
    assert(Math.abs(after[c].rms - before[c].rms) < 0.06, `Channel ${c} AAC RMS differs from PCM`);
    assert(
      after[c].peak <= before[c].peak + 0.12,
      `Channel ${c} AAC peak overshoot exceeds tolerance`,
    );
    assert(after[c].peak >= before[c].peak - 0.15, `Channel ${c} AAC peak is unexpectedly low`);
  }
  if (enabled) {
    assert(
      before.every((channel) => channel.peak <= ceiling + 1e-6),
      'Offline sample ceiling exceeded',
    );
    assert(
      after.every((channel) => channel.peak <= ceiling + 0.12),
      'Decoded sample peak exceeds AAC tolerance',
    );
  }
  results[enabled ? 'enabled' : 'disabled'] = {
    encodedBytes: encoded.length,
    decodedFrames: decoded[0].length,
    pcm: before,
    decoded: after,
  };
}
for (let c = 0; c < 2; c++) {
  assert(
    results.disabled.pcm[c].rms > results.enabled.pcm[c].rms * 1.25,
    'PCM fixture does not distinguish limiter states',
  );
  assert(
    results.disabled.decoded[c].rms > results.enabled.decoded[c].rms * 1.25,
    'AAC decode does not distinguish limiter states',
  );
}
assert(results.disabled.pcm[0].peak > ceiling + 0.2, 'Bypassed fixture does not exceed ceiling');
console.log(
  JSON.stringify(
    {
      passed: true,
      sampleRate,
      ceiling,
      encodeArgs,
      decodeArgs,
      sourceSha256: Object.fromEntries(
        Object.entries(sources).map(([name, text]) => [
          name,
          createHash('sha256').update(text).digest('hex'),
        ]),
      ),
      ffmpegPath: ffmpeg,
      ffmpegVersion,
      results,
    },
    null,
    2,
  ),
);
