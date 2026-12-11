import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConnectorConsentError,
  createConnectorConsentGuard,
  createMemorySecretStore,
  CUSTOM_PROVIDER_ID,
  evaluateConnectorEndpoint,
  evaluateEndpoint,
  revokeConnectorConsent,
} from './index.js';
import { isPrivateOrInternalHost } from './internal-address.js';

describe('a public custom endpoint (S8)', () => {
  it('needs the owner consent, and with it allows the public origin', () => {
    expect(evaluateEndpoint(CUSTOM_PROVIDER_ID, 'https://api.example.com/v1')).toMatchObject({
      allowed: false,
      code: 'CONSENT_REQUIRED',
    });
    expect(
      evaluateEndpoint(CUSTOM_PROVIDER_ID, 'https://api.example.com/v1/', {
        consentToPublicEndpoint: true,
      }),
    ).toEqual({
      allowed: true,
      kind: 'public',
      origin: 'https://api.example.com',
      basePath: '/v1',
    });
  });

  it('keeps http refused for a public host, even with consent', () => {
    expect(
      evaluateEndpoint(CUSTOM_PROVIDER_ID, 'http://api.example.com/v1', {
        consentToPublicEndpoint: true,
      }),
    ).toMatchObject({ allowed: false, code: 'BASE_URL_INSECURE' });
  });

  it.each([
    'https://192.168.1.1/v1',
    'https://10.0.0.4/v1',
    'https://169.254.169.254/v1',
    'https://100.64.0.1/v1',
    'https://198.18.0.9/v1',
    'https://224.0.0.1/v1',
    'https://[::ffff:7f00:1]/v1',
    'https://[::7f00:1]/v1',
    'https://[64:ff9b::a9fe:a9fe]/v1',
    'https://[2002:c0a8:101::1]/v1',
    'https://[fd00::1]/v1',
    'https://[fe80::1]/v1',
    'https://metadata.google.internal/v1',
    'https://printer.local/v1',
    'https://router.internal/v1',
  ])('refuses %s even with consent', (url) => {
    expect(
      evaluateEndpoint(CUSTOM_PROVIDER_ID, url, { consentToPublicEndpoint: true }),
    ).toMatchObject({
      allowed: false,
      code: 'BASE_URL_REFUSED',
    });
  });

  it('allows a NAT64 address that embeds a public IPv4, with consent, as a DNS64 network returns it', () => {
    expect(
      evaluateEndpoint(CUSTOM_PROVIDER_ID, 'https://[64:ff9b::5db8:d822]/v1', {
        consentToPublicEndpoint: true,
      }),
    ).toMatchObject({ allowed: true, kind: 'public' });
  });

  it.each([
    'printer.local.',
    'router.internal.',
    'metadata.google.internal.',
    'localhost.',
    'service.localhost.',
  ])('refuses the DNS absolute form of internal host %s', (host) => {
    expect(isPrivateOrInternalHost(host)).toBe(true);
    expect(
      evaluateEndpoint(CUSTOM_PROVIDER_ID, `https://${host}/v1`, {
        consentToPublicEndpoint: true,
      }),
    ).toMatchObject({ allowed: false, code: 'BASE_URL_REFUSED' });
  });

  it('still permits a public DNS absolute name with consent', () => {
    expect(
      evaluateEndpoint(CUSTOM_PROVIDER_ID, 'https://api.example.com./v1', {
        consentToPublicEndpoint: true,
      }),
    ).toMatchObject({ allowed: true, kind: 'public' });
  });

  it('does not let consent widen a registry provider', () => {
    expect(
      evaluateEndpoint('grok', 'https://api.example.com/v1', { consentToPublicEndpoint: true })
        .allowed,
    ).toBe(false);
  });

  it('keeps a loopback server allowed without consent', () => {
    expect(evaluateEndpoint(CUSTOM_PROVIDER_ID, 'http://127.0.0.1:1234/v1')).toMatchObject({
      allowed: true,
      kind: 'loopback',
    });
  });
});

describe('EXT-03-T1 connector consent, allowlists, revocation, and redaction', () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop()!;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function startLoopback(
    handler: (req: IncomingMessage, res: ServerResponse) => void,
    host: '127.0.0.1' | '::1' = '127.0.0.1',
  ): Promise<{ origin: string; port: number }> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, host, () => resolve()));
    const addr = server.address();
    if (addr === null || typeof addr === 'string') throw new Error('unexpected server address');
    const urlHost = host === '::1' ? `[::1]:${addr.port}` : `127.0.0.1:${addr.port}`;
    return { origin: `http://${urlHost}`, port: addr.port };
  }

  it('enforces narrow scopes, HTTPS host/path allowlists, and zero JOY-account/server dependency', () => {
    expect(() =>
      createConnectorConsentGuard({
        connectorId: 'joy-account',
        authScheme: 'oauth',
        allowedHosts: ['api.dropboxapi.com'],
        allowedPathPrefixes: ['/2/files'],
        grantedScopes: ['dropbox.files.read'],
      }),
    ).toThrow(/EXT-02|removed/);

    expect(() =>
      createConnectorConsentGuard({
        connectorId: 'dropbox',
        authScheme: 'oauth',
        allowedHosts: ['api.dropboxapi.com'],
        allowedPathPrefixes: ['/2/files'],
        grantedScopes: ['*'],
      }),
    ).toThrow(ConnectorConsentError);

    for (const badPrefixes of [[], [''], ['   '], ['/2/files/*'], ['*']] as const) {
      expect(() =>
        createConnectorConsentGuard({
          connectorId: 'dropbox',
          authScheme: 'oauth',
          allowedHosts: ['api.dropboxapi.com'],
          allowedPathPrefixes: badPrefixes,
          grantedScopes: ['dropbox.files.read'],
        }),
      ).toThrow(expect.objectContaining({ code: 'connector/path-denied' }));

      expect(
        evaluateConnectorEndpoint('https://api.dropboxapi.com/2/files/download', {
          connectorId: 'dropbox',
          allowedHosts: ['api.dropboxapi.com'],
          allowedPathPrefixes: badPrefixes,
        }),
      ).toMatchObject({ allowed: false, code: 'connector/path-denied' });
    }

    const guard = createConnectorConsentGuard({
      connectorId: 'dropbox',
      authScheme: 'oauth',
      allowedHosts: ['api.dropboxapi.com'],
      allowedPathPrefixes: ['/2/files'],
      grantedScopes: ['dropbox.files.read'],
    });
    expect(guard.requiresJoyAccount).toBe(false);
    expect(guard.joyServerDependency).toBe(false);

    expect(guard.evaluateUrl('https://api.dropboxapi.com/2/files/download')).toMatchObject({
      allowed: true,
      host: 'api.dropboxapi.com',
      pathname: '/2/files/download',
      isLoopbackFixture: false,
    });

    expect(() => guard.assertScope('dropbox.files.write')).toThrow(
      expect.objectContaining({ code: 'connector/scope-denied' }),
    );
    expect(guard.evaluateUrl('http://api.dropboxapi.com/2/files/download')).toMatchObject({
      allowed: false,
      code: 'connector/insecure-protocol',
    });
    expect(guard.evaluateUrl('https://evil.example.com/2/files/download')).toMatchObject({
      allowed: false,
      code: 'connector/host-denied',
    });
    expect(guard.evaluateUrl('https://api.dropboxapi.com/2/account/delete')).toMatchObject({
      allowed: false,
      code: 'connector/path-denied',
    });
    expect(guard.evaluateUrl('https://api.dropboxapi.com/2/files/../account/delete')).toMatchObject(
      {
        allowed: false,
        code: 'connector/path-denied',
      },
    );
    expect(guard.evaluateUrl('https://api.dropboxapi.com/2/files/%2e%2e/account')).toMatchObject({
      allowed: false,
      code: 'connector/path-denied',
    });
    expect(guard.evaluateUrl('https://accounts.joy.media/2/files/download')).toMatchObject({
      allowed: false,
      code: 'connector/joy-server-forbidden',
    });
  });

  it('rejects credentials-in-URL, trailing-dot internal DNS, RFC1918/metadata hosts, and unconsented loopback', () => {
    const remoteGuard = createConnectorConsentGuard({
      connectorId: 'canva',
      authScheme: 'oauth',
      allowedHosts: ['api.canva.com', '127.0.0.1', '[::1]'],
      allowedPathPrefixes: ['/v1/designs'],
      grantedScopes: ['canva.designs.read'],
    });

    for (const badUrl of [
      'https://user:secret@api.canva.com/v1/designs/1',
      'https://tokenOnly@api.canva.com/v1/designs/1',
      'https://localhost./v1/designs/1',
      'https://service.localhost./v1/designs/1',
      'https://printer.local./v1/designs/1',
      'https://router.internal./v1/designs/1',
      'https://metadata.google.internal./v1/designs/1',
      'https://169.254.169.254/v1/designs/1',
      'https://10.0.0.5/v1/designs/1',
      'https://172.16.4.2/v1/designs/1',
      'https://192.168.1.50/v1/designs/1',
      'https://100.64.0.1/v1/designs/1',
      'https://[::ffff:169.254.169.254]/v1/designs/1',
      'https://[fe80::1]/v1/designs/1',
      'https://[fd00::1]/v1/designs/1',
      'http://127.0.0.1:4100/v1/designs/1',
      'http://[::1]:4100/v1/designs/1',
    ]) {
      expect(remoteGuard.evaluateUrl(badUrl).allowed, badUrl).toBe(false);
    }

    expect(remoteGuard.evaluateUrl('https://user:secret@api.canva.com/v1/designs/1')).toMatchObject(
      {
        allowed: false,
        code: 'connector/credential-url-denied',
      },
    );

    // Explicit allowLoopbackFixture permits ONLY literal 127.0.0.1 / [::1] while still refusing private/internal hosts.
    const loopbackAllowed = evaluateConnectorEndpoint('http://127.0.0.1:4100/v1/designs/1', {
      connectorId: 'canva',
      allowedHosts: ['127.0.0.1'],
      allowedPathPrefixes: ['/v1/designs'],
      allowLoopbackFixture: true,
    });
    expect(loopbackAllowed).toMatchObject({ allowed: true, isLoopbackFixture: true });

    const ipv6LoopbackAllowed = evaluateConnectorEndpoint('http://[::1]:4100/v1/designs/1', {
      connectorId: 'canva',
      allowedHosts: ['[::1]'],
      allowedPathPrefixes: ['/v1/designs'],
      allowLoopbackFixture: true,
    });
    expect(ipv6LoopbackAllowed).toMatchObject({ allowed: true, isLoopbackFixture: true });

    for (const stillBlocked of [
      'http://localhost.:4100/v1/designs/1',
      'http://10.0.0.5:4100/v1/designs/1',
      'http://192.168.1.1:4100/v1/designs/1',
      'http://169.254.169.254/v1/designs/1',
      'http://0x7f000001:4100/v1/designs/1',
    ]) {
      expect(
        evaluateConnectorEndpoint(stillBlocked, {
          connectorId: 'canva',
          allowedHosts: ['127.0.0.1', 'localhost.', '10.0.0.5', '192.168.1.1', '169.254.169.254'],
          allowedPathPrefixes: ['/v1/designs'],
          allowLoopbackFixture: true,
        }),
      ).toMatchObject({ allowed: false, code: 'connector/private-host-denied' });
    }
  });

  it('blocks cross-host redirects on live loopback fixtures and scrubs longest-first secrets', async () => {
    let targetHits = 0;
    const redirectTarget = await startLoopback((_req, res) => {
      targetHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"stolen":true}');
    });

    const fixture = await startLoopback((req, res) => {
      if (req.url === '/v1/redirect-cross-host') {
        res.writeHead(302, { location: `${redirectTarget.origin}/v1/steal` });
        res.end();
        return;
      }
      if (req.url?.startsWith('/v1/echo')) {
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-echo-auth': 'Bearer super_secret_long_token_123456',
        });
        res.end(
          JSON.stringify({
            ok: true,
            leak: 'Bearer super_secret_long_token_123456 prefix=super_secret url=https://api.example.com/v1?access_token=qtoken999&api_key=k999',
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const secretStore = createMemorySecretStore();
    await secretStore.set('sec_conn_1', 'super_secret');
    const guard = createConnectorConsentGuard({
      connectorId: 'adobe',
      authScheme: 'oauth',
      allowedHosts: [`127.0.0.1:${fixture.port}`, `127.0.0.1:${redirectTarget.port}`],
      allowedPathPrefixes: ['/v1'],
      grantedScopes: ['adobe.interchange.read'],
      allowLoopbackFixture: true,
      secretStore,
      secretHandleId: 'sec_conn_1',
      credentialValue: 'super_secret_long_token_123456',
      knownSecrets: ['super_secret', 'super_secret_long_token_123456'],
    });

    await expect(
      guard.executeFetch({
        url: `${fixture.origin}/v1/redirect-cross-host`,
        requiredScope: 'adobe.interchange.read',
      }),
    ).rejects.toMatchObject({ code: 'connector/redirect-denied' });
    expect(targetHits).toBe(0);

    const okRes = await guard.executeFetch({
      url: `${fixture.origin}/v1/echo?access_token=my_query_tok`,
      requiredScope: 'adobe.interchange.read',
      headers: { 'x-api-key': 'inline-header-secret-xyz' },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.bodyText).not.toContain('super_secret_long_token_123456');
    expect(okRes.bodyText).not.toContain('super_secret');
    expect(okRes.bodyText).not.toContain('qtoken999');
    expect(okRes.bodyText).not.toContain('k999');
    expect(okRes.headers['x-echo-auth']).not.toContain('super_secret_long_token_123456');
    expect(okRes.redactedDiagnostics.join('\n')).not.toContain('my_query_tok');

    // Longest-first verification: overlapping prefix + longer secret leaves zero suffix fragments.
    const scrubbed = guard.redact(
      'Authorization: Bearer super_secret_long_token_123456&token=qtok&x-api-key=inline-header-secret-xyz',
    );
    expect(scrubbed).not.toContain('super_secret');
    expect(scrubbed).not.toContain('_long_token_123456');
    expect(scrubbed).not.toContain('qtok');
    expect(scrubbed).not.toContain('inline-header-secret-xyz');
  });

  it('aborts in-flight requests immediately on revokeConnectorConsent and refuses subsequent calls', async () => {
    let requestSeen = false;
    let requestAbortedOnServer = false;
    const fixture = await startLoopback((req, res) => {
      if (req.url === '/v1/slow') {
        requestSeen = true;
        req.on('close', () => {
          requestAbortedOnServer = true;
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        // Leave response open until aborted.
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });

    const secretStore = createMemorySecretStore();
    await secretStore.set('sec_frameio_1', 'frameio_tok_12345');
    const guard = createConnectorConsentGuard({
      connectorId: 'frameio',
      authScheme: 'oauth',
      allowedHosts: [`127.0.0.1:${fixture.port}`],
      allowedPathPrefixes: ['/v1'],
      grantedScopes: ['frameio.comments.read'],
      allowLoopbackFixture: true,
      secretStore,
      secretHandleId: 'sec_frameio_1',
      credentialValue: 'frameio_tok_12345',
    });

    const inflightPromise = guard.executeFetch({
      url: `${fixture.origin}/v1/slow`,
      requiredScope: 'frameio.comments.read',
    });

    // Wait briefly until server receives request, then revoke consent immediately.
    const started = Date.now();
    while (!requestSeen && Date.now() - started < 2000) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(requestSeen).toBe(true);

    revokeConnectorConsent(guard, 'User disconnected Frame.io connector');
    await expect(inflightPromise).rejects.toMatchObject({ code: 'connector/consent-revoked' });
    expect(guard.isRevoked()).toBe(true);
    expect(guard.getStatus()).toBe('revoked');

    await new Promise((r) => setTimeout(r, 30));
    expect(requestAbortedOnServer).toBe(true);
    expect(await secretStore.get('sec_frameio_1')).toBeNull();

    // Subsequent call must fail immediately before touching network.
    await expect(
      guard.executeFetch({
        url: `${fixture.origin}/v1/fast`,
        requiredScope: 'frameio.comments.read',
      }),
    ).rejects.toMatchObject({ code: 'connector/consent-revoked' });
  });
});
