import { cp, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pruneDirectoryChildren, syncFileIncremental } from './incremental-sync.mjs';

const SPEECH_RUNNER_FILES = [
  'transcribe.py',
  'synthesize_kokoro.py',
  'synthesize_chatterbox.py',
  'owned_speech_controller.py',
  'owned_speech_linux.py',
  'owned_speech_scratch.py',
];

/** Stage only JOY-authored entrypoint scripts; local environments and model data stay opt-in. */
export async function stageSpeechRunners(sourceDir, destinationDir, options = {}) {
  if (options.preserve === true) {
    await mkdir(destinationDir, { recursive: true });
    for (const name of SPEECH_RUNNER_FILES) {
      await cp(resolve(sourceDir, name), resolve(destinationDir, name));
    }
    return { copiedFiles: SPEECH_RUNNER_FILES.length, skippedFiles: 0, removedEntries: 0 };
  }

  await mkdir(destinationDir, { recursive: true });
  let copiedFiles = 0;
  let skippedFiles = 0;
  for (const name of SPEECH_RUNNER_FILES) {
    const res = await syncFileIncremental(resolve(sourceDir, name), resolve(destinationDir, name));
    copiedFiles += res.copiedFiles;
    skippedFiles += res.skippedFiles;
  }
  const removedEntries = await pruneDirectoryChildren(destinationDir, new Set(SPEECH_RUNNER_FILES));
  return { copiedFiles, skippedFiles, removedEntries };
}
