import { lstatSync, realpathSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';

/** Connect before renderer initialization; any subsequent parent loss stops it. */
export function connectWindowsRenderLifeline(
  directory: string,
  readControl: (path: string, limit: number) => Buffer,
  stop: () => void,
): Promise<Socket> {
  const canonical = realpathSync(directory);
  const path = join(canonical, 'parent-lifeline.json');
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || realpathSync(path) !== path)
    return Promise.reject(new Error('Invalid renderer parent control file.'));
  const value: unknown = JSON.parse(readControl(path, 512).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return Promise.reject(new Error('Invalid renderer parent control.'));
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).sort().join(',') !== 'nonce,pipe,version' ||
    record.version !== 1 ||
    typeof record.pipe !== 'string' ||
    !/^\\\\\.\\pipe\\joy-render-[a-f0-9]{48}$/u.test(record.pipe) ||
    typeof record.nonce !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(record.nonce)
  )
    return Promise.reject(new Error('Invalid renderer parent control.'));
  return new Promise((resolve, reject) => {
    const socket = createConnection(record.pipe as string);
    let ready = false;
    let ended = false;
    const fail = () => {
      if (ended) return;
      ended = true;
      socket.destroy();
      if (ready) stop();
      else reject(new Error('The renderer parent connection was not confirmed.'));
    };
    socket.on('error', fail);
    socket.on('end', fail);
    socket.on('close', fail);
    socket.setTimeout(5000, fail);
    socket.once('connect', () => socket.write(`${record.nonce} ${process.pid}\n`));
    let reply = '';
    const receive = (chunk: Buffer) => {
      reply += chunk.toString('utf8');
      if (reply.length > 6 || !'ready\n'.startsWith(reply)) {
        fail();
        return;
      }
      if (reply !== 'ready\n') return;
      socket.off('data', receive);
      socket.setTimeout(0);
      ready = true;
      resolve(socket);
    };
    socket.on('data', receive);
  });
}
