import { spawn } from 'node:child_process';
import { lstatSync } from 'node:fs';

export const NATIVE_AAC_UNAVAILABLE =
  'FFmpeg is required on PATH for Linux AAC export. Install FFmpeg and ffprobe and retry.';

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

/** Mux only private paths. The caller owns the files and must validate the full final decode. */
export async function muxNativeAac(
  video: string,
  pcm: string,
  output: string,
  sampleRate: number,
  bitrate: number,
  signal: AbortSignal,
): Promise<void> {
  if (process.platform !== 'linux') throw new Error('Native AAC export requires Linux.');
  signal.throwIfAborted();
  try {
    lstatSync(output);
    throw new Error('Native AAC output already exists.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const child = spawn(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-n',
      '-f',
      'mp4',
      '-enable_drefs',
      '0',
      '-protocol_whitelist',
      'file',
      '-i',
      video,
      '-f',
      'f32le',
      '-ar',
      String(sampleRate),
      '-ac',
      '2',
      '-protocol_whitelist',
      'file',
      '-i',
      pcm,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      String(bitrate),
      '-fs',
      String(512 * 1024 * 1024),
      '-movflags',
      '+faststart',
      output,
    ],
    { stdio: 'ignore', detached: true },
  );
  let interrupted = false;
  let timedOut = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const terminate = () => {
    interrupted = true;
    if (child.pid === undefined) return;
    signalGroup(child.pid, 'SIGTERM');
    killTimer ??= setTimeout(() => signalGroup(child.pid!, 'SIGKILL'), 2000);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    terminate();
  }, 120_000);
  signal.addEventListener('abort', terminate);
  if (signal.aborted) terminate();
  let error: NodeJS.ErrnoException | undefined;
  let code: number | null = null;
  let groupStuck = false;
  try {
    code = await new Promise<number | null>((resolve) => {
      child.once('error', (caught: NodeJS.ErrnoException) => {
        error = caught;
      });
      child.once('close', resolve);
    });
  } finally {
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    signal.removeEventListener('abort', terminate);
    if (child.pid !== undefined && groupAlive(child.pid)) {
      signalGroup(child.pid, 'SIGKILL');
      const deadline = Date.now() + 4000;
      while (groupAlive(child.pid) && Date.now() < deadline)
        await new Promise((done) => setTimeout(done, 50));
      groupStuck = groupAlive(child.pid);
    }
  }
  if (groupStuck) throw new Error('Native AAC encoder process group did not terminate.');
  if (error?.code === 'ENOENT') throw new Error(NATIVE_AAC_UNAVAILABLE);
  if (error) throw new Error('The native AAC encoder could not start.');
  if (interrupted)
    throw new Error(
      timedOut ? 'The native AAC encoder timed out.' : 'The native AAC export was stopped.',
    );
  if (code !== 0) throw new Error('The native AAC encoder failed.');
}
