import { describe, expect, it, vi } from 'vitest';

const readInput = vi.hoisted(() => vi.fn());
vi.mock('./project-interchange-input.js', () => ({ readInterchangeInput: readInput }));
import { handleProjectCommand } from './project-cmd.js';
import { withStructuredCliOutput } from '../utils/logger.js';
import type { CliFlags } from '../cli.js';

async function preview() {
  let output: unknown;
  const exitCode = await withStructuredCliOutput(
    {
      emit: (value) => {
        output = value;
      },
      diagnostics: false,
    },
    () =>
      handleProjectCommand(['interchange', 'fcpxml-cut-list', 'in-memory.json'], {
        json: true,
      } as CliFlags),
  );
  return { exitCode, output };
}

describe('interchange command bounded input hook', () => {
  it('preserves the preview output for an in-memory cut list', async () => {
    readInput.mockReturnValueOnce(
      JSON.stringify({
        name: 'Synthetic cut list',
        width: 640,
        height: 360,
        frameRate: { numerator: 30000, denominator: 1001 },
        clips: [
          {
            id: 'cut-1',
            assetId: 'unresolved-asset',
            startUs: 0,
            durationUs: 1000000,
            sourceInUs: 0,
          },
        ],
      }),
    );
    const result = await preview();
    expect(readInput).toHaveBeenCalledWith('in-memory.json');
    expect(result.exitCode).toBe(0);
    expect(result.output).toMatchObject({
      kind: 'project-interchange-preview',
      format: 'fcpxml-1.10',
      inputKind: 'explicit-cut-list',
      projectFidelity: 'not-assessed',
      writesFiles: false,
      ok: true,
      xml: expect.stringContaining('<fcpxml version="1.10">'),
      fidelityReport: { losses: [expect.objectContaining({ code: 'media-unresolved' })] },
    });
  });

  it.each(['Input must be a regular JSON file no larger than 1 MiB.', 'synthetic read failure'])(
    'preserves the input error envelope for %s',
    async (message) => {
      readInput.mockImplementationOnce(() => {
        throw new Error(message);
      });
      expect(await preview()).toEqual({
        exitCode: 1,
        output: { type: 'error', code: 'PROJECT_INTERCHANGE_INPUT_INVALID', message },
      });
    },
  );

  it('maps malformed JSON to the existing input error envelope', async () => {
    readInput.mockReturnValueOnce('{');
    expect(await preview()).toMatchObject({
      exitCode: 1,
      output: { type: 'error', code: 'PROJECT_INTERCHANGE_INPUT_INVALID' },
    });
  });
});
