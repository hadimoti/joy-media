import { frameIndexAtUs, frameStartUs, rational, type Rational } from '@joy-media/project-schema';
import {
  isPrivateOrInternalHost,
  isRemovedJoyAccountProvider,
  sha256HexBytes,
  type ProjectMediaStorageSink,
} from '@joy-media/provider-sdk';
import type { AssetLibraryItem } from '../asset-library-state.js';

export type MediaSearchKindFilter = 'video' | 'image' | 'audio' | 'still' | 'footage' | 'all';
export type StockMediaKind = 'still' | 'footage';
export type MediaOrientation = 'landscape' | 'portrait' | 'square' | 'any';

export type MediaProvenanceSourceKind =
  'project-owned' | 'licensed-offline-audio' | 'offline-stock' | 'configured-stock-api';

export interface MediaSearchProvenance {
  readonly sourceKind: MediaProvenanceSourceKind;
  readonly assetId: string;
  readonly providerId: string;
  readonly sourceItemId: string;
  readonly license: string;
  readonly attribution?: string;
  readonly sha256?: string;
  readonly acquiredAt?: string;
  readonly sourceUrl?: string;
}

export interface LocalMediaSearchItem {
  readonly assetId: string;
  readonly kind: 'video' | 'image' | 'audio';
  readonly displayName: string;
  readonly sortName?: string;
  readonly tags?: readonly string[];
  readonly mimeType: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly width?: number;
  readonly height?: number;
  readonly durationUs?: number;
  readonly license?: string;
  readonly attribution?: string;
}

export interface OfflineCatalogMediaItem {
  readonly assetId: string;
  readonly sourceKind: 'licensed-offline-audio' | 'offline-stock';
  readonly kind: 'video' | 'image' | 'audio';
  readonly title: string;
  readonly tags: readonly string[];
  readonly mimeType: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly license: string;
  readonly attribution?: string;
  readonly width?: number;
  readonly height?: number;
  readonly durationUs?: number;
}

export interface OnlineStockRouteConfig {
  readonly configured: boolean;
  readonly enabled: boolean;
  readonly consentGranted: boolean;
  readonly providerId: string;
  readonly endpointUrl: string;
  readonly allowLoopbackFixture?: boolean;
  readonly apiKey?: string;
}

export interface MediaSearchHit {
  readonly assetId: string;
  readonly kind: 'video' | 'image' | 'audio';
  readonly title: string;
  readonly orientation: Exclude<MediaOrientation, 'any'> | 'audio';
  readonly score: number;
  readonly tier: 1 | 2 | 3;
  readonly provenance: MediaSearchProvenance;
  readonly downloadUrl?: string;
  readonly width?: number;
  readonly height?: number;
  readonly durationUs?: number;
}

export type OnlineRouteStatus =
  | {
      readonly requested: false;
      readonly executed: false;
    }
  | {
      readonly requested: true;
      readonly executed: true;
      readonly providerId: string;
      readonly count: number;
    }
  | {
      readonly requested: true;
      readonly executed: false;
      readonly code: 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK' | 'STOCK_PROVIDER_ERROR';
      readonly fallbackBlocked: true;
      readonly reason: string;
    };

export interface LocalFirstMediaSearchRequest {
  readonly query: string;
  readonly kind?: MediaSearchKindFilter;
  readonly orientation?: MediaOrientation;
  readonly limit?: number;
  readonly networkDisabled?: boolean;
  readonly includeOnline?: boolean;
  readonly localAssets: readonly LocalMediaSearchItem[];
  readonly offlineAudioCatalog?: readonly OfflineCatalogMediaItem[];
  readonly offlineStockCatalog?: readonly OfflineCatalogMediaItem[];
  readonly onlineRoute?: OnlineStockRouteConfig;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}

export interface LocalFirstMediaSearchResult {
  readonly query: string;
  readonly hits: readonly MediaSearchHit[];
  readonly localFirstEnforced: true;
  readonly onlineRouteStatus: OnlineRouteStatus;
  readonly externalNetworkCalls: number;
}

export interface ClipMotionSample {
  readonly timeUs: number;
  readonly frameIndex?: number;
  readonly motionScore: number;
  readonly lumaDelta: number;
}

export interface LocalConceptInterval {
  readonly intervalId: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly concepts: readonly string[];
  readonly transcript?: string;
  readonly motionScore?: number;
  readonly frameDelta?: number;
}

export interface LocalConceptClip {
  readonly assetId: string;
  readonly title: string;
  readonly tags: readonly string[];
  readonly durationUs: number;
  readonly frameRate: Rational;
  readonly sha256?: string;
  readonly motionSamples?: readonly ClipMotionSample[];
  readonly intervals: readonly LocalConceptInterval[];
}

export interface ConceptClipSelection {
  readonly rank: number;
  readonly assetId: string;
  readonly intervalId: string;
  readonly title: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly endUs: number;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly durationFrames: number;
  readonly score: number;
  readonly matchedConcepts: readonly string[];
  readonly inBounds: true;
  readonly motionVerified: true;
  readonly verifiedMotionScore: number;
  readonly verifiedFrameDelta: number;
}

export interface SelectClipsByConceptRequest {
  readonly query: string;
  readonly clips: readonly LocalConceptClip[];
  readonly topK?: number;
  readonly requireRealMotion?: boolean;
  readonly minMotionScore?: number;
  readonly minFrameDelta?: number;
}

export interface ConceptEvaluationQuery {
  readonly queryId: string;
  readonly query: string;
  readonly expectedIntervalIds: readonly string[];
}

export interface ConceptRetrievalAccuracyReport {
  readonly topK: number;
  readonly queryCount: number;
  readonly hitsInTopK: number;
  readonly topKAccuracy: number;
  readonly allResultsInBounds: boolean;
  readonly allResultsMotionVerified: boolean;
  readonly perQuery: readonly {
    readonly queryId: string;
    readonly query: string;
    readonly matchedExpectedRank: number | null;
    readonly topIntervalIds: readonly string[];
  }[];
}

export interface StockMediaSearchItem {
  readonly providerId: string;
  readonly sourceItemId: string;
  readonly mediaKind: StockMediaKind;
  readonly orientation: Exclude<MediaOrientation, 'any'>;
  readonly title: string;
  readonly width: number;
  readonly height: number;
  readonly durationUs?: number;
  readonly mimeType: string;
  readonly downloadUrl: string;
  readonly license: string;
  readonly attribution?: string;
  readonly expectedSha256?: string;
  readonly revoked?: boolean;
}

export type StockSearchErrorCode =
  | 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK'
  | 'ENDPOINT_REFUSED'
  | 'MEDIA_LICENSE_REVOKED'
  | 'MEDIA_SOURCE_UNREACHABLE'
  | 'STOCK_INVALID_RESPONSE';

export type StockMediaSearchResult =
  | {
      readonly ok: true;
      readonly providerId: string;
      readonly mediaKind: StockMediaKind;
      readonly orientation: MediaOrientation;
      readonly networkCalls: number;
      readonly items: readonly StockMediaSearchItem[];
    }
  | {
      readonly ok: false;
      readonly code: StockSearchErrorCode;
      readonly message: string;
      readonly fallbackBlocked: true;
      readonly networkCalls: number;
      readonly items: readonly [];
    };

export type MediaAcquireErrorCode =
  | 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK'
  | 'ENDPOINT_REFUSED'
  | 'MEDIA_LICENSE_REVOKED'
  | 'MEDIA_SOURCE_UNREACHABLE'
  | 'MEDIA_CHECKSUM_MISMATCH'
  | 'MEDIA_INVALID_PAYLOAD'
  | 'STORAGE_WRITE_FAILED';

export type AcquireMediaResult =
  | {
      readonly ok: true;
      readonly assetId: string;
      readonly storagePath: string;
      readonly sha256: string;
      readonly bytes: number;
      readonly mimeType: string;
      readonly mediaKind: StockMediaKind;
      readonly orientation: Exclude<MediaOrientation, 'any'>;
      readonly storageWritten: true;
      readonly provenance: MediaSearchProvenance;
    }
  | {
      readonly ok: false;
      readonly code: MediaAcquireErrorCode;
      readonly message: string;
      readonly httpStatus?: number;
      readonly retryable: boolean;
      readonly storageWritten: false;
    };

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function assetLibraryItemToSearchCandidate(item: AssetLibraryItem): LocalMediaSearchItem {
  const kind =
    item.asset.kind === 'video' || item.asset.kind === 'audio' ? item.asset.kind : 'image';
  return {
    assetId: item.asset.id,
    kind,
    displayName: item.asset.displayName ?? item.asset.sortName ?? item.asset.id,
    ...(item.asset.sortName === undefined ? {} : { sortName: item.asset.sortName }),
    ...(item.asset.tags === undefined ? {} : { tags: item.asset.tags }),
    mimeType: item.asset.descriptor.mimeType,
    sha256: item.asset.sha256,
    bytes: item.asset.bytes,
    ...(item.asset.descriptor.width === undefined ? {} : { width: item.asset.descriptor.width }),
    ...(item.asset.descriptor.height === undefined ? {} : { height: item.asset.descriptor.height }),
    ...(item.asset.descriptor.durationUs === undefined
      ? {}
      : { durationUs: item.asset.descriptor.durationUs }),
    license: 'project-owned',
  };
}

function normalizeKindFilter(
  kind: MediaSearchKindFilter | undefined,
): 'video' | 'image' | 'audio' | 'all' {
  if (kind === undefined || kind === 'all') return 'all';
  if (kind === 'still') return 'image';
  if (kind === 'footage') return 'video';
  return kind;
}

export function inferMediaOrientation(
  width: number | undefined,
  height: number | undefined,
  kind: 'video' | 'image' | 'audio',
): Exclude<MediaOrientation, 'any'> | 'audio' {
  if (kind === 'audio') return 'audio';
  if (width === undefined || height === undefined || width <= 0 || height <= 0) {
    return 'landscape';
  }
  if (width === height) return 'square';
  return width > height ? 'landscape' : 'portrait';
}

function tokenizeQuery(text: string): readonly string[] {
  return text
    .normalize('NFC')
    .toLowerCase()
    .split(/[^a-z0-9\u0600-\u06ff]+/i)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

function stemToken(token: string): string {
  if (token.length > 4 && token.endsWith('ing')) return token.slice(0, -3);
  if (token.length > 3 && token.endsWith('es')) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith('s')) return token.slice(0, -1);
  return token;
}

function scoreTokens(query: string, fields: readonly string[]): number {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return 1;
  const normalizedJoined = fields.join(' ').normalize('NFC').toLowerCase();
  const fieldTokenSet = new Set(tokenizeQuery(normalizedJoined).map(stemToken));
  let matched = 0;
  for (const raw of tokens) {
    const stem = stemToken(raw);
    if (normalizedJoined.includes(raw) || fieldTokenSet.has(stem)) {
      matched += 1;
    }
  }
  if (matched === 0) return 0;
  const phraseBoost = normalizedJoined.includes(query.normalize('NFC').trim().toLowerCase())
    ? 1.5
    : 0;
  return matched / tokens.length + phraseBoost;
}

const SENSITIVE_QUERY_KEYS = new Set([
  'api_key',
  'apikey',
  'key',
  'token',
  'access_token',
  'sig',
  'signature',
  'secret',
]);

function scrubSensitiveUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    parsed.username = '';
    parsed.password = '';
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
      }
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function redactDiagnosticSecrets(message: string, apiKey: string | undefined): string {
  let out = message.replace(
    /([?&](?:api_key|apikey|key|token|access_token|sig|signature|secret)=)([^&#\s]+)/gi,
    '$1***REDACTED***',
  );
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***REDACTED***');
  if (apiKey !== undefined && apiKey.length > 0) {
    out = out.split(apiKey).join('***REDACTED***');
  }
  return out;
}

function sanitizeProviderSlug(providerId: string): string {
  return (
    providerId
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'provider'
  );
}

function validateStockEndpointUrl(
  rawUrl: string,
  allowLoopbackFixture: boolean | undefined,
): { readonly ok: true; readonly url: URL } | { readonly ok: false; readonly message: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, message: 'Invalid stock API URL.' };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, message: 'URL credentials are not allowed.' };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    host === 'joy.media' ||
    host.endsWith('.joy.media') ||
    host.includes('joy-account') ||
    host.includes('joy-community')
  ) {
    return { ok: false, message: 'JOY-owned remote hosts are removed and forbidden.' };
  }
  if (host.includes('%')) {
    return { ok: false, message: 'Zoned IPv6 literals are refused.' };
  }
  const isLiteralLoopback = host === '127.0.0.1' || host === '::1';
  if (isLiteralLoopback) {
    if (allowLoopbackFixture !== true) {
      return { ok: false, message: 'Loopback endpoints require explicit fixture opt-in.' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, message: 'Loopback fixture must use http:// or https://.' };
    }
    return { ok: true, url: parsed };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, message: 'Public stock search/download URLs must use HTTPS.' };
  }
  if (isPrivateOrInternalHost(host)) {
    return { ok: false, message: 'Private, link-local, or internal hosts are refused.' };
  }
  return { ok: true, url: parsed };
}

/**
 * Own-media-first search (`OF-084`): ranks project-owned media first, then
 * licensed offline audio / offline stock, and executes an online stock search
 * ONLY when an explicit user-configured, enabled, consented route is provided.
 * Never performs silent paid/external fallback.
 */
export async function searchLocalFirstMedia(
  request: LocalFirstMediaSearchRequest,
): Promise<LocalFirstMediaSearchResult> {
  const kindFilter = normalizeKindFilter(request.kind);
  const orientationFilter = request.orientation ?? 'any';
  const limit = Math.max(1, Math.min(50, request.limit ?? 10));
  const hits: MediaSearchHit[] = [];

  for (const item of request.localAssets) {
    if (kindFilter !== 'all' && item.kind !== kindFilter) continue;
    const orientation = inferMediaOrientation(item.width, item.height, item.kind);
    if (
      orientationFilter !== 'any' &&
      orientation !== 'audio' &&
      orientation !== orientationFilter
    ) {
      continue;
    }
    const textScore = scoreTokens(request.query, [
      item.assetId,
      item.displayName,
      item.sortName ?? '',
      ...(item.tags ?? []),
    ]);
    if (textScore <= 0) continue;
    hits.push({
      assetId: item.assetId,
      kind: item.kind,
      title: item.displayName,
      orientation,
      tier: 1,
      score: 3_000 + textScore,
      provenance: {
        sourceKind: 'project-owned',
        assetId: item.assetId,
        providerId: 'local-project',
        sourceItemId: item.assetId,
        license: item.license ?? 'project-owned',
        ...(item.attribution === undefined ? {} : { attribution: item.attribution }),
        sha256: item.sha256,
      },
      ...(item.width === undefined ? {} : { width: item.width }),
      ...(item.height === undefined ? {} : { height: item.height }),
      ...(item.durationUs === undefined ? {} : { durationUs: item.durationUs }),
    });
  }

  const offlinePools = [
    ...(request.offlineAudioCatalog ?? []),
    ...(request.offlineStockCatalog ?? []),
  ];
  for (const item of offlinePools) {
    if (kindFilter !== 'all' && item.kind !== kindFilter) continue;
    const orientation = inferMediaOrientation(item.width, item.height, item.kind);
    if (
      orientationFilter !== 'any' &&
      orientation !== 'audio' &&
      orientation !== orientationFilter
    ) {
      continue;
    }
    const textScore = scoreTokens(request.query, [item.assetId, item.title, ...item.tags]);
    if (textScore <= 0) continue;
    hits.push({
      assetId: item.assetId,
      kind: item.kind,
      title: item.title,
      orientation,
      tier: 2,
      score: 2_000 + textScore,
      provenance: {
        sourceKind: item.sourceKind,
        assetId: item.assetId,
        providerId:
          item.sourceKind === 'licensed-offline-audio' ? 'joy-offline-audio' : 'joy-offline-stock',
        sourceItemId: item.assetId,
        license: item.license,
        ...(item.attribution === undefined ? {} : { attribution: item.attribution }),
        sha256: item.sha256,
      },
      ...(item.width === undefined ? {} : { width: item.width }),
      ...(item.height === undefined ? {} : { height: item.height }),
      ...(item.durationUs === undefined ? {} : { durationUs: item.durationUs }),
    });
  }

  let externalNetworkCalls = 0;
  let onlineRouteStatus: OnlineRouteStatus = { requested: false, executed: false };
  const wantsOnline = request.includeOnline === true || request.onlineRoute !== undefined;

  if (wantsOnline) {
    const route = request.onlineRoute;
    if (
      request.networkDisabled === true ||
      route === undefined ||
      !route.configured ||
      !route.enabled ||
      !route.consentGranted ||
      route.providerId.trim().length === 0 ||
      isRemovedJoyAccountProvider(route.providerId)
    ) {
      onlineRouteStatus = {
        requested: true,
        executed: false,
        code: 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK',
        fallbackBlocked: true,
        reason:
          request.networkDisabled === true
            ? 'Network is disabled; only local project media and offline catalogs were searched (0 external calls).'
            : 'No explicitly user-configured, enabled, and consented online stock route is active; silent paid fallback is blocked.',
      };
    } else if (kindFilter === 'audio') {
      onlineRouteStatus = {
        requested: true,
        executed: false,
        code: 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK',
        fallbackBlocked: true,
        reason: 'Configured online stock route serves stills and footage only.',
      };
    } else {
      const requestedKinds: readonly StockMediaKind[] =
        kindFilter === 'image'
          ? ['still']
          : kindFilter === 'video'
            ? ['footage']
            : ['footage', 'still'];
      const mergedItems: StockMediaSearchItem[] = [];
      const seenKeys = new Set<string>();
      let firstError: string | undefined;

      for (const stockKind of requestedKinds) {
        const remote = await searchStockMedia({
          query: request.query,
          mediaKind: stockKind,
          orientation: orientationFilter,
          limit,
          route,
          ...(request.fetchImpl === undefined ? {} : { fetchImpl: request.fetchImpl }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        externalNetworkCalls += remote.networkCalls;
        if (remote.ok) {
          for (const item of remote.items) {
            const dedupeKey = `${item.providerId}:${item.sourceItemId}`;
            if (seenKeys.has(dedupeKey)) continue;
            seenKeys.add(dedupeKey);
            mergedItems.push(item);
          }
        } else if (firstError === undefined) {
          firstError = remote.message;
        }
      }

      if (mergedItems.length > 0 || firstError === undefined) {
        onlineRouteStatus = {
          requested: true,
          executed: true,
          providerId: route.providerId,
          count: mergedItems.length,
        };
        for (const item of mergedItems) {
          const cleanUrl = scrubSensitiveUrl(item.downloadUrl);
          hits.push({
            assetId: `stock-${item.providerId}-${item.sourceItemId}`,
            kind: item.mediaKind === 'still' ? 'image' : 'video',
            title: item.title,
            orientation: item.orientation,
            tier: 3,
            score:
              1_000 + Math.max(0.1, scoreTokens(request.query, [item.title, item.sourceItemId])),
            downloadUrl: cleanUrl,
            width: item.width,
            height: item.height,
            ...(item.durationUs === undefined ? {} : { durationUs: item.durationUs }),
            provenance: {
              sourceKind: 'configured-stock-api',
              assetId: `stock-${item.providerId}-${item.sourceItemId}`,
              providerId: item.providerId,
              sourceItemId: item.sourceItemId,
              license: item.license,
              ...(item.attribution === undefined ? {} : { attribution: item.attribution }),
              ...(item.expectedSha256 === undefined ? {} : { sha256: item.expectedSha256 }),
              sourceUrl: cleanUrl,
            },
          });
        }
      } else {
        onlineRouteStatus = {
          requested: true,
          executed: false,
          code: 'STOCK_PROVIDER_ERROR',
          fallbackBlocked: true,
          reason: firstError,
        };
      }
    }
  }

  hits.sort((left, right) => {
    if (left.tier !== right.tier) return left.tier - right.tier;
    if (right.score !== left.score) return right.score - left.score;
    return left.assetId.localeCompare(right.assetId);
  });

  return {
    query: request.query,
    hits: hits.slice(0, limit),
    localFirstEnforced: true,
    onlineRouteStatus,
    externalNetworkCalls,
  };
}

/**
 * Local concept clip retrieval (`OM3`): scores annotated clip intervals, checks
 * strict bounds against `clip.durationUs`, verifies real non-static in-bounds
 * motion from `motionSamples` or interval metrics, and aligns frames rationally.
 */
export function selectClipsByConcept(
  request: SelectClipsByConceptRequest,
): readonly ConceptClipSelection[] {
  const topK = Math.max(1, Math.min(20, request.topK ?? 3));
  const requireRealMotion = request.requireRealMotion !== false;
  const minMotionScore = request.minMotionScore ?? 0.01;
  const minFrameDelta = request.minFrameDelta ?? 0.005;
  const queryTokens = tokenizeQuery(request.query);
  const candidates: Omit<ConceptClipSelection, 'rank'>[] = [];

  for (const clip of request.clips) {
    const rate = rational(clip.frameRate.num, clip.frameRate.den);
    for (const interval of clip.intervals) {
      if (
        !Number.isSafeInteger(interval.startUs) ||
        interval.startUs < 0 ||
        !Number.isSafeInteger(interval.durationUs) ||
        interval.durationUs <= 0
      ) {
        continue;
      }
      const endUs = interval.startUs + interval.durationUs;
      if (endUs > clip.durationUs) continue;

      let verifiedMotionScore = interval.motionScore ?? 0;
      let verifiedFrameDelta = interval.frameDelta ?? 0;
      if (clip.motionSamples !== undefined) {
        const inRange = clip.motionSamples.filter(
          (sample) => sample.timeUs >= interval.startUs && sample.timeUs < endUs,
        );
        if (inRange.length === 0) {
          verifiedMotionScore = 0;
          verifiedFrameDelta = 0;
        } else {
          verifiedMotionScore =
            inRange.reduce((sum, sample) => sum + sample.motionScore, 0) / inRange.length;
          verifiedFrameDelta = inRange.reduce(
            (peak, sample) => Math.max(peak, sample.lumaDelta),
            0,
          );
        }
      }

      if (
        requireRealMotion &&
        (verifiedMotionScore < minMotionScore || verifiedFrameDelta < minFrameDelta)
      ) {
        continue;
      }

      const conceptMatchScore = scoreTokens(request.query, [
        clip.title,
        ...clip.tags,
        ...interval.concepts,
        interval.transcript ?? '',
      ]);
      if (conceptMatchScore <= 0) continue;

      const matchedConcepts = interval.concepts.filter((concept) => {
        const conceptStems = new Set(tokenizeQuery(concept).map(stemToken));
        return queryTokens.some(
          (token) => concept.toLowerCase().includes(token) || conceptStems.has(stemToken(token)),
        );
      });

      const startFrame = frameIndexAtUs(interval.startUs, rate);
      const endFrame = Math.max(startFrame + 1, frameIndexAtUs(endUs - 1, rate) + 1);
      const alignedStartUs = frameStartUs(startFrame, rate);
      const alignedEndUs = frameStartUs(endFrame, rate);

      candidates.push({
        assetId: clip.assetId,
        intervalId: interval.intervalId,
        title: clip.title,
        startUs: alignedStartUs,
        durationUs: Math.max(1, alignedEndUs - alignedStartUs),
        endUs: alignedEndUs,
        startFrame,
        endFrame,
        durationFrames: endFrame - startFrame,
        score: conceptMatchScore + Math.min(0.25, verifiedMotionScore * 0.2),
        matchedConcepts: matchedConcepts.length > 0 ? matchedConcepts : interval.concepts,
        inBounds: true,
        motionVerified: true,
        verifiedMotionScore: Number(verifiedMotionScore.toFixed(6)),
        verifiedFrameDelta: Number(verifiedFrameDelta.toFixed(6)),
      });
    }
  }

  candidates.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    const byAsset = left.assetId.localeCompare(right.assetId);
    return byAsset !== 0 ? byAsset : left.startUs - right.startUs;
  });

  return candidates.slice(0, topK).map((entry, idx) => ({
    rank: idx + 1,
    ...entry,
  }));
}

/** Measure top-K concept retrieval accuracy and verify in-bounds real motion (`OM3`). */
export function evaluateConceptRetrievalAccuracy(
  queries: readonly ConceptEvaluationQuery[],
  clips: readonly LocalConceptClip[],
  topK = 3,
): ConceptRetrievalAccuracyReport {
  let hitsInTopK = 0;
  let allResultsInBounds = true;
  let allResultsMotionVerified = true;

  const perQuery = queries.map((item) => {
    const selected = selectClipsByConcept({ query: item.query, clips, topK });
    for (const sel of selected) {
      if (!sel.inBounds) allResultsInBounds = false;
      if (!sel.motionVerified || sel.verifiedMotionScore <= 0 || sel.verifiedFrameDelta <= 0) {
        allResultsMotionVerified = false;
      }
    }
    const expected = new Set(item.expectedIntervalIds);
    const match = selected.find((sel) => expected.has(sel.intervalId));
    if (match !== undefined) hitsInTopK += 1;
    return {
      queryId: item.queryId,
      query: item.query,
      matchedExpectedRank: match?.rank ?? null,
      topIntervalIds: selected.map((sel) => sel.intervalId),
    };
  });

  return {
    topK,
    queryCount: queries.length,
    hitsInTopK,
    topKAccuracy: queries.length === 0 ? 0 : hitsInTopK / queries.length,
    allResultsInBounds,
    allResultsMotionVerified,
    perQuery,
  };
}

/** Search user-configured stock stills or footage with kind & orientation filtering (`OF-142`). */
export async function searchStockMedia(options: {
  readonly query: string;
  readonly mediaKind: StockMediaKind;
  readonly orientation?: MediaOrientation;
  readonly limit?: number;
  readonly route?: OnlineStockRouteConfig;
  readonly networkDisabled?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<StockMediaSearchResult> {
  const orientation = options.orientation ?? 'any';
  const route = options.route;
  if (
    options.networkDisabled === true ||
    route === undefined ||
    !route.configured ||
    !route.enabled ||
    !route.consentGranted ||
    route.providerId.trim().length === 0 ||
    isRemovedJoyAccountProvider(route.providerId)
  ) {
    return {
      ok: false,
      code: 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK',
      message: 'Stock media search requires an explicitly configured, enabled, consented route.',
      fallbackBlocked: true,
      networkCalls: 0,
      items: [],
    };
  }

  const endpointCheck = validateStockEndpointUrl(route.endpointUrl, route.allowLoopbackFixture);
  if (!endpointCheck.ok) {
    return {
      ok: false,
      code: 'ENDPOINT_REFUSED',
      message: endpointCheck.message,
      fallbackBlocked: true,
      networkCalls: 0,
      items: [],
    };
  }

  const searchUrl = new URL(endpointCheck.url.toString());
  searchUrl.searchParams.set('q', options.query.trim());
  searchUrl.searchParams.set('kind', options.mediaKind);
  if (orientation !== 'any') searchUrl.searchParams.set('orientation', orientation);
  searchUrl.searchParams.set('limit', String(Math.max(1, Math.min(30, options.limit ?? 10))));

  const fetcher = options.fetchImpl ?? globalThis.fetch;
  let networkCalls = 0;
  let response: Response;
  try {
    networkCalls += 1;
    response = await fetcher(searchUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        accept: 'application/json',
        ...(route.apiKey === undefined ? {} : { authorization: `Bearer ${route.apiKey}` }),
      },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : 'Stock provider unreachable.';
    return {
      ok: false,
      code: 'MEDIA_SOURCE_UNREACHABLE',
      message: redactDiagnosticSecrets(rawMsg, route.apiKey),
      fallbackBlocked: true,
      networkCalls,
      items: [],
    };
  }

  if (REDIRECT_STATUSES.has(response.status)) {
    return {
      ok: false,
      code: 'ENDPOINT_REFUSED',
      message: `Refused HTTP redirect (${response.status}) from stock search endpoint.`,
      fallbackBlocked: true,
      networkCalls,
      items: [],
    };
  }
  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      code: 'MEDIA_LICENSE_REVOKED',
      message: `Stock provider access or license revoked (${response.status}).`,
      fallbackBlocked: true,
      networkCalls,
      items: [],
    };
  }
  if (!response.ok) {
    return {
      ok: false,
      code: 'MEDIA_SOURCE_UNREACHABLE',
      message: `Stock provider returned HTTP ${response.status}.`,
      fallbackBlocked: true,
      networkCalls,
      items: [],
    };
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return {
      ok: false,
      code: 'STOCK_INVALID_RESPONSE',
      message: 'Stock search endpoint returned malformed JSON.',
      fallbackBlocked: true,
      networkCalls,
      items: [],
    };
  }

  const rawItems =
    typeof parsed === 'object' &&
    parsed !== null &&
    Array.isArray((parsed as { readonly items?: unknown }).items)
      ? (parsed as { readonly items: unknown[] }).items
      : undefined;
  if (rawItems === undefined) {
    return {
      ok: false,
      code: 'STOCK_INVALID_RESPONSE',
      message: 'Stock search response must contain an items array.',
      fallbackBlocked: true,
      networkCalls,
      items: [],
    };
  }

  const results: StockMediaSearchItem[] = [];
  for (const raw of rawItems) {
    if (typeof raw !== 'object' || raw === null) continue;
    const rec = raw as Record<string, unknown>;
    if (
      typeof rec.sourceItemId !== 'string' ||
      typeof rec.downloadUrl !== 'string' ||
      typeof rec.width !== 'number' ||
      typeof rec.height !== 'number' ||
      typeof rec.license !== 'string'
    ) {
      continue;
    }
    const itemKind: StockMediaKind =
      rec.mediaKind === 'still' || rec.kind === 'image' ? 'still' : 'footage';
    if (itemKind !== options.mediaKind) continue;
    const itemOrientation = inferMediaOrientation(
      rec.width,
      rec.height,
      itemKind === 'still' ? 'image' : 'video',
    );
    if (itemOrientation === 'audio') continue;
    if (orientation !== 'any' && itemOrientation !== orientation) continue;
    const urlCheck = validateStockEndpointUrl(rec.downloadUrl, route.allowLoopbackFixture);
    if (!urlCheck.ok) continue;
    results.push({
      providerId: route.providerId,
      sourceItemId: rec.sourceItemId,
      mediaKind: itemKind,
      orientation: itemOrientation,
      title: typeof rec.title === 'string' ? rec.title : rec.sourceItemId,
      width: rec.width,
      height: rec.height,
      ...(typeof rec.durationUs === 'number' ? { durationUs: rec.durationUs } : {}),
      mimeType:
        typeof rec.mimeType === 'string'
          ? rec.mimeType
          : itemKind === 'still'
            ? 'image/png'
            : 'video/mp4',
      downloadUrl: scrubSensitiveUrl(urlCheck.url.toString()),
      license: rec.license,
      ...(typeof rec.attribution === 'string' ? { attribution: rec.attribution } : {}),
      ...(typeof rec.sha256 === 'string' ? { expectedSha256: rec.sha256 } : {}),
      ...(rec.revoked === true || rec.licenseStatus === 'revoked' ? { revoked: true } : {}),
    });
  }

  return {
    ok: true,
    providerId: route.providerId,
    mediaKind: options.mediaKind,
    orientation,
    networkCalls,
    items: results,
  };
}

function extensionForStockMime(mimeType: string, mediaKind: StockMediaKind): string {
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/jpeg') return 'jpg';
  if (mimeType === 'image/webp') return 'webp';
  if (mimeType === 'video/mp4') return 'mp4';
  if (mimeType === 'video/webm') return 'webm';
  return mediaKind === 'still' ? 'png' : 'mp4';
}

function matchesExpectedMediaSignature(bytes: Uint8Array, mediaKind: StockMediaKind): boolean {
  if (bytes.byteLength < 8) return false;
  if (mediaKind === 'still') {
    const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const isWebp =
      bytes.byteLength >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50;
    return isPng || isJpeg || isWebp;
  }
  const isMp4 =
    bytes.byteLength >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70;
  const isWebm = bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  return isMp4 || isWebm;
}

/**
 * Atomically acquire a selected stock still/footage item into project-owned
 * storage (`OF-142`), computing/verifying SHA-256 and retaining full license +
 * attribution provenance while refusing revoked or unreachable items cleanly.
 */
export async function acquireMediaToProjectStorage(options: {
  readonly item: StockMediaSearchItem;
  readonly storageSink: ProjectMediaStorageSink;
  readonly allowLoopbackFixture?: boolean;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly now?: () => string;
}): Promise<AcquireMediaResult> {
  const { item } = options;
  if (isRemovedJoyAccountProvider(item.providerId)) {
    return {
      ok: false,
      code: 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK',
      message: 'JOY-owned accounts/providers are removed and forbidden.',
      retryable: false,
      storageWritten: false,
    };
  }
  if (item.revoked === true || item.license.trim().toLowerCase() === 'revoked') {
    return {
      ok: false,
      code: 'MEDIA_LICENSE_REVOKED',
      message: `Media item '${item.sourceItemId}' license is revoked.`,
      retryable: false,
      storageWritten: false,
    };
  }
  const urlCheck = validateStockEndpointUrl(item.downloadUrl, options.allowLoopbackFixture);
  if (!urlCheck.ok) {
    return {
      ok: false,
      code: 'ENDPOINT_REFUSED',
      message: urlCheck.message,
      retryable: false,
      storageWritten: false,
    };
  }

  const fetcher = options.fetchImpl ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetcher(urlCheck.url.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        ...(options.apiKey === undefined ? {} : { authorization: `Bearer ${options.apiKey}` }),
      },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : 'Stock download failed.';
    return {
      ok: false,
      code: 'MEDIA_SOURCE_UNREACHABLE',
      message: redactDiagnosticSecrets(rawMsg, options.apiKey),
      retryable: true,
      storageWritten: false,
    };
  }

  if (REDIRECT_STATUSES.has(response.status)) {
    return {
      ok: false,
      code: 'ENDPOINT_REFUSED',
      message: `Refused HTTP redirect (${response.status}) during stock media download.`,
      httpStatus: response.status,
      retryable: false,
      storageWritten: false,
    };
  }
  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      code: 'MEDIA_LICENSE_REVOKED',
      message: `Access or license revoked for '${item.sourceItemId}' (HTTP ${response.status}).`,
      httpStatus: response.status,
      retryable: false,
      storageWritten: false,
    };
  }
  if (!response.ok) {
    return {
      ok: false,
      code: 'MEDIA_SOURCE_UNREACHABLE',
      message: `Stock item '${item.sourceItemId}' unreachable (HTTP ${response.status}).`,
      httpStatus: response.status,
      retryable: response.status === 503 || response.status === 429,
      storageWritten: false,
    };
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!matchesExpectedMediaSignature(bytes, item.mediaKind)) {
    return {
      ok: false,
      code: 'MEDIA_INVALID_PAYLOAD',
      message: `Downloaded bytes for '${item.sourceItemId}' do not match expected ${item.mediaKind} signature.`,
      retryable: false,
      storageWritten: false,
    };
  }

  const actualSha = await sha256HexBytes(bytes);
  if (item.expectedSha256 !== undefined && actualSha !== item.expectedSha256.toLowerCase()) {
    return {
      ok: false,
      code: 'MEDIA_CHECKSUM_MISMATCH',
      message: `SHA-256 mismatch for '${item.sourceItemId}'.`,
      retryable: false,
      storageWritten: false,
    };
  }

  const ext = extensionForStockMime(item.mimeType, item.mediaKind);
  const providerSlug = sanitizeProviderSlug(item.providerId);
  const relativePath = `media/acquired/${providerSlug}-${actualSha.slice(0, 12)}.${ext}`;
  try {
    const receipt = await options.storageSink.writeAtomic({
      relativePath,
      bytes,
      expectedSha256: actualSha,
      mimeType: item.mimeType,
    });
    const acquiredAt = (options.now ?? (() => new Date().toISOString()))();
    const assetId = `acquired-${receipt.sha256}`;
    return {
      ok: true,
      assetId,
      storagePath: receipt.storagePath,
      sha256: receipt.sha256,
      bytes: receipt.bytes,
      mimeType: item.mimeType,
      mediaKind: item.mediaKind,
      orientation: item.orientation,
      storageWritten: true,
      provenance: {
        sourceKind: 'configured-stock-api',
        assetId,
        providerId: item.providerId,
        sourceItemId: item.sourceItemId,
        license: item.license,
        ...(item.attribution === undefined ? {} : { attribution: item.attribution }),
        sha256: receipt.sha256,
        acquiredAt,
        sourceUrl: scrubSensitiveUrl(item.downloadUrl),
      },
    };
  } catch (error) {
    return {
      ok: false,
      code: 'STORAGE_WRITE_FAILED',
      message: error instanceof Error ? error.message : 'Atomic storage commit failed.',
      retryable: false,
      storageWritten: false,
    };
  }
}
