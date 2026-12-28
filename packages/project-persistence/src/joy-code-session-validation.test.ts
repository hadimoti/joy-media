import { describe, expect, it } from 'vitest';
import {
  JOY_CODE_SESSION_CONTRACT_VERSION,
  validateJoyCodeProjectSessionRecord,
} from './joy-code-session-validation.js';

function makeSessionRecordWithParts(parts: readonly unknown[]) {
  const at = '2026-12-27T12:00:00.000Z';
  return {
    schemaVersion: JOY_CODE_SESSION_CONTRACT_VERSION,
    projectId: 'project-export-test',
    revision: 1,
    activeSessionId: 'session-1',
    sessions: [
      {
        id: 'session-1',
        createdAt: at,
        updatedAt: at,
        conversation: {
          version: 1,
          id: 'session-1',
          status: 'completed',
          updatedAt: at,
          messages: [
            {
              id: 'msg-1',
              role: 'assistant',
              body: 'Export ready.',
              createdAt: at,
              parts,
            },
          ],
        },
      },
    ],
    events: [],
  };
}

describe('joy-code-session-validation acp-activity exports lockstep', () => {
  it('accepts valid acp-activity parts with 1..8 verified export receipts', () => {
    const exports = Array.from({ length: 8 }, (_, idx) => ({
      exportId: `exp_token_${idx + 1}`,
      fileName: `reel-v123-${idx + 1}.mp4`,
      bytes: 18_874_368 + idx,
      durationSec: 22.5,
      width: 1080,
      height: 1920,
      fps: 30,
      ...(idx === 0 ? { createdAtMs: 1_700_000_000_000 } : {}),
    }));

    const result = validateJoyCodeProjectSessionRecord(
      makeSessionRecordWithParts([
        {
          kind: 'acp-activity',
          version: 1,
          outcome: 'completed',
          toolCount: 4,
          tools: [{ label: 'joy_render', status: 'completed' }],
          exports,
        },
      ]),
      'project-export-test',
      'session-1',
    );
    expect(result.valid).toBe(true);
  });

  it.each([
    [
      'more than 8 exports',
      Array.from({ length: 9 }, (_, idx) => ({
        exportId: `exp_${idx}`,
        fileName: `out-${idx}.mp4`,
        bytes: 1024,
        durationSec: 10,
        width: 1080,
        height: 1920,
        fps: 30,
      })),
    ],
    [
      'a raw Windows path in fileName',
      [
        {
          exportId: 'exp_bad_win',
          fileName: 'C:\\Users\\HadiMoti\\out.mp4',
          bytes: 1024,
          durationSec: 10,
          width: 1080,
          height: 1920,
          fps: 30,
        },
      ],
    ],
    [
      'a POSIX slash path in fileName',
      [
        {
          exportId: 'exp_bad_posix',
          fileName: '../secret/out.mp4',
          bytes: 1024,
          durationSec: 10,
          width: 1080,
          height: 1920,
          fps: 30,
        },
      ],
    ],
    [
      'an unexpected extra property on export receipt',
      [
        {
          exportId: 'exp_extra_key',
          fileName: 'out.mp4',
          bytes: 1024,
          durationSec: 10,
          width: 1080,
          height: 1920,
          fps: 30,
          rawPath: '/tmp/out.mp4',
        },
      ],
    ],
    [
      'negative bytes',
      [
        {
          exportId: 'exp_neg',
          fileName: 'out.mp4',
          bytes: -5,
          durationSec: 10,
          width: 1080,
          height: 1920,
          fps: 30,
        },
      ],
    ],
    [
      'unsafe exportId with slashes',
      [
        {
          exportId: 'exp/../../bad',
          fileName: 'out.mp4',
          bytes: 1024,
          durationSec: 10,
          width: 1080,
          height: 1920,
          fps: 30,
        },
      ],
    ],
  ])('rejects acp-activity containing %s', (_label, exports) => {
    const result = validateJoyCodeProjectSessionRecord(
      makeSessionRecordWithParts([
        {
          kind: 'acp-activity',
          version: 1,
          outcome: 'completed',
          toolCount: 1,
          tools: [{ label: 'joy_render', status: 'completed' }],
          exports,
        },
      ]),
      'project-export-test',
      'session-1',
    );
    expect(result).toEqual({ valid: false, code: 'invalid-record' });
  });

  it('rejects unknown top-level keys on acp-activity', () => {
    const result = validateJoyCodeProjectSessionRecord(
      makeSessionRecordWithParts([
        {
          kind: 'acp-activity',
          version: 1,
          toolCount: 1,
          tools: [{ label: 'Bash', status: 'completed' }],
          unexpectedKey: true,
        },
      ]),
      'project-export-test',
      'session-1',
    );
    expect(result).toEqual({ valid: false, code: 'invalid-record' });
  });
});
