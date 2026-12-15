import type { ExtractedWaveformPeaks } from './waveform-wav.js';

export type WaveformPeakSourceRequest =
  | {
      readonly kind: 'library';
      readonly libraryWitness: string;
      readonly assetId: string;
    }
  | {
      readonly kind: 'project';
      readonly projectId: string;
      readonly projectAssetId: string;
      readonly revision: string;
    };

export type WaveformPeakFailure =
  'invalid' | 'cancelled' | 'stale' | 'missing' | 'unsupported' | 'unavailable' | 'busy';

export type WaveformPeakResult =
  ({ readonly kind: 'ready' } & ExtractedWaveformPeaks) | { readonly kind: WaveformPeakFailure };

export type WaveformPeakCancelResult = { readonly kind: 'dispatched' | 'unknown' | 'invalid' };
