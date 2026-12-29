import { randomBytes } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { lstat, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { join } from 'node:path';

export interface WindowsRenderLifelineServer {
  confirmed(): boolean;
  setChildPid(pid: number | undefined): void;
  disconnect(): void;
  close(): Promise<void>;
}

/** A single random local pipe, bound before spawning the Windows GUI offscreen renderer. */
export async function createWindowsRenderLifeline(
  directory: string,
): Promise<WindowsRenderLifelineServer> {
  const pipe = String.raw`\\.\pipe\joy-render-` + randomBytes(24).toString('hex');
  const nonce = randomBytes(32).toString('hex');
  const control = join(directory, 'parent-lifeline.json');
  const bytes = JSON.stringify({ version: 1, pipe, nonce });
  let expectedPid: number | undefined;
  let connection: Socket | undefined;
  let authenticated = false;
  let closed = false;
  let stopRequested = false;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    if (closed || connection !== undefined || sockets.size >= 4) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setTimeout(1500, () => socket.destroy());
    let message = '';
    const receive = (chunk: Buffer) => {
      message += chunk.toString('utf8');
      if (message.length > 96) {
        socket.destroy();
        return;
      }
      if (!message.endsWith('\n')) return;
      if (
        closed ||
        connection !== undefined ||
        expectedPid === undefined ||
        message !== `${nonce} ${expectedPid}\n`
      ) {
        socket.destroy();
        return;
      }
      socket.off('data', receive);
      socket.setTimeout(0);
      connection = socket;
      authenticated = true;
      socket.write('ready\n');
      if (stopRequested) socket.end();
      server.close();
      for (const other of sockets) if (other !== socket) other.destroy();
    };
    socket.on('data', receive);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipe, resolve);
  });
  try {
    await writeFile(control, bytes, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    confirmed: () => authenticated,
    setChildPid(pid: number | undefined) {
      if (!Number.isSafeInteger(pid) || pid === undefined || pid < 1 || expectedPid !== undefined)
        throw new Error('Invalid renderer process identity.');
      expectedPid = pid;
    },
    disconnect() {
      if (closed || stopRequested) return;
      stopRequested = true;
      if (connection === undefined) return;
      connection?.end();
      for (const socket of sockets) if (socket !== connection) socket.destroy();
      server.close();
    },
    async close() {
      closed = true;
      for (const socket of sockets) socket.destroy();
      server.close();
      try {
        const stat = await lstat(control);
        if (
          stat.isFile() &&
          !stat.isSymbolicLink() &&
          stat.nlink === 1 &&
          (await readFile(control, 'utf8')) === bytes
        ) {
          await rm(control);
        }
      } catch {
        /* Preserve any unexpected or replaced file. */
      }
    },
  };
}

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
