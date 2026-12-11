/**
 * Browser-safe principal-isolated capability sandbox, URL allowlist, and
 * fault-isolating contribution registry (OF-113, OF-114).
 */

import type { PluginManifestV1, PluginPermission } from './manifest.js';

export type SandboxDenialCode =
  | 'plugin/safe-mode'
  | 'plugin/not-registered'
  | 'plugin/disabled'
  | 'plugin/safe-disabled'
  | 'plugin/capability-undeclared'
  | 'plugin/capability-denied'
  | 'plugin/capability-revoked'
  | 'plugin/principal-isolation-violation'
  | 'plugin/contribution-collision'
  | 'plugin/contribution-missing'
  | 'plugin/network-denied'
  | 'plugin/fs-escape-denied'
  | 'plugin/execution-fault'
  | 'plugin/execution-timeout';

export class PluginCapabilityDeniedError extends Error {
  constructor(
    readonly code: SandboxDenialCode,
    message: string,
    readonly principalId: string,
    readonly capability?: PluginPermission | string,
  ) {
    super(message);
    this.name = 'PluginCapabilityDeniedError';
  }
}

export interface PluginFaultRecord {
  readonly code:
    'plugin/execution-fault' | 'plugin/execution-timeout' | 'plugin/dependency-failure';
  readonly stage: string;
  readonly message: string;
  readonly timestamp: string;
}

export interface PluginContributionFallback {
  readonly ok: false;
  readonly fallback: true;
  readonly reasonCode: SandboxDenialCode;
  readonly pluginId?: string;
  readonly accessibleRole: 'status' | 'alert';
  readonly fallbackTitle: string;
  readonly fallbackMessage: string;
}

export type ContributionMountResult<T> =
  | {
      readonly ok: true;
      readonly pluginId: string;
      readonly principalId: string;
      readonly output: T;
    }
  | PluginContributionFallback;

export interface PrincipalRecord {
  readonly principalId: string;
  readonly manifest: PluginManifestV1;
  readonly enabled: boolean;
  readonly safeDisabled: boolean;
  readonly grantedCapabilities: ReadonlySet<PluginPermission>;
  readonly revokedCapabilities: ReadonlySet<PluginPermission>;
  readonly allowedOrigins: ReadonlySet<string>;
  readonly lastFault?: PluginFaultRecord;
}

export interface RegisteredContribution<THandler> {
  readonly id: string;
  readonly pluginId: string;
  readonly principalId: string;
  readonly handler: THandler;
}

export interface SandboxNetworkDecision {
  readonly allowed: boolean;
  readonly origin?: string;
  readonly reasonCode?: SandboxDenialCode;
  readonly reason?: string;
}

export interface ScopedPluginCapabilityHandle {
  readonly principalId: string;
  readonly pluginId: string;
  hasCapability(capability: PluginPermission): boolean;
  requireCapability(capability: PluginPermission): void;
  checkNetworkUrl(rawUrl: string): SandboxNetworkDecision;
  readState<T = unknown>(key: string): T | undefined;
  writeState(key: string, value: unknown): void;
  deleteState(key: string): boolean;
  listStateKeys(): readonly string[];
}

export function principalIdForPlugin(pluginId: string): string {
  return `principal:${pluginId}`;
}

const METADATA_HOSTNAMES = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.azure.internal',
  '100.100.100.200',
]);

function isForbiddenIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local / cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  return false;
}

function parseIpv4Quad(hostname: string): [number, number, number, number] | undefined {
  const parts = hostname.split('.');
  if (parts.length !== 4) return undefined;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const n = Number(part);
    if (n < 0 || n > 255) return undefined;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isForbiddenHost(hostname: string): boolean {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (METADATA_HOSTNAMES.has(bare)) return true;
  if (bare === '::' || bare.startsWith('fc') || bare.startsWith('fd') || bare.startsWith('fe80:')) {
    return true;
  }
  if (bare.startsWith('::ffff:')) {
    const mapped = bare.slice('::ffff:'.length);
    const quad = parseIpv4Quad(mapped);
    if (quad !== undefined && isForbiddenIpv4(quad)) return true;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch !== null) {
      const hi = parseInt(hexMatch[1]!, 16);
      const lo = parseInt(hexMatch[2]!, 16);
      const octets: [number, number, number, number] = [
        (hi >> 8) & 0xff,
        hi & 0xff,
        (lo >> 8) & 0xff,
        lo & 0xff,
      ];
      if (isForbiddenIpv4(octets)) return true;
    }
  }
  const quad = parseIpv4Quad(bare);
  if (quad !== undefined && isForbiddenIpv4(quad)) return true;
  return false;
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/**
 * Validates outbound plugin URLs strictly against explicit allowed origins while
 * refusing credentialed URLs, `file:`, arbitrary HTTP, and private/metadata IPs.
 */
export function validateSandboxNetworkUrl(
  rawUrl: string,
  allowedOrigins: ReadonlySet<string>,
): SandboxNetworkDecision {
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    rawUrl.length > 2048 ||
    hasAsciiControlChar(rawUrl)
  ) {
    return { allowed: false, reasonCode: 'plugin/network-denied', reason: 'Malformed URL input.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      allowed: false,
      reasonCode: 'plugin/network-denied',
      reason: 'URL could not be parsed.',
    };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return {
      allowed: false,
      reasonCode: 'plugin/network-denied',
      reason: 'Credentialed URLs are forbidden in plugin sandbox.',
    };
  }
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '[::1]');
  if (!isHttps && !isLoopbackHttp) {
    return {
      allowed: false,
      reasonCode: 'plugin/network-denied',
      reason: `Protocol "${parsed.protocol}" is denied by plugin sandbox.`,
    };
  }
  if (isForbiddenHost(parsed.hostname)) {
    return {
      allowed: false,
      reasonCode: 'plugin/network-denied',
      reason: `Destination host "${parsed.hostname}" is a forbidden metadata/private address.`,
    };
  }
  if (!allowedOrigins.has(parsed.origin)) {
    return {
      allowed: false,
      origin: parsed.origin,
      reasonCode: 'plugin/network-denied',
      reason: `Origin "${parsed.origin}" is not in this principal's explicit allowlist.`,
    };
  }
  return { allowed: true, origin: parsed.origin };
}

interface InternalPrincipalState {
  readonly principalId: string;
  readonly manifest: PluginManifestV1;
  enabled: boolean;
  safeDisabled: boolean;
  readonly grantedCapabilities: Set<PluginPermission>;
  readonly revokedCapabilities: Set<PluginPermission>;
  readonly allowedOrigins: Set<string>;
  readonly storage: Map<string, unknown>;
  lastFault?: PluginFaultRecord;
}

export class PluginPrincipalSandboxHost {
  #safeMode = false;
  readonly #principals = new Map<string, InternalPrincipalState>();
  readonly #commands = new Map<
    string,
    RegisteredContribution<(payload?: unknown) => unknown | Promise<unknown>>
  >();
  readonly #workbenches = new Map<string, RegisteredContribution<() => unknown>>();
  readonly #elements = new Map<string, RegisteredContribution<(props?: unknown) => unknown>>();
  readonly #scripts = new Map<string, RegisteredContribution<() => unknown | Promise<unknown>>>();

  constructor(options: { readonly safeMode?: boolean } = {}) {
    this.#safeMode = options.safeMode === true;
  }

  isSafeMode(): boolean {
    return this.#safeMode;
  }

  setSafeMode(safeMode: boolean): void {
    this.#safeMode = safeMode;
    if (safeMode) {
      for (const state of this.#principals.values()) {
        state.enabled = false;
      }
    }
  }

  registerPrincipal(
    manifest: PluginManifestV1,
    options: {
      readonly initialGrants?: Iterable<PluginPermission>;
      readonly allowedOrigins?: Iterable<string>;
      readonly enabled?: boolean;
    } = {},
  ): PrincipalRecord {
    const principalId = principalIdForPlugin(manifest.id);
    if (this.#principals.has(principalId)) {
      throw new PluginCapabilityDeniedError(
        'plugin/contribution-collision',
        `Principal "${principalId}" is already registered.`,
        principalId,
      );
    }
    const declared = new Set(manifest.permissions);
    const grantedCapabilities = new Set<PluginPermission>();
    for (const permission of options.initialGrants ?? []) {
      if (!declared.has(permission)) {
        throw new PluginCapabilityDeniedError(
          'plugin/capability-undeclared',
          `Cannot grant undeclared capability "${permission}" to "${manifest.id}".`,
          principalId,
          permission,
        );
      }
      grantedCapabilities.add(permission);
    }
    const allowedOrigins = new Set<string>();
    for (const origin of [...(manifest.allowedOrigins ?? []), ...(options.allowedOrigins ?? [])]) {
      allowedOrigins.add(origin);
    }
    for (const permission of declared) {
      if (permission.startsWith('network.connect:')) {
        allowedOrigins.add(permission.slice('network.connect:'.length));
      }
    }
    const entry: InternalPrincipalState = {
      principalId,
      manifest,
      enabled: options.enabled === true && !this.#safeMode,
      safeDisabled: false,
      grantedCapabilities,
      revokedCapabilities: new Set(),
      allowedOrigins,
      storage: new Map(),
    };
    this.#principals.set(principalId, entry);
    return toPrincipalRecord(entry);
  }

  unregisterPrincipal(pluginId: string): boolean {
    const principalId = principalIdForPlugin(pluginId);
    const removed = this.#principals.delete(principalId);
    if (!removed) return false;
    for (const [id, entry] of this.#commands) {
      if (entry.principalId === principalId) this.#commands.delete(id);
    }
    for (const [id, entry] of this.#workbenches) {
      if (entry.principalId === principalId) this.#workbenches.delete(id);
    }
    for (const [id, entry] of this.#elements) {
      if (entry.principalId === principalId) this.#elements.delete(id);
    }
    for (const [id, entry] of this.#scripts) {
      if (entry.principalId === principalId) this.#scripts.delete(id);
    }
    return true;
  }

  getPrincipal(pluginId: string): PrincipalRecord | undefined {
    const state = this.#principals.get(principalIdForPlugin(pluginId));
    return state === undefined ? undefined : toPrincipalRecord(state);
  }

  listPrincipals(): readonly PrincipalRecord[] {
    return [...this.#principals.values()].map(toPrincipalRecord);
  }

  setEnabled(pluginId: string, enabled: boolean): void {
    const state = this.#requireState(principalIdForPlugin(pluginId));
    if (enabled && this.#safeMode) {
      throw new PluginCapabilityDeniedError(
        'plugin/safe-mode',
        `Cannot enable "${pluginId}" while Safe Mode is active.`,
        state.principalId,
      );
    }
    if (enabled && state.safeDisabled) {
      throw new PluginCapabilityDeniedError(
        'plugin/safe-disabled',
        `Plugin "${pluginId}" is safe-disabled due to a prior fault and must be recovered first.`,
        state.principalId,
      );
    }
    state.enabled = enabled;
  }

  grantCapability(pluginId: string, capability: PluginPermission): void {
    const state = this.#requireState(principalIdForPlugin(pluginId));
    if (!state.manifest.permissions.includes(capability)) {
      throw new PluginCapabilityDeniedError(
        'plugin/capability-undeclared',
        `Capability "${capability}" is not declared in "${pluginId}" manifest.`,
        state.principalId,
        capability,
      );
    }
    state.grantedCapabilities.add(capability);
    state.revokedCapabilities.delete(capability);
  }

  revokeCapability(pluginId: string, capability: PluginPermission): void {
    const state = this.#requireState(principalIdForPlugin(pluginId));
    state.grantedCapabilities.delete(capability);
    state.revokedCapabilities.add(capability);
  }

  revokeAllCapabilities(pluginId: string): void {
    const state = this.#requireState(principalIdForPlugin(pluginId));
    for (const cap of [...state.grantedCapabilities]) {
      state.revokedCapabilities.add(cap);
    }
    state.grantedCapabilities.clear();
  }

  markSafeDisabled(pluginId: string, fault: PluginFaultRecord): void {
    const state = this.#requireState(principalIdForPlugin(pluginId));
    state.enabled = false;
    state.safeDisabled = true;
    state.lastFault = fault;
  }

  recoverFromSafeMode(pluginId: string): void {
    const state = this.#requireState(principalIdForPlugin(pluginId));
    state.safeDisabled = false;
    delete state.lastFault;
  }

  hasCapability(principalId: string, capability: PluginPermission): boolean {
    const state = this.#principals.get(principalId);
    if (state === undefined || this.#safeMode || !state.enabled || state.safeDisabled) {
      return false;
    }
    return (
      state.manifest.permissions.includes(capability) && state.grantedCapabilities.has(capability)
    );
  }

  requireCapability(principalId: string, capability: PluginPermission): void {
    const state = this.#requireState(principalId);
    if (this.#safeMode) {
      throw new PluginCapabilityDeniedError(
        'plugin/safe-mode',
        `Safe Mode blocks capability "${capability}" for "${state.manifest.id}".`,
        principalId,
        capability,
      );
    }
    if (state.safeDisabled) {
      throw new PluginCapabilityDeniedError(
        'plugin/safe-disabled',
        `Plugin "${state.manifest.id}" is safe-disabled.`,
        principalId,
        capability,
      );
    }
    if (!state.enabled) {
      throw new PluginCapabilityDeniedError(
        'plugin/disabled',
        `Plugin "${state.manifest.id}" is disabled.`,
        principalId,
        capability,
      );
    }
    if (!state.manifest.permissions.includes(capability)) {
      throw new PluginCapabilityDeniedError(
        'plugin/capability-undeclared',
        `Capability "${capability}" is undeclared by "${state.manifest.id}".`,
        principalId,
        capability,
      );
    }
    if (!state.grantedCapabilities.has(capability)) {
      const code: SandboxDenialCode = state.revokedCapabilities.has(capability)
        ? 'plugin/capability-revoked'
        : 'plugin/capability-denied';
      throw new PluginCapabilityDeniedError(
        code,
        code === 'plugin/capability-revoked'
          ? `Capability "${capability}" was revoked for "${state.manifest.id}".`
          : `Capability "${capability}" is not granted to "${state.manifest.id}".`,
        principalId,
        capability,
      );
    }
  }

  checkNetworkUrl(principalId: string, rawUrl: string): SandboxNetworkDecision {
    const state = this.#principals.get(principalId);
    if (state === undefined) {
      return {
        allowed: false,
        reasonCode: 'plugin/not-registered',
        reason: `Unknown principal "${principalId}".`,
      };
    }
    try {
      this.requireCapability(principalId, 'network.allowlist');
    } catch (error) {
      // Also allow explicit per-origin `network.connect:<origin>` if declared and granted,
      // while preserving `plugin/capability-revoked` from `network.allowlist` if revoked.
      let parsedOrigin: string | undefined;
      try {
        parsedOrigin = new URL(rawUrl).origin;
      } catch {
        parsedOrigin = undefined;
      }
      const scopedPerm =
        parsedOrigin !== undefined
          ? (`network.connect:${parsedOrigin}` as PluginPermission)
          : undefined;
      const scopedDeclared =
        scopedPerm !== undefined && state.manifest.permissions.includes(scopedPerm);
      if (!scopedDeclared) {
        return {
          allowed: false,
          reasonCode:
            error instanceof PluginCapabilityDeniedError ? error.code : 'plugin/network-denied',
          reason: error instanceof Error ? error.message : String(error),
        };
      }
      try {
        this.requireCapability(principalId, scopedPerm);
      } catch (scopedError) {
        const allowlistRevoked =
          error instanceof PluginCapabilityDeniedError &&
          error.code === 'plugin/capability-revoked';
        return {
          allowed: false,
          reasonCode: allowlistRevoked
            ? 'plugin/capability-revoked'
            : scopedError instanceof PluginCapabilityDeniedError
              ? scopedError.code
              : 'plugin/network-denied',
          reason: scopedError instanceof Error ? scopedError.message : String(scopedError),
        };
      }
    }
    return validateSandboxNetworkUrl(rawUrl, state.allowedOrigins);
  }

  readPrincipalState<T = unknown>(
    callerPrincipalId: string,
    targetPrincipalId: string,
    key: string,
  ): T | undefined {
    this.#assertPrincipalOwner(callerPrincipalId, targetPrincipalId);
    const state = this.#requireState(targetPrincipalId);
    if (!state.storage.has(key)) return undefined;
    return structuredClone(state.storage.get(key)) as T;
  }

  writePrincipalState(
    callerPrincipalId: string,
    targetPrincipalId: string,
    key: string,
    value: unknown,
  ): void {
    this.#assertPrincipalOwner(callerPrincipalId, targetPrincipalId);
    const state = this.#requireState(targetPrincipalId);
    if (!state.enabled || this.#safeMode || state.safeDisabled) {
      throw new PluginCapabilityDeniedError(
        this.#safeMode
          ? 'plugin/safe-mode'
          : state.safeDisabled
            ? 'plugin/safe-disabled'
            : 'plugin/disabled',
        `Principal "${targetPrincipalId}" cannot mutate isolated storage while inactive.`,
        targetPrincipalId,
      );
    }
    state.storage.set(key, structuredClone(value));
  }

  deletePrincipalState(callerPrincipalId: string, targetPrincipalId: string, key: string): boolean {
    this.#assertPrincipalOwner(callerPrincipalId, targetPrincipalId);
    const state = this.#requireState(targetPrincipalId);
    return state.storage.delete(key);
  }

  listPrincipalStateKeys(callerPrincipalId: string, targetPrincipalId: string): readonly string[] {
    this.#assertPrincipalOwner(callerPrincipalId, targetPrincipalId);
    const state = this.#requireState(targetPrincipalId);
    return [...state.storage.keys()].sort();
  }

  registerCommand(
    pluginId: string,
    commandId: string,
    handler: (payload?: unknown) => unknown | Promise<unknown>,
  ): void {
    const principalId = principalIdForPlugin(pluginId);
    this.requireCapability(principalId, 'cli.command');
    const existing = this.#commands.get(commandId);
    if (existing !== undefined && existing.principalId !== principalId) {
      throw new PluginCapabilityDeniedError(
        'plugin/contribution-collision',
        `Command "${commandId}" is already owned by "${existing.pluginId}".`,
        principalId,
        'cli.command',
      );
    }
    this.#assertNotReservedByOtherPrincipal(principalId, 'commands', commandId, 'cli.command');
    this.#commands.set(commandId, { id: commandId, pluginId, principalId, handler });
  }

  registerWorkbench(pluginId: string, workbenchId: string, handler: () => unknown): void {
    const principalId = principalIdForPlugin(pluginId);
    this.requireCapability(principalId, 'ui.workbench');
    const existing = this.#workbenches.get(workbenchId);
    if (existing !== undefined && existing.principalId !== principalId) {
      throw new PluginCapabilityDeniedError(
        'plugin/contribution-collision',
        `Workbench "${workbenchId}" is already owned by "${existing.pluginId}".`,
        principalId,
        'ui.workbench',
      );
    }
    this.#assertNotReservedByOtherPrincipal(
      principalId,
      'workbenches',
      workbenchId,
      'ui.workbench',
    );
    this.#workbenches.set(workbenchId, { id: workbenchId, pluginId, principalId, handler });
  }

  registerCustomElement(
    pluginId: string,
    tagName: string,
    handler: (props?: unknown) => unknown,
  ): void {
    const principalId = principalIdForPlugin(pluginId);
    this.requireCapability(principalId, 'ui.element');
    const existing = this.#elements.get(tagName);
    if (existing !== undefined && existing.principalId !== principalId) {
      throw new PluginCapabilityDeniedError(
        'plugin/contribution-collision',
        `Custom element "${tagName}" is already owned by "${existing.pluginId}".`,
        principalId,
        'ui.element',
      );
    }
    this.#assertNotReservedByOtherPrincipal(principalId, 'customElements', tagName, 'ui.element');
    this.#elements.set(tagName, { id: tagName, pluginId, principalId, handler });
  }

  registerScript(
    pluginId: string,
    scriptPath: string,
    handler: () => unknown | Promise<unknown>,
  ): void {
    const principalId = principalIdForPlugin(pluginId);
    const state = this.#requireState(principalId);
    if (!state.enabled || this.#safeMode || state.safeDisabled) {
      throw new PluginCapabilityDeniedError(
        'plugin/disabled',
        `Cannot register script for inactive plugin "${pluginId}".`,
        principalId,
      );
    }
    const existing = this.#scripts.get(scriptPath);
    if (existing !== undefined && existing.principalId !== principalId) {
      throw new PluginCapabilityDeniedError(
        'plugin/contribution-collision',
        `Script "${scriptPath}" is already owned by "${existing.pluginId}".`,
        principalId,
      );
    }
    this.#scripts.set(scriptPath, { id: scriptPath, pluginId, principalId, handler });
  }

  discoverActiveContributions(): {
    readonly workbenches: readonly {
      readonly id: string;
      readonly pluginId: string;
      readonly principalId: string;
    }[];
    readonly customElements: readonly {
      readonly id: string;
      readonly pluginId: string;
      readonly principalId: string;
    }[];
    readonly commands: readonly {
      readonly id: string;
      readonly pluginId: string;
      readonly principalId: string;
    }[];
    readonly scripts: readonly {
      readonly id: string;
      readonly pluginId: string;
      readonly principalId: string;
    }[];
  } {
    const active = <T>(
      map: Map<string, RegisteredContribution<T>>,
      capability?: PluginPermission,
    ) =>
      [...map.values()]
        .filter((item) => {
          const state = this.#principals.get(item.principalId);
          if (state === undefined || this.#safeMode || !state.enabled || state.safeDisabled) {
            return false;
          }
          return capability === undefined || this.hasCapability(item.principalId, capability);
        })
        .map(({ id, pluginId, principalId }) => ({ id, pluginId, principalId }));

    return {
      workbenches: active(this.#workbenches, 'ui.workbench'),
      customElements: active(this.#elements, 'ui.element'),
      commands: active(this.#commands, 'cli.command'),
      scripts: active(this.#scripts),
    };
  }

  async invokeCommand(
    commandId: string,
    payload?: unknown,
    options: { readonly callerPrincipalId?: string; readonly timeoutMs?: number } = {},
  ): Promise<unknown> {
    const entry = this.#commands.get(commandId);
    if (entry === undefined) {
      throw new PluginCapabilityDeniedError(
        'plugin/contribution-missing',
        `Command "${commandId}" is not registered.`,
        options.callerPrincipalId ?? 'host',
        'cli.command',
      );
    }
    if (
      options.callerPrincipalId !== undefined &&
      options.callerPrincipalId !== entry.principalId
    ) {
      throw new PluginCapabilityDeniedError(
        'plugin/principal-isolation-violation',
        `Principal "${options.callerPrincipalId}" cannot invoke command "${commandId}" owned by "${entry.principalId}".`,
        options.callerPrincipalId,
        'cli.command',
      );
    }
    this.requireCapability(entry.principalId, 'cli.command');
    return this.#runWithFaultIsolation(
      entry.pluginId,
      `command:${commandId}`,
      options.timeoutMs,
      () => entry.handler(payload),
    );
  }

  mountWorkbench<T = unknown>(workbenchId: string): ContributionMountResult<T> {
    const entry = this.#workbenches.get(workbenchId);
    if (entry === undefined) {
      return {
        ok: false,
        fallback: true,
        reasonCode: 'plugin/contribution-missing',
        accessibleRole: 'status',
        fallbackTitle: `Workbench unavailable (${workbenchId})`,
        fallbackMessage: `Workbench "${workbenchId}" is absent or its plugin is uninstalled. Built-in JOY workbenches remain active.`,
      };
    }
    try {
      this.requireCapability(entry.principalId, 'ui.workbench');
      const output = entry.handler() as T;
      return {
        ok: true,
        pluginId: entry.pluginId,
        principalId: entry.principalId,
        output,
      };
    } catch (error) {
      if (error instanceof PluginCapabilityDeniedError) {
        return {
          ok: false,
          fallback: true,
          reasonCode: error.code,
          pluginId: entry.pluginId,
          accessibleRole: error.code === 'plugin/safe-disabled' ? 'alert' : 'status',
          fallbackTitle: `Workbench "${workbenchId}" unavailable`,
          fallbackMessage: error.message,
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      this.markSafeDisabled(entry.pluginId, {
        code: 'plugin/execution-fault',
        stage: `workbench:${workbenchId}`,
        message,
        timestamp: new Date().toISOString(),
      });
      return {
        ok: false,
        fallback: true,
        reasonCode: 'plugin/execution-fault',
        pluginId: entry.pluginId,
        accessibleRole: 'alert',
        fallbackTitle: `Workbench "${workbenchId}" safely disabled`,
        fallbackMessage: `Plugin "${entry.pluginId}" crashed (${message}) and was safely disabled.`,
      };
    }
  }

  renderCustomElement<T = unknown>(tagName: string, props?: unknown): ContributionMountResult<T> {
    const entry = this.#elements.get(tagName);
    if (entry === undefined) {
      return {
        ok: false,
        fallback: true,
        reasonCode: 'plugin/contribution-missing',
        accessibleRole: 'status',
        fallbackTitle: `Custom element unavailable (${tagName})`,
        fallbackMessage: `Custom element "${tagName}" is not registered; showing accessible fallback.`,
      };
    }
    try {
      this.requireCapability(entry.principalId, 'ui.element');
      const output = entry.handler(props) as T;
      return {
        ok: true,
        pluginId: entry.pluginId,
        principalId: entry.principalId,
        output,
      };
    } catch (error) {
      if (error instanceof PluginCapabilityDeniedError) {
        return {
          ok: false,
          fallback: true,
          reasonCode: error.code,
          pluginId: entry.pluginId,
          accessibleRole: error.code === 'plugin/safe-disabled' ? 'alert' : 'status',
          fallbackTitle: `Element "${tagName}" unavailable`,
          fallbackMessage: error.message,
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      this.markSafeDisabled(entry.pluginId, {
        code: 'plugin/execution-fault',
        stage: `element:${tagName}`,
        message,
        timestamp: new Date().toISOString(),
      });
      return {
        ok: false,
        fallback: true,
        reasonCode: 'plugin/execution-fault',
        pluginId: entry.pluginId,
        accessibleRole: 'alert',
        fallbackTitle: `Element "${tagName}" safely disabled`,
        fallbackMessage: `Plugin "${entry.pluginId}" threw "${message}" and was isolated in Safe Mode.`,
      };
    }
  }

  createCapabilityHandle(pluginId: string): ScopedPluginCapabilityHandle {
    const principalId = principalIdForPlugin(pluginId);
    const state = this.#requireState(principalId);
    return Object.freeze({
      principalId,
      pluginId: state.manifest.id,
      hasCapability: (capability: PluginPermission) => this.hasCapability(principalId, capability),
      requireCapability: (capability: PluginPermission) =>
        this.requireCapability(principalId, capability),
      checkNetworkUrl: (rawUrl: string) => this.checkNetworkUrl(principalId, rawUrl),
      readState: <T = unknown>(key: string) =>
        this.readPrincipalState<T>(principalId, principalId, key),
      writeState: (key: string, value: unknown) =>
        this.writePrincipalState(principalId, principalId, key, value),
      deleteState: (key: string) => this.deletePrincipalState(principalId, principalId, key),
      listStateKeys: () => this.listPrincipalStateKeys(principalId, principalId),
    });
  }

  async #runWithFaultIsolation<T>(
    pluginId: string,
    stage: string,
    timeoutMs: number | undefined,
    task: () => T | Promise<T>,
  ): Promise<T> {
    try {
      const resultPromise = Promise.resolve().then(task);
      if (timeoutMs === undefined || timeoutMs <= 0) {
        return await resultPromise;
      }
      return await new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new PluginCapabilityDeniedError(
              'plugin/execution-timeout',
              `Plugin "${pluginId}" timed out after ${timeoutMs}ms at ${stage}.`,
              principalIdForPlugin(pluginId),
            ),
          );
        }, timeoutMs);
        resultPromise.then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          },
        );
      });
    } catch (error) {
      const isTimeout =
        error instanceof PluginCapabilityDeniedError && error.code === 'plugin/execution-timeout';
      const message = error instanceof Error ? error.message : String(error);
      this.markSafeDisabled(pluginId, {
        code: isTimeout ? 'plugin/execution-timeout' : 'plugin/execution-fault',
        stage,
        message,
        timestamp: new Date().toISOString(),
      });
      if (error instanceof PluginCapabilityDeniedError) throw error;
      throw new PluginCapabilityDeniedError(
        'plugin/execution-fault',
        `Plugin "${pluginId}" failed at ${stage} and was safely disabled: ${message}`,
        principalIdForPlugin(pluginId),
      );
    }
  }

  #assertPrincipalOwner(callerPrincipalId: string, targetPrincipalId: string): void {
    if (callerPrincipalId !== targetPrincipalId) {
      throw new PluginCapabilityDeniedError(
        'plugin/principal-isolation-violation',
        `Principal "${callerPrincipalId}" cannot access isolated state of "${targetPrincipalId}".`,
        callerPrincipalId,
      );
    }
  }

  #assertNotReservedByOtherPrincipal(
    callerPrincipalId: string,
    kind: 'commands' | 'workbenches' | 'customElements',
    contributionId: string,
    capability: PluginPermission,
  ): void {
    for (const [otherPrincipalId, otherState] of this.#principals) {
      if (otherPrincipalId === callerPrincipalId) continue;
      if (otherState.manifest.contributes[kind]?.includes(contributionId)) {
        throw new PluginCapabilityDeniedError(
          'plugin/contribution-collision',
          `Contribution "${contributionId}" is reserved by "${otherState.manifest.id}".`,
          callerPrincipalId,
          capability,
        );
      }
    }
  }

  #requireState(principalId: string): InternalPrincipalState {
    const state = this.#principals.get(principalId);
    if (state === undefined) {
      throw new PluginCapabilityDeniedError(
        'plugin/not-registered',
        `Principal "${principalId}" is not registered.`,
        principalId,
      );
    }
    return state;
  }
}

function toPrincipalRecord(state: InternalPrincipalState): PrincipalRecord {
  return {
    principalId: state.principalId,
    manifest: state.manifest,
    enabled: state.enabled,
    safeDisabled: state.safeDisabled,
    grantedCapabilities: new Set(state.grantedCapabilities),
    revokedCapabilities: new Set(state.revokedCapabilities),
    allowedOrigins: new Set(state.allowedOrigins),
    ...(state.lastFault === undefined ? {} : { lastFault: state.lastFault }),
  };
}
