import type { ComponentProps } from 'react';
import { CaptionsPanel } from './CaptionsPanel.js';
import { useSpeechModelStatus, type SpeechStatusSource } from './use-speech-model-status.js';

export function SpeechCaptionsPanel({
  speechStatusSource,
  speechStatusResetKey,
  ...props
}: Omit<ComponentProps<typeof CaptionsPanel>, 'speechModelStatus'> & {
  readonly speechStatusSource: SpeechStatusSource;
  readonly speechStatusResetKey: unknown;
}) {
  const speechModelStatus = useSpeechModelStatus(speechStatusSource, speechStatusResetKey);
  return <CaptionsPanel {...props} speechModelStatus={speechModelStatus} />;
}
