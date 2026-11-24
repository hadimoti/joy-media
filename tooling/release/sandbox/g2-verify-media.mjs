import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';

const movie = resolve(process.argv[2]);
const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
const audioRate = 48_000;
function readTool(command, args) {
  const { status, stdout, stderr, error } = spawnSync(command, args, {
    maxBuffer: 16 * 1024 * 1024,
    timeout: 60_000,
    windowsHide: true,
  });
  assert.equal(error, undefined, String(error));
  assert.equal(status, 0, stderr.toString('utf8'));
  return stdout;
}

const probe = JSON.parse(
  readTool('ffprobe', [
    '-v',
    'error',
    '-count_frames',
    '-show_streams',
    '-show_format',
    '-of',
    'json',
    movie,
  ]).toString('utf8'),
);
assert.equal(probe.streams.length, 2);
const video = probe.streams.find((stream) => stream.codec_type === 'video');
const audio = probe.streams.find((stream) => stream.codec_type === 'audio');
assert.ok(video && audio);
assert.equal(video.codec_name, 'h264');
assert.equal(video.width, 640);
assert.equal(video.height, 360);
assert.equal(video.avg_frame_rate, '30/1');
assert.equal(Number(video.nb_read_frames), 51);
assert.equal(audio.codec_name, 'aac');
assert.equal(Number(audio.sample_rate), audioRate);
assert.equal(audio.channels, 2);
assert.ok(Math.abs(Number(probe.format.duration) - 1.7) <= 0.06);
const decode = ['-hide_banner', '-nostdin', '-v', 'error', '-xerror', '-i', movie];
readTool('ffmpeg', [...decode, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', nullDevice]);
function brightPixelsAt(time) {
  const bytes = readTool('ffmpeg', [
    ...decode,
    '-ss',
    String(time),
    '-frames:v',
    '1',
    '-threads',
    '1',
    '-pix_fmt',
    'rgb24',
    '-f',
    'rawvideo',
    'pipe:1',
  ]);
  assert.equal(bytes.length, 640 * 360 * 3);
  let bright = 0;
  for (let offset = 0; offset < bytes.length; offset += 3) {
    if (bytes[offset] > 168 && bytes[offset + 1] > 168 && bytes[offset + 2] > 168) bright += 1;
  }
  return bright;
}
const beforeTitle = brightPixelsAt(0.1);
const duringTitle = brightPixelsAt(0.8);
assert.ok(beforeTitle < 10 && duringTitle > 100, JSON.stringify({ beforeTitle, duringTitle }));

const pcm = readTool('ffmpeg', [
  ...decode,
  '-map',
  '0:a:0',
  '-c:a',
  'pcm_f32le',
  '-f',
  'f32le',
  'pipe:1',
]);
function rms(start, stop, channel) {
  const from = Math.floor(start * audioRate);
  const to = Math.floor(stop * audioRate);
  assert.ok(to * 8 <= pcm.byteLength);
  let squares = 0;
  for (let frame = from; frame < to; frame += 1)
    squares += pcm.readFloatLE(frame * 8 + channel * 4) ** 2;
  return Math.sqrt(squares / (to - from));
}
function audioWindow(start, end) {
  return [rms(start, end, 0), rms(start, end, 1)];
}
const beforeAudio = audioWindow(0.05, 0.3);
const duringAudio = audioWindow(0.58, 1.2);
const afterAudio = audioWindow(1.53, 1.66);
assert.ok([...beforeAudio, ...afterAudio].every((value) => value < 0.01));
assert.ok(duringAudio[0] > 0.12 && duringAudio[1] > 0.09 && duringAudio[0] > duringAudio[1] * 1.15);
const hash = createHash('sha256');
for await (const chunk of createReadStream(movie)) hash.update(chunk);
console.log(
  JSON.stringify({
    schema: 'joy-media.g2-independent-decode/1',
    file: movie,
    sha256: hash.digest('hex'),
    fullDecode: true,
    video: {
      codec: video.codec_name,
      width: video.width,
      height: video.height,
      frameRate: video.avg_frame_rate,
      frames: Number(video.nb_read_frames),
    },
    audio: { codec: audio.codec_name, sampleRate: audioRate, channels: audio.channels },
    durationSeconds: Number(probe.format.duration),
    frameContent: { beforeTitle, duringTitle },
    stereoRms: { beforeAudio, duringAudio, afterAudio },
  }),
);
