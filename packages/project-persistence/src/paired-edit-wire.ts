import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { connect, type TLSSocket } from 'node:tls';

const LIMIT = 64 * 1024;
export const PAIRED_EDIT_DEADLINE_MS = 10_000;
export const PAIRED_EDIT_OFFER_LIFETIME_MS = 60_000;
export const PAIRED_EDIT_REFUSAL = 'Paired transport refused';
export class PairedEditTransportError extends Error {
  readonly code = 'PAIRED_EDIT_UNAVAILABLE';

  constructor() {
    super(PAIRED_EDIT_REFUSAL);
    this.name = 'PairedEditTransportError';
  }
}
const fail = () => new PairedEditTransportError();

export function pairedEditFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  if (body.length === 0 || body.length > LIMIT) throw fail();
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

// A connection carries exactly one frame. Stop as soon as the length is known to be invalid.
export function readPairedEditFrame(socket: TLSSocket): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('close', onClose);
      socket.off('error', onClose);
    };
    const onClose = () => {
      cleanup();
      reject(fail());
    };
    const onData = (chunk: Buffer) => {
      if (buffer.length + chunk.length > LIMIT + 4) {
        cleanup();
        reject(fail());
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 4) return;
      const length = buffer.readUInt32BE(0);
      if (!length || length > LIMIT || buffer.length > length + 4) {
        cleanup();
        reject(fail());
        return;
      }
      if (buffer.length === length + 4) {
        cleanup();
        try {
          resolve(
            JSON.parse(
              new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(4)),
            ) as unknown,
          );
        } catch {
          reject(fail());
        }
      }
    };
    socket.on('data', onData);
    socket.once('close', onClose);
    socket.once('error', onClose);
  });
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export interface PairedEditHandoff {
  readonly version: 1;
  readonly projectId: string;
  readonly sessionId: string;
  readonly port: number;
  readonly fingerprint: string;
  readonly grant: string;
}

const HANDOFF_LIMIT = 512;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
export const PAIRED_EDIT_SESSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const FINGERPRINT = /^[a-f0-9]{64}$/u;
const GRANT = /^[A-Za-z0-9_-]{43}$/u;

export function isPairedEditHandoff(value: unknown): value is PairedEditHandoff {
  return (
    object(value) &&
    Object.keys(value).length === 6 &&
    value.version === 1 &&
    typeof value.projectId === 'string' &&
    PROJECT_ID.test(value.projectId) &&
    typeof value.sessionId === 'string' &&
    PAIRED_EDIT_SESSION_ID.test(value.sessionId) &&
    typeof value.port === 'number' &&
    Number.isInteger(value.port) &&
    value.port >= 1 &&
    value.port <= 65535 &&
    typeof value.fingerprint === 'string' &&
    FINGERPRINT.test(value.fingerprint) &&
    typeof value.grant === 'string' &&
    GRANT.test(value.grant)
  );
}

/** Read one bounded line from a private pipe. A terminal needs a separate no-echo adapter. */
export function readPairedEditHandoff(
  input: Readable & { isTTY?: boolean },
  projectId: string,
  signal?: AbortSignal,
): Promise<PairedEditHandoff> {
  if (
    input.isTTY ||
    input.destroyed ||
    input.readableEnded ||
    input.readableEncoding ||
    signal?.aborted ||
    !PROJECT_ID.test(projectId)
  )
    return Promise.reject(fail());
  return new Promise((resolve, reject) => {
    const buffer = Buffer.alloc(HANDOFF_LIMIT);
    let size = 0;
    const finish = (handoff?: PairedEditHandoff) => {
      input.pause();
      input.off('data', onData);
      input.off('end', refuse);
      input.off('close', refuse);
      input.off('error', refuse);
      signal?.removeEventListener('abort', refuse);
      buffer.fill(0);
      if (handoff === undefined) reject(fail());
      else resolve(handoff);
    };
    const refuse = () => finish();
    const onData = (chunk: Buffer) => {
      if (!Buffer.isBuffer(chunk)) return refuse();
      const newline = chunk.indexOf(0x0a);
      const length = newline < 0 ? chunk.length : newline;
      if (size + length > HANDOFF_LIMIT || (newline >= 0 && newline !== chunk.length - 1))
        return refuse();
      chunk.copy(buffer, size, 0, length);
      size += length;
      if (newline < 0) return;
      try {
        const handoff: unknown = JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)),
        );
        if (!isPairedEditHandoff(handoff) || handoff.projectId !== projectId) return refuse();
        finish(handoff);
      } catch {
        refuse();
      }
    };
    input.once('end', refuse);
    input.once('close', refuse);
    input.once('error', refuse);
    signal?.addEventListener('abort', refuse, { once: true });
    input.on('data', onData);
    input.resume();
  });
}

export async function connectPairedEdit(options: {
  port: number;
  fingerprint: string;
  grant: string;
  request: string;
  signal?: AbortSignal;
}): Promise<string> {
  if (
    options.signal?.aborted ||
    !Number.isInteger(options.port) ||
    options.port < 1 ||
    options.port > 65535 ||
    !FINGERPRINT.test(options.fingerprint)
  )
    throw fail();
  return new Promise((resolve, reject) => {
    let socket: TLSSocket;
    try {
      socket = connect({
        host: '127.0.0.1',
        port: options.port,
        rejectUnauthorized: false,
        minVersion: 'TLSv1.2',
      });
    } catch {
      reject(fail());
      return;
    }
    let done = false;
    const timer = setTimeout(() => finish(), PAIRED_EDIT_DEADLINE_MS);
    const finish = (response?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      if (response === undefined) reject(fail());
      else resolve(response);
    };
    const onAbort = () => finish();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    socket.on('error', () => finish());
    socket.once('close', () => finish());
    socket.once('secureConnect', () => {
      try {
        const peer = socket.getPeerCertificate(true);
        const now = Date.now();
        if (
          !peer.raw ||
          createHash('sha256').update(peer.raw).digest('hex') !== options.fingerprint ||
          !(Date.parse(peer.valid_from) <= now && now < Date.parse(peer.valid_to))
        )
          throw fail();
        const payload = pairedEditFrame({ grant: options.grant, request: options.request });
        void readPairedEditFrame(socket).then(
          (value) => {
            if (
              !object(value) ||
              Object.keys(value).length !== 1 ||
              typeof value.response !== 'string'
            )
              finish();
            else finish(value.response);
          },
          () => finish(),
        );
        socket.write(payload);
      } catch {
        finish();
      }
    });
  });
}
