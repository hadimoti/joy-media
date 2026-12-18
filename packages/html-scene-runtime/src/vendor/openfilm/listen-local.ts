/*
 * MIT License
 *
 * Copyright (c) 2026 OpenFilm contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/**
 * Adapted from OpenFilm commit da6c2f0 (`packages/openfilm/src/listen-local.mjs`).
 * Listening on 127.0.0.1 only, at a port a browser opens (filtering Fetch bad ports).
 */

import type { AddressInfo, Server } from 'node:net';

/** Ports browsers refuse to open (Fetch standard bad ports, ERR_UNSAFE_PORT) that an OS may hand out. */
export const BAD_PORTS: ReadonlySet<number> = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);

/**
 * Listen on 127.0.0.1 at `port`; for port 0, at one a browser opens: a port browsers refuse is let go
 * and the OS asked again. Returns the port it listens on.
 */
export async function listenLocal(server: Server, port = 0): Promise<number> {
  for (;;) {
    await new Promise<void>((done, fail) => {
      server.once('error', fail);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', fail);
        done();
      });
    });
    const addr = server.address() as AddressInfo | null;
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind local TCP server on 127.0.0.1');
    }
    const got = addr.port;
    if (port || !BAD_PORTS.has(got)) return got;
    await new Promise<void>((done) => server.close(() => done()));
  }
}
