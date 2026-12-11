/**
 * Browser-safe user-configured external service connectors & MCP role registry
 * (EXT-03-T2: OF-115, OF-134, OF-135, OF-136, OF-137, OF-139).
 * Zero `node:*` imports and zero JOY-account / JOY-server dependency.
 */

import {
  ConnectorConsentError,
  redactConnectorText,
  type ConnectorAuthScheme,
  type ConnectorConsentGuard,
  type ConnectorFetchResponse,
} from './connector-guard.js';

export const EXTERNAL_CONNECTOR_IDS = [
  'adobe',
  'canva',
  'frameio',
  'vimeo',
  'dropbox',
  'notion',
  'external-mcp',
] as const;

export type ExternalConnectorId = (typeof EXTERNAL_CONNECTOR_IDS)[number];

export type ExternalConnectorStatus = 'available-unverified' | 'configured' | 'revoked' | 'error';

export interface ExternalConnectorRoleDescriptor {
  readonly roleId: ExternalConnectorId;
  readonly displayName: string;
  readonly permittedAuthSchemes: readonly ConnectorAuthScheme[];
  readonly defaultAllowedHosts: readonly string[];
  readonly requiredScopes: readonly string[];
  readonly description: string;
  readonly requiresJoyAccount: false;
  readonly joyServerDependency: false;
}

export const EXTERNAL_CONNECTOR_ROLES: Readonly<
  Record<ExternalConnectorId, ExternalConnectorRoleDescriptor>
> = Object.freeze({
  adobe: {
    roleId: 'adobe',
    displayName: 'Adobe Creative Cloud / Interchange',
    permittedAuthSchemes: ['oauth', 'local-interchange'],
    defaultAllowedHosts: ['ims-na1.adobelogin.com', 'cc-api-storage.adobe.io'],
    requiredScopes: ['adobe.interchange.read', 'adobe.asset.read'],
    description:
      'Execute declared interchange or asset connector actions via user-configured Adobe OAuth or local interchange.',
    requiresJoyAccount: false,
    joyServerDependency: false,
  },
  canva: {
    roleId: 'canva',
    displayName: 'Canva Connect',
    permittedAuthSchemes: ['oauth'],
    defaultAllowedHosts: ['api.canva.com'],
    requiredScopes: ['canva.designs.read'],
    description:
      'Import licensed designs with creator/license attribution and honest flattened vs editable classification.',
    requiresJoyAccount: false,
    joyServerDependency: false,
  },
  frameio: {
    roleId: 'frameio',
    displayName: 'Frame.io Review',
    permittedAuthSchemes: ['oauth', 'api-key'],
    defaultAllowedHosts: ['api.frame.io'],
    requiredScopes: ['frameio.comments.read', 'frameio.comments.write'],
    description:
      'Round-trip fractional-timecode review comments with immediate reviewer-visibility denial on revocation.',
    requiresJoyAccount: false,
    joyServerDependency: false,
  },
  vimeo: {
    roleId: 'vimeo',
    displayName: 'Vimeo',
    permittedAuthSchemes: ['oauth'],
    defaultAllowedHosts: ['api.vimeo.com'],
    requiredScopes: ['vimeo.metadata.read', 'vimeo.video.private-upload'],
    description:
      'Read approved video metadata or upload strictly privately with express authorization and outbound disclosure.',
    requiresJoyAccount: false,
    joyServerDependency: false,
  },
  dropbox: {
    roleId: 'dropbox',
    displayName: 'Dropbox Scoped Assets',
    permittedAuthSchemes: ['oauth'],
    defaultAllowedHosts: ['api.dropboxapi.com', 'content.dropboxapi.com'],
    requiredScopes: ['dropbox.files.read'],
    description:
      'Import user-selected scoped assets with SHA-256 verification and durable project-owned copies.',
    requiresJoyAccount: false,
    joyServerDependency: false,
  },
  notion: {
    roleId: 'notion',
    displayName: 'Notion Briefs',
    permittedAuthSchemes: ['oauth', 'api-key'],
    defaultAllowedHosts: ['api.notion.com'],
    requiredScopes: ['notion.pages.read'],
    description:
      'Read explicitly shared project brief pages retaining canonical source link and updatedAt provenance.',
    requiresJoyAccount: false,
    joyServerDependency: false,
  },
  'external-mcp': {
    roleId: 'external-mcp',
    displayName: 'External MCP Server',
    permittedAuthSchemes: ['oauth', 'api-key', 'mcp-token', 'local-interchange'],
    defaultAllowedHosts: [],
    requiredScopes: ['mcp.session.init', 'mcp.tools.list', 'mcp.tools.call'],
    description:
      'Connect to a user-configured external MCP endpoint within narrow declared scopes and host allowlists.',
    requiresJoyAccount: false,
    joyServerDependency: false,
  },
});

export interface ExternalConnectorConfig {
  readonly consentGuard?: ConnectorConsentGuard;
  readonly configuredHosts?: readonly string[];
  readonly endpointUrl?: string;
  readonly allowedTools?: readonly string[];
}

export interface ExternalConnectorRoleEvaluation {
  readonly roleId: ExternalConnectorId;
  readonly displayName: string;
  readonly status: ExternalConnectorStatus;
  readonly permittedAuthSchemes: readonly ConnectorAuthScheme[];
  readonly activeAuthScheme?: ConnectorAuthScheme;
  readonly allowedHosts: readonly string[];
  readonly requiredScopes: readonly string[];
  readonly grantedScopes: readonly string[];
  readonly dataLeavesProject: boolean;
  readonly requiresJoyAccount: false;
  readonly joyServerDependency: false;
  readonly revocable: true;
  readonly reason: string;
}

export function evaluateExternalConnectorRole(
  roleId: ExternalConnectorId,
  config?: ExternalConnectorConfig,
): ExternalConnectorRoleEvaluation {
  const role = EXTERNAL_CONNECTOR_ROLES[roleId];
  const guard = config?.consentGuard;
  if (guard === undefined) {
    return Object.freeze({
      roleId,
      displayName: role.displayName,
      status: 'available-unverified',
      permittedAuthSchemes: role.permittedAuthSchemes,
      allowedHosts: Object.freeze([...(config?.configuredHosts ?? role.defaultAllowedHosts)]),
      requiredScopes: role.requiredScopes,
      grantedScopes: Object.freeze([]),
      dataLeavesProject: true,
      requiresJoyAccount: false,
      joyServerDependency: false,
      revocable: true,
      reason: `${role.displayName} is available-unverified; configure user credentials and endpoint consent to enable.`,
    });
  }

  if (guard.isRevoked()) {
    return Object.freeze({
      roleId,
      displayName: role.displayName,
      status: 'revoked',
      permittedAuthSchemes: role.permittedAuthSchemes,
      activeAuthScheme: guard.authScheme,
      allowedHosts: guard.allowedHosts,
      requiredScopes: role.requiredScopes,
      grantedScopes: guard.grantedScopes,
      dataLeavesProject: !guard.allowLoopbackFixture,
      requiresJoyAccount: false,
      joyServerDependency: false,
      revocable: true,
      reason: `${role.displayName} consent/token was revoked; remote connector calls are blocked.`,
    });
  }

  if (!role.permittedAuthSchemes.includes(guard.authScheme)) {
    return Object.freeze({
      roleId,
      displayName: role.displayName,
      status: 'error',
      permittedAuthSchemes: role.permittedAuthSchemes,
      activeAuthScheme: guard.authScheme,
      allowedHosts: guard.allowedHosts,
      requiredScopes: role.requiredScopes,
      grantedScopes: guard.grantedScopes,
      dataLeavesProject: !guard.allowLoopbackFixture,
      requiresJoyAccount: false,
      joyServerDependency: false,
      revocable: true,
      reason: `Auth scheme "${guard.authScheme}" is not permitted for ${role.displayName}.`,
    });
  }

  return Object.freeze({
    roleId,
    displayName: role.displayName,
    status: 'configured',
    permittedAuthSchemes: role.permittedAuthSchemes,
    activeAuthScheme: guard.authScheme,
    allowedHosts: guard.allowedHosts,
    requiredScopes: role.requiredScopes,
    grantedScopes: guard.grantedScopes,
    dataLeavesProject: !guard.allowLoopbackFixture,
    requiresJoyAccount: false,
    joyServerDependency: false,
    revocable: true,
    reason: `${role.displayName} is configured with explicit user consent and narrow scopes.`,
  });
}

export function evaluateAllExternalConnectorRoles(
  configs: Readonly<Partial<Record<ExternalConnectorId, ExternalConnectorConfig>>> = {},
): readonly ExternalConnectorRoleEvaluation[] {
  return Object.freeze(
    EXTERNAL_CONNECTOR_IDS.map((roleId) => evaluateExternalConnectorRole(roleId, configs[roleId])),
  );
}

function requireConfiguredGuard(
  roleId: ExternalConnectorId,
  config?: ExternalConnectorConfig,
): ConnectorConsentGuard {
  const evaluation = evaluateExternalConnectorRole(roleId, config);
  if (config?.consentGuard === undefined) {
    throw new ConnectorConsentError('connector/not-configured', evaluation.reason, roleId);
  }
  if (evaluation.status === 'error') {
    throw new ConnectorConsentError('connector/scope-denied', evaluation.reason, roleId);
  }
  return config.consentGuard;
}

function parseJsonSafe(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// ============================================================================
// OF-115: External MCP Connector
// ============================================================================

export interface ExternalMcpConnector {
  getStatus(): ExternalConnectorRoleEvaluation;
  initialize(input: {
    readonly endpointUrl: string;
    readonly signal?: AbortSignal;
    readonly idempotencyKey?: string;
    readonly maxRetries?: number;
  }): Promise<{
    readonly ok: true;
    readonly protocolVersion: string;
    readonly serverName: string;
    readonly serverVersion: string;
    readonly attempts: number;
    readonly redactedDiagnostics: readonly string[];
  }>;
  listTools(input: {
    readonly endpointUrl: string;
    readonly signal?: AbortSignal;
    readonly idempotencyKey?: string;
    readonly maxRetries?: number;
  }): Promise<{
    readonly ok: true;
    readonly tools: readonly { readonly name: string; readonly description?: string }[];
    readonly attempts: number;
    readonly redactedDiagnostics: readonly string[];
  }>;
  callTool(input: {
    readonly endpointUrl: string;
    readonly toolName: string;
    readonly arguments?: Readonly<Record<string, unknown>>;
    readonly allowedTools?: readonly string[];
    readonly signal?: AbortSignal;
    readonly idempotencyKey: string;
    readonly maxRetries?: number;
  }): Promise<{
    readonly ok: true;
    readonly toolName: string;
    readonly result: unknown;
    readonly attempts: number;
    readonly idempotencyKey: string;
    readonly redactedDiagnostics: readonly string[];
  }>;
}

export function createExternalMcpConnector(config?: ExternalConnectorConfig): ExternalMcpConnector {
  const rpcCall = async (
    endpointUrl: string,
    requiredScope: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    opts: {
      readonly signal?: AbortSignal;
      readonly idempotencyKey?: string;
      readonly maxRetries?: number;
    },
  ): Promise<{ readonly result: unknown; readonly response: ConnectorFetchResponse }> => {
    const guard = requireConfiguredGuard('external-mcp', config);
    const response = await guard.executeFetch({
      url: endpointUrl,
      method: 'POST',
      requiredScope,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: opts.idempotencyKey ?? `${method}-${Date.now()}`,
        method,
        params,
      }),
      ...(opts.signal === undefined ? {} : { signal: opts.signal }),
      ...(opts.idempotencyKey === undefined ? {} : { idempotencyKey: opts.idempotencyKey }),
      ...(opts.maxRetries === undefined ? {} : { maxRetries: opts.maxRetries }),
    });
    if (!response.ok) {
      throw new ConnectorConsentError(
        response.status === 401 || response.status === 403
          ? 'connector/access-denied'
          : 'connector/network-error',
        guard.redact(`MCP ${method} failed with HTTP ${response.status}: ${response.bodyText}`),
        'external-mcp',
        response.status,
      );
    }
    const parsed = asRecord(parseJsonSafe(response.bodyText));
    if (parsed === undefined || parsed.error !== undefined) {
      throw new ConnectorConsentError(
        'connector/network-error',
        guard.redact(`MCP ${method} returned invalid or error JSON-RPC payload.`),
        'external-mcp',
        response.status,
      );
    }
    return { result: guard.redactObject(parsed.result), response };
  };

  return {
    getStatus: () => evaluateExternalConnectorRole('external-mcp', config),

    async initialize(input) {
      const { result, response } = await rpcCall(
        input.endpointUrl,
        'mcp.session.init',
        'initialize',
        { protocolVersion: '2025-03-26', clientInfo: { name: 'joy-media', version: '1.1.4' } },
        input,
      );
      const rec = asRecord(result) ?? {};
      const serverInfo = asRecord(rec.serverInfo) ?? {};
      return {
        ok: true,
        protocolVersion:
          typeof rec.protocolVersion === 'string' ? rec.protocolVersion : '2025-03-26',
        serverName: typeof serverInfo.name === 'string' ? serverInfo.name : 'external-mcp',
        serverVersion: typeof serverInfo.version === 'string' ? serverInfo.version : 'unknown',
        attempts: response.attempts,
        redactedDiagnostics: response.redactedDiagnostics,
      };
    },

    async listTools(input) {
      const { result, response } = await rpcCall(
        input.endpointUrl,
        'mcp.tools.list',
        'tools/list',
        {},
        input,
      );
      const rec = asRecord(result) ?? {};
      const rawTools = Array.isArray(rec.tools) ? rec.tools : [];
      const tools = rawTools
        .map((item) => asRecord(item))
        .filter(
          (item): item is Record<string, unknown> =>
            item !== undefined && typeof item.name === 'string',
        )
        .map((item) => ({
          name: item.name as string,
          ...(typeof item.description === 'string' ? { description: item.description } : {}),
        }));
      return {
        ok: true,
        tools,
        attempts: response.attempts,
        redactedDiagnostics: response.redactedDiagnostics,
      };
    },

    async callTool(input) {
      const guard = requireConfiguredGuard('external-mcp', config);
      const effectiveAllowedTools = input.allowedTools ?? config?.allowedTools;
      if (
        !Array.isArray(effectiveAllowedTools) ||
        effectiveAllowedTools.length === 0 ||
        !effectiveAllowedTools.some((tool) => tool.trim().length > 0)
      ) {
        throw new ConnectorConsentError(
          'connector/scope-denied',
          'External MCP callTool requires a non-empty allowedTools allowlist.',
          'external-mcp',
        );
      }
      if (!effectiveAllowedTools.includes(input.toolName)) {
        throw new ConnectorConsentError(
          'connector/scope-denied',
          `MCP tool "${input.toolName}" is outside the narrow tool allowlist.`,
          'external-mcp',
        );
      }
      const { result, response } = await rpcCall(
        input.endpointUrl,
        'mcp.tools.call',
        'tools/call',
        { name: input.toolName, arguments: input.arguments ?? {} },
        input,
      );
      return {
        ok: true,
        toolName: input.toolName,
        result: guard.redactObject(result),
        attempts: response.attempts,
        idempotencyKey: input.idempotencyKey,
        redactedDiagnostics: response.redactedDiagnostics,
      };
    },
  };
}

// ============================================================================
// OF-134: Adobe Connector
// ============================================================================

export type AdobeConnectorAction = 'interchange.read' | 'asset.read' | 'interchange.export';

const ADOBE_ACTION_SCOPES: Readonly<Record<AdobeConnectorAction, string>> = {
  'interchange.read': 'adobe.interchange.read',
  'asset.read': 'adobe.asset.read',
  'interchange.export': 'adobe.interchange.export',
};

export type AdobeActionOutcome =
  | {
      readonly ok: true;
      readonly status: 'completed';
      readonly action: AdobeConnectorAction;
      readonly assetId: string;
      readonly connectorVersion: string;
      readonly protocolVersion: string;
      readonly data: unknown;
      readonly redactedDiagnostics: readonly string[];
    }
  | {
      readonly ok: false;
      readonly status: 'access-blocked';
      readonly code: 'connector/access-denied';
      readonly httpStatus: number;
      readonly action: AdobeConnectorAction;
      readonly assetId: string;
      readonly connectorVersion: string;
      readonly protocolVersion: string;
      readonly accessBlocker: {
        readonly reason: string;
        readonly requiredScope: string;
      };
      readonly redactedDiagnostics: readonly string[];
    };

export interface AdobeConnector {
  getStatus(): ExternalConnectorRoleEvaluation;
  executeInterchangeAction(input: {
    readonly endpointUrl: string;
    readonly action: string;
    readonly assetId: string;
    readonly payload?: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
    readonly idempotencyKey?: string;
  }): Promise<AdobeActionOutcome>;
}

export function createAdobeConnector(config?: ExternalConnectorConfig): AdobeConnector {
  return {
    getStatus: () => evaluateExternalConnectorRole('adobe', config),

    async executeInterchangeAction(input) {
      const guard = requireConfiguredGuard('adobe', config);
      const requiredScope = ADOBE_ACTION_SCOPES[input.action as AdobeConnectorAction];
      if (requiredScope === undefined) {
        throw new ConnectorConsentError(
          'connector/scope-denied',
          `Adobe action "${input.action}" is outside the declared connector permission boundary.`,
          'adobe',
        );
      }

      const response = await guard.executeFetch({
        url: input.endpointUrl,
        method: input.action === 'interchange.export' ? 'POST' : 'GET',
        requiredScope,
        headers: {
          'content-type': 'application/json',
          'x-adobe-action': input.action,
          'x-adobe-asset-id': input.assetId,
        },
        ...(input.action === 'interchange.export'
          ? { body: JSON.stringify({ assetId: input.assetId, ...(input.payload ?? {}) }) }
          : {}),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
      });

      const parsed = asRecord(parseJsonSafe(response.bodyText));
      const connectorVersion =
        response.headers['x-adobe-connector-version'] ??
        (typeof parsed?.connectorVersion === 'string' ? parsed.connectorVersion : '1.0.0');
      const protocolVersion =
        response.headers['x-adobe-protocol-version'] ??
        (typeof parsed?.protocolVersion === 'string' ? parsed.protocolVersion : '1.0');

      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          status: 'access-blocked',
          code: 'connector/access-denied',
          httpStatus: response.status,
          action: input.action as AdobeConnectorAction,
          assetId: input.assetId,
          connectorVersion,
          protocolVersion,
          accessBlocker: {
            reason: guard.redact(
              typeof parsed?.message === 'string'
                ? parsed.message
                : `Adobe endpoint denied access (HTTP ${response.status}).`,
            ),
            requiredScope,
          },
          redactedDiagnostics: response.redactedDiagnostics,
        };
      }

      if (!response.ok) {
        throw new ConnectorConsentError(
          'connector/network-error',
          guard.redact(`Adobe connector error HTTP ${response.status}: ${response.bodyText}`),
          'adobe',
          response.status,
        );
      }

      return {
        ok: true,
        status: 'completed',
        action: input.action as AdobeConnectorAction,
        assetId: input.assetId,
        connectorVersion,
        protocolVersion,
        data: guard.redactObject(parsed ?? response.bodyText),
        redactedDiagnostics: response.redactedDiagnostics,
      };
    },
  };
}

// ============================================================================
// OF-135: Canva Connector
// ============================================================================

export type CanvaRepresentationKind = 'flattened-imagery' | 'editable-structure';

export interface CanvaDesignAttribution {
  readonly creator: string;
  readonly license: string;
  readonly commercialUse: boolean;
  readonly sourceUrl?: string;
}

export interface CanvaImportedDesign {
  readonly ok: true;
  readonly designId: string;
  readonly title: string;
  readonly format: string;
  readonly representationKind: CanvaRepresentationKind;
  readonly editableLayersPreserved: boolean;
  readonly layerCount: number;
  readonly attribution: CanvaDesignAttribution;
  readonly redactedDiagnostics: readonly string[];
}

export interface CanvaConnector {
  getStatus(): ExternalConnectorRoleEvaluation;
  importLicensedDesign(input: {
    readonly designEndpointUrl: string;
    readonly designId: string;
    readonly signal?: AbortSignal;
    readonly idempotencyKey?: string;
  }): Promise<CanvaImportedDesign>;
}

const FLATTENED_CANVA_FORMATS = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'pdf',
  'flattened-svg',
  'mp4',
  'gif',
]);
const STRUCTURED_CANVA_FORMATS = new Set(['canva-design-json', 'layered-scene', 'svg-layers']);

export function classifyCanvaRepresentation(input: {
  readonly format: string;
  readonly layers?: unknown;
}): {
  readonly representationKind: CanvaRepresentationKind;
  readonly editableLayersPreserved: boolean;
  readonly layerCount: number;
} {
  const format = input.format.trim().toLowerCase();
  const layers = Array.isArray(input.layers) ? input.layers : [];
  if (FLATTENED_CANVA_FORMATS.has(format)) {
    return {
      representationKind: 'flattened-imagery',
      editableLayersPreserved: false,
      layerCount: 0,
    };
  }
  if (STRUCTURED_CANVA_FORMATS.has(format) && layers.length > 0) {
    return {
      representationKind: 'editable-structure',
      editableLayersPreserved: true,
      layerCount: layers.length,
    };
  }
  return {
    representationKind: 'flattened-imagery',
    editableLayersPreserved: false,
    layerCount: 0,
  };
}

export function createCanvaConnector(config?: ExternalConnectorConfig): CanvaConnector {
  return {
    getStatus: () => evaluateExternalConnectorRole('canva', config),

    async importLicensedDesign(input) {
      const guard = requireConfiguredGuard('canva', config);
      const response = await guard.executeFetch({
        url: input.designEndpointUrl,
        method: 'GET',
        requiredScope: 'canva.designs.read',
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
      });

      if (!response.ok) {
        throw new ConnectorConsentError(
          response.status === 401 || response.status === 403
            ? 'connector/access-denied'
            : 'connector/network-error',
          guard.redact(`Canva design fetch failed (HTTP ${response.status}).`),
          'canva',
          response.status,
        );
      }

      const payload = asRecord(parseJsonSafe(response.bodyText));
      if (payload === undefined) {
        throw new ConnectorConsentError(
          'connector/network-error',
          'Canva response was not valid JSON.',
          'canva',
        );
      }

      const rawAttr = asRecord(payload.attribution);
      const creator = typeof rawAttr?.creator === 'string' ? rawAttr.creator.trim() : '';
      const license = typeof rawAttr?.license === 'string' ? rawAttr.license.trim() : '';
      if (creator.length === 0 || license.length === 0) {
        throw new ConnectorConsentError(
          'connector/access-denied',
          'Canva design is missing required creator or license attribution metadata.',
          'canva',
        );
      }

      const format = typeof payload.format === 'string' ? payload.format : 'png';
      const classification = classifyCanvaRepresentation({ format, layers: payload.layers });

      return {
        ok: true,
        designId: typeof payload.designId === 'string' ? payload.designId : input.designId,
        title: typeof payload.title === 'string' ? payload.title : input.designId,
        format,
        representationKind: classification.representationKind,
        editableLayersPreserved: classification.editableLayersPreserved,
        layerCount: classification.layerCount,
        attribution: {
          creator,
          license,
          commercialUse: rawAttr?.commercialUse === true,
          ...(typeof rawAttr?.sourceUrl === 'string' ? { sourceUrl: rawAttr.sourceUrl } : {}),
        },
        redactedDiagnostics: response.redactedDiagnostics,
      };
    },
  };
}

// ============================================================================
// OF-136: Frame.io Connector
// ============================================================================

export interface RationalTimebase {
  readonly numerator: number;
  readonly denominator: number;
}

export interface FrameIoProjectNote {
  readonly commentId: string;
  readonly projectId: string;
  readonly assetId: string;
  readonly text: string;
  readonly frame: number;
  readonly timebase: RationalTimebase;
  readonly timestampUs: number;
  readonly fractionalSeconds: number;
  readonly author: string;
  readonly savedAt: string;
}

export interface FrameIoConnector {
  getStatus(): ExternalConnectorRoleEvaluation;
  roundTripReviewComment(input: {
    readonly commentsEndpointUrl: string;
    readonly projectId: string;
    readonly assetId: string;
    readonly text: string;
    readonly frame: number;
    readonly timebase: RationalTimebase;
    readonly author?: string;
    readonly signal?: AbortSignal;
    readonly idempotencyKey?: string;
  }): Promise<{
    readonly ok: true;
    readonly comment: FrameIoProjectNote;
    readonly roundTripMatched: true;
    readonly redactedDiagnostics: readonly string[];
  }>;
  getReviewerAndComments(input: {
    readonly commentsEndpointUrl: string;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly ok: true;
    readonly reviewerVisibilityAllowed: true;
    readonly comments: readonly FrameIoProjectNote[];
    readonly redactedDiagnostics: readonly string[];
  }>;
  listLocalProjectNotes(assetId?: string): {
    readonly remoteConnectorRevoked: boolean;
    readonly reviewerVisibilityAllowed: boolean;
    readonly notes: readonly FrameIoProjectNote[];
  };
}

export function rationalFrameToMicroseconds(frame: number, timebase: RationalTimebase): number {
  if (!Number.isInteger(frame) || frame < 0) {
    throw new RangeError('Frame index must be a non-negative integer.');
  }
  if (
    !Number.isInteger(timebase.numerator) ||
    !Number.isInteger(timebase.denominator) ||
    timebase.numerator <= 0 ||
    timebase.denominator <= 0
  ) {
    throw new RangeError('Timebase numerator and denominator must be positive integers.');
  }
  const num = BigInt(frame) * 1_000_000n * BigInt(timebase.denominator);
  const den = BigInt(timebase.numerator);
  return Number((num + den / 2n) / den);
}

export function createFrameIoConnector(
  config?: ExternalConnectorConfig & { readonly localNotesStore?: FrameIoProjectNote[] },
): FrameIoConnector {
  const localNotes: FrameIoProjectNote[] = config?.localNotesStore ?? [];

  return {
    getStatus: () => evaluateExternalConnectorRole('frameio', config),

    async roundTripReviewComment(input) {
      const guard = requireConfiguredGuard('frameio', config);
      const timestampUs = rationalFrameToMicroseconds(input.frame, input.timebase);
      const fractionalSeconds =
        (input.frame * input.timebase.denominator) / input.timebase.numerator;

      const postRes = await guard.executeFetch({
        url: input.commentsEndpointUrl,
        method: 'POST',
        requiredScope: 'frameio.comments.write',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId: input.projectId,
          assetId: input.assetId,
          text: input.text,
          frame: input.frame,
          timebase: input.timebase,
          timestampUs,
          fractionalSeconds,
          author: input.author ?? 'Local Reviewer',
        }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
      });

      if (!postRes.ok) {
        throw new ConnectorConsentError(
          postRes.status === 401 || postRes.status === 403
            ? 'connector/access-denied'
            : 'connector/network-error',
          guard.redact(`Frame.io comment create failed (HTTP ${postRes.status}).`),
          'frameio',
          postRes.status,
        );
      }

      const created = asRecord(parseJsonSafe(postRes.bodyText)) ?? {};
      const commentId =
        typeof created.commentId === 'string'
          ? created.commentId
          : typeof created.id === 'string'
            ? created.id
            : `cmt-${input.assetId}-${input.frame}`;

      const getUrl = input.commentsEndpointUrl.includes('?')
        ? `${input.commentsEndpointUrl}&commentId=${encodeURIComponent(commentId)}`
        : `${input.commentsEndpointUrl}/${encodeURIComponent(commentId)}`;
      const readRes = await guard.executeFetch({
        url: getUrl,
        method: 'GET',
        requiredScope: 'frameio.comments.read',
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });

      if (!readRes.ok) {
        throw new ConnectorConsentError(
          readRes.status === 401 || readRes.status === 403
            ? 'connector/access-denied'
            : 'connector/network-error',
          guard.redact(`Frame.io comment read-back failed (HTTP ${readRes.status}).`),
          'frameio',
          readRes.status,
        );
      }

      const fetched = asRecord(parseJsonSafe(readRes.bodyText)) ?? {};
      const fetchedTb = asRecord(fetched.timebase);
      const roundTripMatched =
        fetched.text === input.text &&
        fetched.frame === input.frame &&
        fetched.timestampUs === timestampUs &&
        fetchedTb?.numerator === input.timebase.numerator &&
        fetchedTb?.denominator === input.timebase.denominator;

      if (!roundTripMatched) {
        throw new ConnectorConsentError(
          'connector/network-error',
          'Frame.io review comment round-trip lost exact rational frame/timebase fidelity.',
          'frameio',
        );
      }

      const note: FrameIoProjectNote = Object.freeze({
        commentId,
        projectId: input.projectId,
        assetId: input.assetId,
        text: input.text,
        frame: input.frame,
        timebase: { ...input.timebase },
        timestampUs,
        fractionalSeconds,
        author:
          typeof fetched.author === 'string' ? fetched.author : (input.author ?? 'Local Reviewer'),
        savedAt: typeof fetched.savedAt === 'string' ? fetched.savedAt : new Date().toISOString(),
      });
      localNotes.push(note);

      return {
        ok: true,
        comment: note,
        roundTripMatched: true,
        redactedDiagnostics: readRes.redactedDiagnostics,
      };
    },

    async getReviewerAndComments(input) {
      const guard = requireConfiguredGuard('frameio', config);
      const res = await guard.executeFetch({
        url: input.commentsEndpointUrl,
        method: 'GET',
        requiredScope: 'frameio.comments.read',
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      if (!res.ok) {
        throw new ConnectorConsentError(
          res.status === 401 || res.status === 403
            ? 'connector/access-denied'
            : 'connector/network-error',
          guard.redact(`Frame.io reviewer fetch failed (HTTP ${res.status}).`),
          'frameio',
          res.status,
        );
      }
      const parsed = asRecord(parseJsonSafe(res.bodyText));
      const rawComments = Array.isArray(parsed?.comments) ? parsed.comments : [];
      const comments: FrameIoProjectNote[] = [];
      for (const entry of rawComments) {
        const rec = asRecord(entry);
        const tb = asRecord(rec?.timebase);
        if (
          rec !== undefined &&
          typeof rec.commentId === 'string' &&
          typeof rec.text === 'string' &&
          typeof rec.frame === 'number' &&
          typeof tb?.numerator === 'number' &&
          typeof tb?.denominator === 'number'
        ) {
          comments.push({
            commentId: rec.commentId,
            projectId: typeof rec.projectId === 'string' ? rec.projectId : '',
            assetId: typeof rec.assetId === 'string' ? rec.assetId : '',
            text: rec.text,
            frame: rec.frame,
            timebase: { numerator: tb.numerator, denominator: tb.denominator },
            timestampUs:
              typeof rec.timestampUs === 'number'
                ? rec.timestampUs
                : rationalFrameToMicroseconds(rec.frame, {
                    numerator: tb.numerator,
                    denominator: tb.denominator,
                  }),
            fractionalSeconds: (rec.frame * tb.denominator) / tb.numerator,
            author: typeof rec.author === 'string' ? rec.author : 'Reviewer',
            savedAt: typeof rec.savedAt === 'string' ? rec.savedAt : '',
          });
        }
      }
      return {
        ok: true,
        reviewerVisibilityAllowed: true,
        comments,
        redactedDiagnostics: res.redactedDiagnostics,
      };
    },

    listLocalProjectNotes(assetId) {
      const revoked = config?.consentGuard?.isRevoked() ?? false;
      const configured = config?.consentGuard !== undefined;
      return {
        remoteConnectorRevoked: revoked,
        reviewerVisibilityAllowed: configured && !revoked,
        notes: Object.freeze(
          assetId === undefined
            ? [...localNotes]
            : localNotes.filter((note) => note.assetId === assetId),
        ),
      };
    },
  };
}

// ============================================================================
// OF-137: Vimeo Connector
// ============================================================================

export type VimeoAllowedPrivateVisibility = 'nobody' | 'password' | 'unlisted-private';

export interface VimeoOutboundDisclosure {
  readonly destinationHost: string;
  readonly endpointUrl: string;
  readonly exactFieldsLeavingProject: readonly string[];
  readonly bytesLeavingProject: number;
  readonly targetVisibilityAudience: string;
  readonly publicByDefault: false;
}

export interface VimeoConnector {
  getStatus(): ExternalConnectorRoleEvaluation;
  readMetadata(input: {
    readonly metadataEndpointUrl: string;
    readonly videoId: string;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly ok: true;
    readonly videoId: string;
    readonly title: string;
    readonly privacy: string;
    readonly owner: string;
    readonly durationSec: number;
    readonly sourceUrl?: string;
    readonly redactedDiagnostics: readonly string[];
  }>;
  buildPrivateUploadDisclosure(input: {
    readonly uploadEndpointUrl: string;
    readonly title: string;
    readonly description?: string;
    readonly bytes: Uint8Array;
    readonly privacy?: string;
    readonly password?: string;
    readonly privateUploadAuthorized?: boolean;
  }): VimeoOutboundDisclosure;
  uploadPrivateVideo(input: {
    readonly uploadEndpointUrl: string;
    readonly title: string;
    readonly description?: string;
    readonly bytes: Uint8Array;
    readonly privacy?: string;
    readonly password?: string;
    readonly privateUploadAuthorized?: boolean;
    readonly dryRun?: boolean;
    readonly signal?: AbortSignal;
    readonly idempotencyKey?: string;
  }): Promise<{
    readonly ok: true;
    readonly uploaded: boolean;
    readonly networkRequestsSent: number;
    readonly videoUri?: string;
    readonly privacy: VimeoAllowedPrivateVisibility;
    readonly outboundDisclosure: VimeoOutboundDisclosure;
    readonly redactedDiagnostics: readonly string[];
  }>;
}

const VIMEO_AUDIENCE_LABELS: Readonly<Record<VimeoAllowedPrivateVisibility, string>> = {
  nobody: 'owner-only (private: nobody)',
  password: 'password-protected recipients only',
  'unlisted-private': 'unlisted private link holders only',
};

function assertVimeoPrivateUploadPolicy(input: {
  readonly privacy?: string;
  readonly password?: string;
  readonly privateUploadAuthorized?: boolean;
}): VimeoAllowedPrivateVisibility {
  if (input.privateUploadAuthorized !== true) {
    throw new ConnectorConsentError(
      'connector/scope-denied',
      'Vimeo upload refused: express privateUploadAuthorized: true consent is required.',
      'vimeo',
    );
  }
  if (
    input.privacy !== 'nobody' &&
    input.privacy !== 'password' &&
    input.privacy !== 'unlisted-private'
  ) {
    throw new ConnectorConsentError(
      'connector/scope-denied',
      `Vimeo upload refused: privacy "${String(input.privacy)}" is forbidden; only private visibility ('nobody' | 'password' | 'unlisted-private') is allowed.`,
      'vimeo',
    );
  }
  if (
    input.privacy === 'password' &&
    (input.password === undefined || input.password.length === 0)
  ) {
    throw new ConnectorConsentError(
      'connector/scope-denied',
      'Vimeo password-protected upload requires a non-empty password.',
      'vimeo',
    );
  }
  return input.privacy;
}

export function createVimeoConnector(config?: ExternalConnectorConfig): VimeoConnector {
  const buildDisclosure = (input: {
    readonly uploadEndpointUrl: string;
    readonly title: string;
    readonly description?: string;
    readonly bytes: Uint8Array;
    readonly privacy?: string;
    readonly password?: string;
    readonly privateUploadAuthorized?: boolean;
  }): {
    readonly guard: ConnectorConsentGuard;
    readonly privacy: VimeoAllowedPrivateVisibility;
    readonly payloadJson: string;
    readonly disclosure: VimeoOutboundDisclosure;
  } => {
    const guard = requireConfiguredGuard('vimeo', config);
    const privacy = assertVimeoPrivateUploadPolicy(input);
    const decision = guard.assertAuthorized(input.uploadEndpointUrl, 'vimeo.video.private-upload');

    const payloadFields: Record<string, unknown> = {
      name: input.title,
      ...(input.description === undefined ? {} : { description: input.description }),
      privacy: { view: privacy },
      ...(privacy === 'password' ? { password: input.password } : {}),
      mediaBytesLength: input.bytes.byteLength,
    };
    const exactFieldsLeavingProject = [
      'bytes',
      ...Object.keys(payloadFields).filter((key) => key !== 'mediaBytesLength'),
    ].sort();
    const payloadJson = JSON.stringify(payloadFields);
    const bytesLeavingProject =
      new TextEncoder().encode(payloadJson).byteLength + input.bytes.byteLength;

    return {
      guard,
      privacy,
      payloadJson,
      disclosure: Object.freeze({
        destinationHost: decision.host,
        endpointUrl: guard.redact(decision.normalizedUrl),
        exactFieldsLeavingProject: Object.freeze(exactFieldsLeavingProject),
        bytesLeavingProject,
        targetVisibilityAudience: VIMEO_AUDIENCE_LABELS[privacy],
        publicByDefault: false,
      }),
    };
  };

  return {
    getStatus: () => evaluateExternalConnectorRole('vimeo', config),

    async readMetadata(input) {
      const guard = requireConfiguredGuard('vimeo', config);
      const res = await guard.executeFetch({
        url: input.metadataEndpointUrl,
        method: 'GET',
        requiredScope: 'vimeo.metadata.read',
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      if (!res.ok) {
        throw new ConnectorConsentError(
          res.status === 401 || res.status === 403
            ? 'connector/access-denied'
            : 'connector/network-error',
          guard.redact(`Vimeo metadata fetch failed (HTTP ${res.status}).`),
          'vimeo',
          res.status,
        );
      }
      const parsed = asRecord(parseJsonSafe(res.bodyText)) ?? {};
      return {
        ok: true,
        videoId: typeof parsed.videoId === 'string' ? parsed.videoId : input.videoId,
        title: typeof parsed.title === 'string' ? parsed.title : input.videoId,
        privacy: typeof parsed.privacy === 'string' ? parsed.privacy : 'nobody',
        owner: typeof parsed.owner === 'string' ? parsed.owner : 'owner',
        durationSec: typeof parsed.durationSec === 'number' ? parsed.durationSec : 0,
        ...(typeof parsed.sourceUrl === 'string' ? { sourceUrl: parsed.sourceUrl } : {}),
        redactedDiagnostics: res.redactedDiagnostics,
      };
    },

    buildPrivateUploadDisclosure(input) {
      return buildDisclosure(input).disclosure;
    },

    async uploadPrivateVideo(input) {
      const { guard, privacy, payloadJson, disclosure } = buildDisclosure(input);
      const extraSecrets =
        input.password !== undefined && input.password.length > 0 ? [input.password] : [];
      const scrub = (text: string) => guard.redact(redactConnectorText(text, extraSecrets));
      if (input.dryRun === true) {
        return {
          ok: true,
          uploaded: false,
          networkRequestsSent: 0,
          privacy,
          outboundDisclosure: disclosure,
          redactedDiagnostics: Object.freeze([
            scrub(`dry-run vimeo private upload to ${disclosure.destinationHost} (${privacy})`),
          ]),
        };
      }
      const res = await guard.executeFetch({
        url: input.uploadEndpointUrl,
        method: 'POST',
        requiredScope: 'vimeo.video.private-upload',
        headers: {
          'content-type': 'application/json',
          'x-vimeo-outbound-bytes': String(disclosure.bytesLeavingProject),
        },
        body: payloadJson,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
      });
      if (!res.ok) {
        throw new ConnectorConsentError(
          res.status === 401 || res.status === 403
            ? 'connector/access-denied'
            : 'connector/network-error',
          scrub(`Vimeo private upload failed (HTTP ${res.status}).`),
          'vimeo',
          res.status,
        );
      }
      const parsed = asRecord(parseJsonSafe(res.bodyText)) ?? {};
      return {
        ok: true,
        uploaded: true,
        networkRequestsSent: res.attempts,
        ...(typeof parsed.uri === 'string' ? { videoUri: parsed.uri } : {}),
        privacy,
        outboundDisclosure: disclosure,
        redactedDiagnostics: res.redactedDiagnostics.map(scrub),
      };
    },
  };
}

// ============================================================================
// OF-139: Notion Connector
// ============================================================================

export interface NotionConnector {
  getStatus(): ExternalConnectorRoleEvaluation;
  readSharedBrief(input: {
    readonly pageEndpointUrl: string;
    readonly pageId: string;
    readonly sharedPageIds?: readonly string[];
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly ok: true;
    readonly pageId: string;
    readonly title: string;
    readonly contentMarkdown: string;
    readonly canonicalSourceUrl: string;
    readonly updatedAt: string;
    readonly retrievedAt: string;
    readonly provenance: {
      readonly connectorId: 'notion';
      readonly pageId: string;
      readonly canonicalSourceUrl: string;
      readonly updatedAt: string;
    };
    readonly redactedDiagnostics: readonly string[];
  }>;
}

export function createNotionConnector(config?: ExternalConnectorConfig): NotionConnector {
  return {
    getStatus: () => evaluateExternalConnectorRole('notion', config),

    async readSharedBrief(input) {
      const guard = requireConfiguredGuard('notion', config);
      if (input.sharedPageIds !== undefined && !input.sharedPageIds.includes(input.pageId)) {
        throw new ConnectorConsentError(
          'connector/access-denied',
          `Notion page "${input.pageId}" is not explicitly shared with this project.`,
          'notion',
          403,
        );
      }

      const res = await guard.executeFetch({
        url: input.pageEndpointUrl,
        method: 'GET',
        requiredScope: 'notion.pages.read',
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });

      if (res.status === 401 || res.status === 403 || res.status === 404) {
        throw new ConnectorConsentError(
          'connector/access-denied',
          guard.redact(
            `Notion refused access to unshared page "${input.pageId}" (HTTP ${res.status}).`,
          ),
          'notion',
          403,
        );
      }
      if (!res.ok) {
        throw new ConnectorConsentError(
          'connector/network-error',
          guard.redact(`Notion brief fetch failed (HTTP ${res.status}).`),
          'notion',
          res.status,
        );
      }

      const parsed = asRecord(parseJsonSafe(res.bodyText));
      if (parsed === undefined) {
        throw new ConnectorConsentError(
          'connector/network-error',
          'Invalid Notion JSON payload.',
          'notion',
        );
      }
      const canonicalSourceUrl =
        typeof parsed.url === 'string'
          ? parsed.url
          : typeof parsed.canonicalSourceUrl === 'string'
            ? parsed.canonicalSourceUrl
            : '';
      const updatedAt =
        typeof parsed.last_edited_time === 'string'
          ? parsed.last_edited_time
          : typeof parsed.updatedAt === 'string'
            ? parsed.updatedAt
            : '';
      if (canonicalSourceUrl.length === 0 || updatedAt.length === 0) {
        throw new ConnectorConsentError(
          'connector/network-error',
          'Notion brief response missing required canonical source URL or updatedAt provenance.',
          'notion',
        );
      }

      const pageId = typeof parsed.id === 'string' ? parsed.id : input.pageId;
      return {
        ok: true,
        pageId,
        title: typeof parsed.title === 'string' ? parsed.title : pageId,
        contentMarkdown: typeof parsed.contentMarkdown === 'string' ? parsed.contentMarkdown : '',
        canonicalSourceUrl,
        updatedAt,
        retrievedAt: new Date().toISOString(),
        provenance: {
          connectorId: 'notion',
          pageId,
          canonicalSourceUrl,
          updatedAt,
        },
        redactedDiagnostics: res.redactedDiagnostics,
      };
    },
  };
}
