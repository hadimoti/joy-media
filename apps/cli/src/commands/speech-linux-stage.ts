import { spawnSync } from 'node:child_process';
import { constants, openSync } from 'node:fs';
import { isAbsolute } from 'node:path';

// Linux O_TMPFILE includes O_DIRECTORY; open() creates no removable pathname.
const LINUX_O_TMPFILE = 0o20200000;
const LINK_ANONYMOUS = [
  'import ctypes,os,sys',
  'libc=ctypes.CDLL(None,use_errno=True)',
  'libc.linkat.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_int,ctypes.c_char_p,ctypes.c_int]',
  'libc.linkat.restype=ctypes.c_int',
  "r=libc.linkat(-100,b'/proc/self/fd/3',4,os.fsencode(sys.argv[1]),0x400)",
  'os._exit(0 if r==0 else ctypes.get_errno())',
].join(';');

export function openLinuxSpeechStage(directory: string): number {
  if (process.platform !== 'linux') throw new Error('Linux is required');
  return openSync(directory, LINUX_O_TMPFILE | constants.O_RDWR, 0o600);
}

/** A non-success other than EEXIST may have linked the output before interruption. */
export function linkLinuxSpeechStage(
  python: string,
  stageFd: number,
  directoryFd: number,
  basename: string,
): void {
  if (
    process.platform !== 'linux' ||
    !isAbsolute(python) ||
    !basename ||
    basename === '.' ||
    basename === '..' ||
    basename.includes('/') ||
    basename.includes('\0')
  )
    throw new Error('Invalid anonymous speech publication request');
  const result = spawnSync(python, ['-I', '-S', '-B', '-c', LINK_ANONYMOUS, basename], {
    shell: false,
    stdio: ['ignore', 'ignore', 'ignore', stageFd, directoryFd],
    timeout: 5_000,
  });
  if (result.status === 0 && result.signal === null && result.error === undefined) return;
  if (result.status === 17 && result.signal === null && result.error === undefined) {
    const error = new Error('Speech output exists') as NodeJS.ErrnoException;
    error.code = 'EEXIST';
    throw error;
  }
  throw new Error('Anonymous speech publication could not be verified');
}
