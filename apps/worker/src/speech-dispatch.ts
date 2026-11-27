/** Local speech command API. Configuration is supplied by the trusted process environment. */
export {
  runSpeechJob,
  readSpeechDerivative,
  speechAvailabilityFromEnvironment,
  SpeechWorkerError,
  type SpeechAvailability,
  type SpeechWorkerDerivative,
} from './local-speech.js';
export {
  parseSpeechTranscribeV1,
  parseSpeechSynthesizeV1,
  SPEECH_TEXT_MAX_BYTES,
  type SpeechConsentRequest,
  type SpeechTranscribeV1,
  type SpeechSynthesizeV1,
} from '@joy-media/job-protocol';
