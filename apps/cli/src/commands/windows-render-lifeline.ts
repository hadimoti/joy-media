import { randomBytes } from 'node:crypto';
import { lstat, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';

/** A single random local pipe, bound before spawning the renderer. */
export async function createWindowsRenderLifeline(directory: string) {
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
      // A renderer still starting must authenticate before receiving EOF, so
      // it can run normal cleanup and write its stopped receipt.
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
        )
          await rm(control);
      } catch {
        /* Preserve any unexpected or replaced file. */
      }
    },
  };
}
