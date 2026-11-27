import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { captureStageIdentity, cleanCaptionStage } from './caption-stage-cleanup.js';

describe('caption export stage cleanup', () => {
  it('removes only its staged link while preserving the published output', () => {
    const stage = mkdtempSync(join(tmpdir(), 'joy-caption-owned-'));
    const pending = join(stage, 'captions');
    const published = `${stage}-published.srt`;
    const directory = captureStageIdentity(stage, 'directory');
    writeFileSync(pending, 'subtitle');
    const file = captureStageIdentity(pending, 'file');
    expect(directory).toBeDefined();
    expect(file).toBeDefined();
    linkSync(pending, published);
    cleanCaptionStage(stage, directory, file);
    expect(existsSync(stage)).toBe(false);
    expect(readFileSync(published, 'utf8')).toBe('subtitle');
  });

  it('preserves an unknown replacement and an unrelated file', () => {
    const stage = mkdtempSync(join(tmpdir(), 'joy-caption-unknown-'));
    const pending = join(stage, 'captions');
    const directory = captureStageIdentity(stage, 'directory');
    writeFileSync(pending, 'do not delete');
    writeFileSync(join(stage, 'other'), 'keep');
    cleanCaptionStage(stage, directory, undefined);
    expect(readFileSync(pending, 'utf8')).toBe('do not delete');
    expect(readFileSync(join(stage, 'other'), 'utf8')).toBe('keep');
  });

  it('preserves a different file now occupying the staged name', () => {
    const stage = mkdtempSync(join(tmpdir(), 'joy-caption-replaced-'));
    const pending = join(stage, 'captions');
    const directory = captureStageIdentity(stage, 'directory');
    writeFileSync(pending, 'owned');
    const file = captureStageIdentity(pending, 'file');
    renameSync(pending, join(stage, 'old-captions'));
    writeFileSync(pending, 'replacement');
    cleanCaptionStage(stage, directory, file);
    expect(readFileSync(pending, 'utf8')).toBe('replacement');
    expect(readFileSync(join(stage, 'old-captions'), 'utf8')).toBe('owned');
  });

  it('keeps an unrelated entry and its directory after removing the owned link', () => {
    const stage = mkdtempSync(join(tmpdir(), 'joy-caption-nonempty-'));
    const pending = join(stage, 'captions');
    const directory = captureStageIdentity(stage, 'directory');
    writeFileSync(pending, 'owned');
    const file = captureStageIdentity(pending, 'file');
    writeFileSync(join(stage, 'other'), 'keep');
    cleanCaptionStage(stage, directory, file);
    expect(existsSync(pending)).toBe(false);
    expect(readFileSync(join(stage, 'other'), 'utf8')).toBe('keep');
  });
});
