import { createPublicKey, createVerify, type JsonWebKey, randomUUID } from 'node:crypto';
import {
  CHATGPT_AUTHORIZE_URL,
  CHATGPT_ISSUER,
  CHATGPT_JWKS_URL,
  CHATGPT_RESPONSES_BASE_URL,
  CHATGPT_TOKEN_URL,
} from '@joy-media/provider-sdk';
import { isRecord } from './is-record.js';
import { OAuthFlowError } from './errors.js';
import { type FetchLike, parseReplyObject, replyText } from './http.js';
import { startLoopbackCallback } from './loopback.js';
import { createPkcePair, randomToken } from './pkce.js';

/**
 * The ChatGPT sign-in endpoints, from the issuer's OpenID discovery document (PLAN-v4 §6d; checked 2026-10-29).
 */
export { CHATGPT_AUTHORIZE_URL, CHATGPT_ISSUER, CHATGPT_JWKS_URL, CHATGPT_TOKEN_URL };
/** The OIDC document from which the current sign-out endpoint is read. */
export const CHATGPT_DISCOVERY_URL = new URL(
  '.well-known/openid-configuration',
  `${CHATGPT_ISSUER}/`,
).toString();
/**
 * The scope a ChatGPT sign-in must be granted (PLAN-v4 §6d). The discovery document does not list it, so the owner's
 * attended sign-in is what confirms it.
 */
export const CHATGPT_REQUIRED_SCOPE = 'chatgpt.tokens.use.direct';
/** The scopes of a sign-in as the official flow names them: identity, then plan usage. */
export const CHATGPT_SCOPE = `openid profile email offline_access resource.invoke ${CHATGPT_REQUIRED_SCOPE}`;
/** The Responses API a granted token calls. It is sent as `resource` on every authorization, token and refresh request. */
export const CHATGPT_RESOURCE = CHATGPT_RESPONSES_BASE_URL;
/** The client a first-time sign-in names. ChatGPT issues the client itself, on the callback (SIWC dynamic registration). */
export const CHATGPT_DYNAMIC_CLIENT_ID = 'dynamic_agent_client';
/** The name ChatGPT shows for the app on a first-time registration. It is the same on every install. */
export const CHATGPT_AGENT_NAME = 'JOY Media';
/**
 * The host ID ChatGPT accepts in `ext_agent_host_id`: a UUID as a `urn:uuid:` URN. ChatGPT refuses a bare UUID with
 * "Invalid authorize request" (the first attended sign-in, 2026-10-29), so only this form is created here. The
 * documented JWK-thumbprint form (RFC 9278) carries a SHA-256 thumbprint (RFC 7638) as 43 base64url characters. Its
 * last character holds the final four bits of the digest in its high-order bits, and its two low-order bits are zero
 * padding, so it must be one of the 16 characters that can end such a value. The did:key form is accepted when read.
 */
const EXT_AGENT_HOST_ID_PATTERN =
  /^(?:urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|urn:ietf:params:oauth:jwk-thumbprint:[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]|did:key:z[1-9A-HJ-NP-Za-km-z]{16,})$/;
/** The loopback path is the one the official sign-in page names. The port is its example; any free port is allowed. */
export const CHATGPT_CALLBACK_PORT = 1455;
export const CHATGPT_CALLBACK_PATH = '/auth/callback';
/** A refresh starts when the access token has less than this left (PLAN-v4 §6d: refresh just before a request). */
export const ACCESS_TOKEN_REFRESH_MARGIN_MS = 60_000;
/** The clock skew allowed on an ID token's times, in seconds. */
const CLOCK_SKEW_SECONDS = 60;

/** What a signed-in ChatGPT account keeps. The whole record is one secret, so it is written in one call (PLAN-v4 §6d). */
export interface ChatGptTokenRecord {
  readonly version: 1;
  readonly clientId: string;
  /** The `sub` claim of the verified ID token. */
  readonly accountId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  /** Epoch milliseconds at which the access token expires. */
  readonly accessExpiresAt: number;
}

export interface ChatGptCode {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly idToken: string;
  readonly expiresInSeconds: number;
}

export interface ChatGptSignInOptions {
  /** The client of a saved account, to sign in to that account again. Undefined registers a new client. */
  readonly issuedClientId: string | undefined;
  /** Persist a new issued client before exchanging the authorization code. */
  readonly onRegistration?: (clientId: string) => void | Promise<void>;
  /** The host ID this install sends: a `urn:uuid:` URN, created once per install (PLAN-v4 §6d). */
  readonly extAgentHostId: string;
  /** Opens the system browser on the sign-in page. Injected, so the flow never opens one by itself. */
  readonly onBrowserFinished?: () => void;
  readonly openExternal: (url: string) => void | Promise<void>;
  readonly fetch: FetchLike;
  readonly now: () => number;
  readonly timeoutMs?: number;
  /** Defaults to the fixed callback port. Tests pass 0. */
  readonly port?: number;
  /** Aborting cancels the sign-in and frees the callback port before the call returns (T-J03). */
  readonly signal?: AbortSignal;
}

export interface ChatGptTokenKeeperDeps {
  readonly fetch: FetchLike;
  readonly now: () => number;
  /**
   * Saves the whole record in one write. The handle is the one the refresh started from, so the broker can refuse to
   * write a refreshed record into a key that a later sign-in has replaced.
   */
  readonly save: (profileId: string, handleId: string, record: ChatGptTokenRecord) => Promise<void>;
  readonly marginMs?: number;
}

export interface ChatGptTokenKeeper {
  /** The record to send with. It is refreshed first only when its access token is close to expiry. */
  current(
    profileId: string,
    handleId: string,
    record: ChatGptTokenRecord,
  ): Promise<ChatGptTokenRecord>;
}

/** Whether a value is a host ID this app sends and keeps (PLAN-v4 §6d). */
export function isExtAgentHostId(value: string): boolean {
  return EXT_AGENT_HOST_ID_PATTERN.test(value);
}

/** A new host ID: a version 4 UUID as a `urn:uuid:` URN, created once per install and kept (PLAN-v4 §6d). */
export function newExtAgentHostId(): string {
  return `urn:uuid:${randomUUID()}`;
}

export function buildChatGptAuthUrl(input: {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly nonce: string;
  readonly codeChallenge: string;
  readonly extAgentHostId: string;
  /** Sent on a first-time registration only, so ChatGPT can name the app. */
  readonly agentNameHint?: string | undefined;
}): string {
  assertLoopbackRedirect(input.redirectUri);
  const url = new URL(CHATGPT_AUTHORIZE_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('scope', CHATGPT_SCOPE);
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', input.state);
  url.searchParams.set('nonce', input.nonce);
  url.searchParams.set('ext_agent_host_id', input.extAgentHostId);
  url.searchParams.set('resource', CHATGPT_RESOURCE);
  if (input.agentNameHint !== undefined)
    url.searchParams.set('agent_name_hint', input.agentNameHint);
  return url.toString();
}

/** The redirect is a 127.0.0.1 address on the fixed path, never `localhost` (PLAN-v4 §6d). */
export function assertLoopbackRedirect(redirectUri: string): void {
  const url = new URL(redirectUri);
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    url.pathname !== CHATGPT_CALLBACK_PATH
  ) {
    throw new OAuthFlowError(
      'REDIRECT_REFUSED',
      'The ChatGPT redirect must be 127.0.0.1 on the fixed callback path.',
    );
  }
}

/** Exchanges the authorization code. The granted scope must include the required one. */
export async function exchangeChatGptCode(input: {
  readonly clientId: string;
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly fetch: FetchLike;
  readonly signal?: AbortSignal;
}): Promise<ChatGptCode> {
  throwIfCancelled(input.signal);
  const reply = await postToken(
    input.fetch,
    new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: input.clientId,
      code: input.code,
      code_verifier: input.codeVerifier,
      redirect_uri: input.redirectUri,
      resource: CHATGPT_RESOURCE,
    }),
    input.signal,
  );
  throwIfCancelled(input.signal);
  if (!grantedScopes(reply).includes(CHATGPT_REQUIRED_SCOPE)) {
    throw new OAuthFlowError('MISSING_SCOPE', 'ChatGPT did not grant the access this app needs.');
  }
  return {
    accessToken: stringOf(reply, 'access_token'),
    refreshToken: stringOf(reply, 'refresh_token'),
    idToken: stringOf(reply, 'id_token'),
    expiresInSeconds: secondsOf(reply, 'expires_in'),
  };
}

/**
 * Checks an ID token: its RS256 signature against the issuer's key of the same `kid`, the issuer, the audience, the
 * expiry (with a short clock skew) and the nonce (PLAN-v4 §6d). Returns the subject claim.
 */
export async function verifyIdToken(input: {
  readonly idToken: string;
  readonly clientId: string;
  readonly nonce: string;
  readonly fetch: FetchLike;
  readonly nowSeconds: number;
  readonly signal?: AbortSignal;
}): Promise<{ readonly sub: string }> {
  throwIfCancelled(input.signal);
  const refuse = (): never => {
    throw new OAuthFlowError('ID_TOKEN_INVALID', 'The ChatGPT sign-in could not be verified.');
  };
  const [encodedHeader, encodedPayload, encodedSignature, extra] = input.idToken.split('.');
  if (
    encodedHeader === undefined ||
    encodedPayload === undefined ||
    encodedSignature === undefined ||
    extra !== undefined
  ) {
    return refuse();
  }
  const header = decodePart(encodedHeader);
  const payload = decodePart(encodedPayload);
  if (header === undefined || payload === undefined) return refuse();
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') return refuse();

  const jwk = await signingKeyFor(header.kid, input.fetch, input.signal);
  throwIfCancelled(input.signal);
  if (jwk === undefined) return refuse();
  if (!signatureValid(`${encodedHeader}.${encodedPayload}`, encodedSignature, jwk)) return refuse();

  const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (payload.iss !== CHATGPT_ISSUER || !audience.includes(input.clientId)) return refuse();
  if (payload.nonce !== input.nonce) return refuse();
  if (typeof payload.exp !== 'number' || payload.exp + CLOCK_SKEW_SECONDS <= input.nowSeconds) {
    return refuse();
  }
  if (typeof payload.sub !== 'string' || payload.sub.length === 0) return refuse();
  return { sub: payload.sub };
}

/**
 * Exchanges the refresh token for new tokens. A rotated refresh token replaces the old one in the same record, and the
 * record is saved in one call. When that call fails, nothing else was written, so the old record stays usable
 * (PLAN-v4 §6d: atomic rotation).
 */
export async function refreshChatGptTokens(input: {
  readonly record: ChatGptTokenRecord;
  readonly fetch: FetchLike;
  readonly now: () => number;
  readonly save: (record: ChatGptTokenRecord) => Promise<void>;
}): Promise<ChatGptTokenRecord> {
  const reply = await postToken(
    input.fetch,
    new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: input.record.clientId,
      refresh_token: input.record.refreshToken,
      resource: CHATGPT_RESOURCE,
    }),
  );
  const rotated = reply.refresh_token;
  const next: ChatGptTokenRecord = {
    ...input.record,
    accessToken: stringOf(reply, 'access_token'),
    refreshToken:
      typeof rotated === 'string' && rotated.length > 0 ? rotated : input.record.refreshToken,
    accessExpiresAt: input.now() + secondsOf(reply, 'expires_in') * 1000,
  };
  await input.save(next);
  return next;
}

/** Revokes a saved ChatGPT refresh token through the issuer's advertised OIDC endpoint. */
export async function revokeChatGptRefreshToken(input: {
  readonly record: ChatGptTokenRecord;
  readonly fetch: FetchLike;
}): Promise<void> {
  if (input.record.clientId.trim().length === 0 || input.record.refreshToken.trim().length === 0) {
    throw revocationFailed();
  }

  let endpoint: string;
  try {
    const { response: discoveryResponse, reply: discovery } = await fetchReply(
      input.fetch,
      CHATGPT_DISCOVERY_URL,
      { method: 'GET', headers: { accept: 'application/json' }, redirect: 'manual' },
      revocationFailed,
    );
    if (!discoveryResponse.ok) throw revocationFailed();
    if (discovery?.issuer !== CHATGPT_ISSUER) throw revocationFailed();
    endpoint = safeRevocationEndpoint(discovery.revocation_endpoint);
  } catch {
    throw revocationFailed();
  }

  try {
    const { response } = await fetchReply(
      input.fetch,
      endpoint,
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: input.record.clientId,
          token: input.record.refreshToken,
          token_type_hint: 'refresh_token',
        }).toString(),
        redirect: 'manual',
      },
      revocationFailed,
    );
    if (!response.ok) throw revocationFailed();
  } catch {
    throw revocationFailed();
  }
}

function safeRevocationEndpoint(value: unknown): string {
  if (typeof value !== 'string') throw revocationFailed();
  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch {
    throw revocationFailed();
  }
  const issuer = new URL(CHATGPT_ISSUER);
  if (
    endpoint.protocol !== 'https:' ||
    endpoint.origin !== issuer.origin ||
    endpoint.username !== '' ||
    endpoint.password !== '' ||
    endpoint.search !== '' ||
    endpoint.hash !== ''
  ) {
    throw revocationFailed();
  }
  return endpoint.toString();
}

function revocationFailed(): OAuthFlowError {
  return new OAuthFlowError('REVOCATION_FAILED', 'ChatGPT could not confirm sign-out.');
}

/**
 * Keeps one refresh in flight per profile. Two requests that find the access token expired share one refresh, so a
 * rotated refresh token is never spent twice (PLAN-v4 §6d).
 */
export function createChatGptTokenKeeper(deps: ChatGptTokenKeeperDeps): ChatGptTokenKeeper {
  const marginMs = deps.marginMs ?? ACCESS_TOKEN_REFRESH_MARGIN_MS;
  const refreshing = new Map<string, Promise<ChatGptTokenRecord>>();
  return {
    current(profileId, handleId, record) {
      if (record.accessExpiresAt - deps.now() > marginMs) return Promise.resolve(record);
      const inFlight = refreshing.get(profileId);
      if (inFlight !== undefined) return inFlight;
      const refresh = refreshChatGptTokens({
        record,
        fetch: deps.fetch,
        now: deps.now,
        save: (next) => deps.save(profileId, handleId, next),
      }).finally(() => refreshing.delete(profileId));
      refreshing.set(profileId, refresh);
      return refresh;
    },
  };
}

/**
 * Runs one ChatGPT sign-in and returns the record to keep (PLAN-v4 §6d). With no client saved, the sign-in registers a
 * new one: ChatGPT names the client on the callback, and the tokens are bound to it. A sign-in to a saved account must
 * come back with that account's client, or with none. The listener is closed however the flow ends.
 */
export async function signInWithChatGpt(
  options: ChatGptSignInOptions,
): Promise<ChatGptTokenRecord> {
  throwIfCancelled(options.signal);
  // Refused before a listener starts or a browser opens, so ChatGPT never sees a host ID it would refuse.
  if (!isExtAgentHostId(options.extAgentHostId)) {
    throw new OAuthFlowError(
      'HOST_ID_INVALID',
      'The ChatGPT host ID is not in the form ChatGPT accepts.',
    );
  }
  const saved =
    options.issuedClientId !== undefined && options.issuedClientId.length > 0
      ? options.issuedClientId
      : undefined;
  const state = randomToken();
  const nonce = randomToken();
  const pkce = createPkcePair();
  const callback = await startLoopbackCallback({
    path: CHATGPT_CALLBACK_PATH,
    expectedState: state,
    port: options.port ?? CHATGPT_CALLBACK_PORT,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  // Retire the copy/reopen target as soon as the browser finishes, including
  // a timeout while the host is still waiting for the browser to open.
  if (options.onBrowserFinished) {
    const finished = () => options.onBrowserFinished?.();
    void callback.code.then(finished, finished);
  }
  try {
    throwIfCancelled(options.signal);
    try {
      await options.openExternal(
        buildChatGptAuthUrl({
          clientId: saved ?? CHATGPT_DYNAMIC_CLIENT_ID,
          redirectUri: callback.redirectUri,
          state,
          nonce,
          codeChallenge: pkce.challenge,
          extAgentHostId: options.extAgentHostId,
          ...(saved === undefined ? { agentNameHint: CHATGPT_AGENT_NAME } : {}),
        }),
      );
    } catch (error) {
      throwIfCancelled(options.signal);
      throw error;
    }
    throwIfCancelled(options.signal);
    const code = await callback.code;
    throwIfCancelled(options.signal);
    const issued = await callback.clientId;
    throwIfCancelled(options.signal);
    if (saved !== undefined && issued !== undefined && issued !== saved) {
      throw new OAuthFlowError(
        'REGISTRATION_FAILED',
        'ChatGPT returned a different client for this account.',
      );
    }
    const clientId = saved ?? issued;
    if (clientId === undefined) {
      throw new OAuthFlowError(
        'REGISTRATION_FAILED',
        'ChatGPT did not register a client for this app.',
      );
    }
    if (saved === undefined) await options.onRegistration?.(clientId);
    throwIfCancelled(options.signal);
    const tokens = await exchangeChatGptCode({
      clientId,
      code,
      codeVerifier: pkce.verifier,
      redirectUri: callback.redirectUri,
      fetch: options.fetch,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    throwIfCancelled(options.signal);
    const claims = await verifyIdToken({
      idToken: tokens.idToken,
      clientId,
      nonce,
      fetch: options.fetch,
      nowSeconds: Math.floor(options.now() / 1000),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    throwIfCancelled(options.signal);
    return {
      version: 1,
      clientId,
      accountId: claims.sub,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      accessExpiresAt: options.now() + tokens.expiresInSeconds * 1000,
    };
  } finally {
    callback.close();
    // The port is free when the sign-in returns, so a second attempt can listen on it (T-J03).
    await callback.closed;
  }
}

export function encodeTokenRecord(record: ChatGptTokenRecord): string {
  return JSON.stringify(record);
}

/** The record a secret holds, or undefined when it is not one. Its text is never part of a result. */
export function decodeTokenRecord(text: string): ChatGptTokenRecord | undefined {
  const parsed = parseReplyObject(text);
  if (parsed === undefined || parsed.version !== 1) return undefined;
  const { clientId, accountId, accessToken, refreshToken, accessExpiresAt } = parsed;
  if (
    typeof clientId !== 'string' ||
    typeof accountId !== 'string' ||
    typeof accessToken !== 'string' ||
    typeof refreshToken !== 'string' ||
    typeof accessExpiresAt !== 'number'
  ) {
    return undefined;
  }
  return { version: 1, clientId, accountId, accessToken, refreshToken, accessExpiresAt };
}

/** A ChatGPT or model-list request gives up this long after it is sent, including the time to read its reply. */
export const PROVIDER_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Sends one ChatGPT request and reads its reply under one timer that runs until the body is read. A stalled connection
 * or body then fails as unreachable, instead of holding the profile lock until the process is killed. A reply that is
 * too large keeps its own error.
 */
async function fetchReply(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  unreachable: () => OAuthFlowError,
  signal?: AbortSignal,
): Promise<{ readonly response: Response; readonly reply: Record<string, unknown> | undefined }> {
  throwIfCancelled(signal);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_REQUEST_TIMEOUT_MS);
  const onCancel = (): void => controller.abort();
  signal?.addEventListener('abort', onCancel, { once: true });
  try {
    let response: Response;
    try {
      response = await fetchImpl(url, { ...init, signal: controller.signal });
    } catch {
      throwIfCancelled(signal);
      throw unreachable();
    }
    throwIfCancelled(signal);
    try {
      const reply = parseReplyObject(await replyText(response));
      throwIfCancelled(signal);
      return { response, reply };
    } catch (error) {
      throwIfCancelled(signal);
      if (error instanceof OAuthFlowError) throw error;
      throw unreachable();
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onCancel);
  }
}

async function postToken(
  fetchImpl: FetchLike,
  body: URLSearchParams,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const { response, reply } = await fetchReply(
    fetchImpl,
    CHATGPT_TOKEN_URL,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: body.toString(),
      redirect: 'manual',
    },
    () => new OAuthFlowError('EXCHANGE_FAILED', 'ChatGPT could not be reached.'),
    signal,
  );
  if (!response.ok) {
    if (reply?.error === 'invalid_grant') {
      throw new OAuthFlowError('SIGN_IN_REQUIRED', 'ChatGPT needs a new sign-in.');
    }
    throw new OAuthFlowError(
      'EXCHANGE_FAILED',
      `ChatGPT did not issue tokens (HTTP ${response.status}).`,
    );
  }
  if (reply === undefined) {
    throw new OAuthFlowError('EXCHANGE_FAILED', 'ChatGPT returned an unreadable reply.');
  }
  return reply;
}

function grantedScopes(reply: Record<string, unknown>): readonly string[] {
  return typeof reply.scope === 'string' ? reply.scope.split(' ') : [];
}

function stringOf(reply: Record<string, unknown>, name: string): string {
  const value = reply[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new OAuthFlowError('EXCHANGE_FAILED', `ChatGPT did not return ${name}.`);
  }
  return value;
}

function secondsOf(reply: Record<string, unknown>, name: string): number {
  const value = reply[name];
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new OAuthFlowError('EXCHANGE_FAILED', `ChatGPT did not return ${name}.`);
  }
  return value;
}

function decodePart(part: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function signingKeyFor(
  kid: string,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<JsonWebKey | undefined> {
  const { response, reply } = await fetchReply(
    fetchImpl,
    CHATGPT_JWKS_URL,
    { method: 'GET', headers: { accept: 'application/json' }, redirect: 'manual' },
    () => new OAuthFlowError('ID_TOKEN_INVALID', 'The ChatGPT sign-in could not be verified.'),
    signal,
  );
  const keys = reply?.keys;
  if (!response.ok || !Array.isArray(keys)) return undefined;
  return keys.find(
    (key: unknown): key is JsonWebKey => isRecord(key) && key.kid === kid && key.kty === 'RSA',
  );
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new OAuthFlowError('CANCELLED', 'The sign-in was cancelled.');
  }
}

function signatureValid(signingInput: string, signature: string, jwk: JsonWebKey): boolean {
  try {
    return createVerify('RSA-SHA256')
      .update(signingInput)
      .verify(createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}
