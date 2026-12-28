/**
 * Shared Personal MCP Generation Adapter contract for Runway (PA-R) & Kling (PA-K).
 * Keeps signed download URLs strictly in main-process memory (never leaked to renderer/DB).
 */

import type {
  GenerationAdapterCapabilities,
  GenerationAdapterResult,
  GenerationCancelOutcome,
  GenerationCancelRequest,
  GenerationCreditQuote,
  GenerationDiscoverySnapshot,
  GenerationMediaKind,
  GenerationPollRequest,
  GenerationPollSnapshot,
  GenerationQuoteRequest,
  GenerationSubmissionReceipt,
  GenerationSubmitRequest,
} from './adapter-contract.js';
import type { PersonalMcpProviderId } from './personal-mcp-service.js';

export interface PersonalMcpPollResult extends GenerationPollSnapshot {
  /** Main-process-only verified result refs (opaque local handle IDs — never raw URLs in renderer). */
  readonly resultRefs?: readonly string[] | undefined;
}

export interface PersonalMcpDownloadedArtifact {
  readonly resultRef: string;
  readonly mediaKind: GenerationMediaKind;
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly finalHost: string;
  readonly elapsedMs: number;
  readonly sha256: string;
  readonly suggestedExtension: string;
}

export interface PersonalMcpGenerationAdapter {
  readonly providerId: PersonalMcpProviderId;
  readonly capabilities: GenerationAdapterCapabilities;
  readonly allowedDownloadHosts: readonly string[];

  discover(input: {
    readonly accountRefId: string;
    readonly connectionGeneration: number;
  }): Promise<GenerationAdapterResult<GenerationDiscoverySnapshot>>;

  quote(request: GenerationQuoteRequest): Promise<GenerationAdapterResult<GenerationCreditQuote>>;

  submit(
    request: GenerationSubmitRequest,
  ): Promise<GenerationAdapterResult<GenerationSubmissionReceipt>>;

  poll(request: GenerationPollRequest): Promise<GenerationAdapterResult<PersonalMcpPollResult>>;

  cancel(
    request: GenerationCancelRequest,
  ): Promise<GenerationAdapterResult<GenerationCancelOutcome>>;

  download(input: {
    readonly durableJobId: string;
    readonly accountRefId: string;
    readonly connectionGeneration: number;
    readonly resultRef: string;
    readonly mediaKind: GenerationMediaKind;
    readonly providerTaskRef?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<GenerationAdapterResult<PersonalMcpDownloadedArtifact>>;
}
