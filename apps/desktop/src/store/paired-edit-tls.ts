import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { type Socket } from 'node:net';
import { createServer } from 'node:tls';
import {
  pairedEditFrame,
  readPairedEditFrame,
  PAIRED_EDIT_DEADLINE_MS,
  PAIRED_EDIT_REFUSAL,
} from '@joy-media/project-persistence/desktop';
import {
  type PairedEditGrantStore,
  type PairedEditScope,
  validatePairedEditRequest,
} from './paired-edit-guard.js';

const CONNECTIONS = 16;
const fail = () => new Error(PAIRED_EDIT_REFUSAL);

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Opt-in only. The caller must securely hand off the pin and grant, revoke on every
// scope/lifecycle change, and make dispatch honor abort. close() drains admitted work;
// it cannot force a non-cooperative dispatch to settle.
export async function listenPairedEdit(options: {
  cert: string | Buffer;
  key: string | Buffer;
  scope: PairedEditScope;
  grants: PairedEditGrantStore;
  dispatch: (request: string, signal: AbortSignal) => Promise<string>;
}): Promise<{ port: number; fingerprint: string; close: () => Promise<void> }> {
  // Validate the worker's in-memory material before opening a port.
  let fingerprint: string;
  try {
    const cert = new X509Certificate(options.cert);
    if (!cert.checkPrivateKey(createPrivateKey(options.key))) throw fail();
    const now = Date.now();
    if (now < Date.parse(cert.validFrom) || now >= Date.parse(cert.validTo)) throw fail();
    fingerprint = createHash('sha256').update(cert.raw).digest('hex');
  } catch {
    throw fail();
  }
  const scope = { ...options.scope };
  const sockets = new Set<Socket>();
  const active = new Set<Promise<void>>();
  const abort = new AbortController();
  let closed = false;
  let server: ReturnType<typeof createServer>;
  try {
    server = createServer({
      cert: options.cert,
      key: options.key,
      minVersion: 'TLSv1.2',
      handshakeTimeout: PAIRED_EDIT_DEADLINE_MS,
    });
  } catch {
    throw fail();
  }
  server.maxConnections = CONNECTIONS;
  server.on('error', () => {});
  server.on('tlsClientError', () => {});
  server.on('connection', (socket) => {
    sockets.add(socket);
    const timer = setTimeout(() => socket.destroy(), PAIRED_EDIT_DEADLINE_MS);
    socket.once('close', () => {
      clearTimeout(timer);
      sockets.delete(socket);
    });
    socket.on('error', () => {});
  });
  server.on('secureConnection', (socket) => {
    socket.on('error', () => {});
    if (closed || active.size >= CONNECTIONS) {
      socket.destroy();
      return;
    }
    const disconnected = new AbortController();
    socket.once('close', () => disconnected.abort());
    const signal = AbortSignal.any([abort.signal, disconnected.signal]);
    const task = (async () => {
      try {
        const value = await readPairedEditFrame(socket);
        if (
          signal.aborted ||
          !object(value) ||
          Object.keys(value).length !== 2 ||
          typeof value.request !== 'string' ||
          !options.grants.consume(value.grant, scope) ||
          !validatePairedEditRequest(value.request, scope)
        )
          throw fail();
        const response = await options.dispatch(value.request, signal);
        if (closed || socket.destroyed || typeof response !== 'string') throw fail();
        socket.end(pairedEditFrame({ response }));
      } catch {
        if (!socket.destroyed) socket.end(pairedEditFrame({ error: PAIRED_EDIT_REFUSAL }));
      }
    })();
    active.add(task);
    void task.finally(() => active.delete(task));
  });
  await new Promise<void>((resolve, reject) => {
    const onError = () => {
      server.off('listening', onListening);
      reject(fail());
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw fail();
  }
  let closing: Promise<void> | undefined;
  return {
    port: address.port,
    fingerprint,
    close: () => {
      if (closing) return closing;
      closed = true;
      options.grants.close();
      abort.abort();
      closing = (async () => {
        const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
        for (const socket of sockets) socket.destroy();
        await stopped;
        await Promise.allSettled([...active]);
      })();
      return closing;
    },
  };
}
