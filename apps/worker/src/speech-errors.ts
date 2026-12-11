export type SpeechWorkerErrorCode =
  | 'SETUP_REQUIRED'
  | 'SOURCE_UNAVAILABLE'
  | 'CONSENT_DENIED'
  | 'INCOMPATIBLE_REQUEST'
  | 'INVALID_OUTPUT'
  | 'NETWORK_ERROR'
  | 'CANCELED'
  | 'CLEANUP_UNVERIFIED';

export class SpeechWorkerError extends Error {
  constructor(
    readonly code: SpeechWorkerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SpeechWorkerError';
  }
}
