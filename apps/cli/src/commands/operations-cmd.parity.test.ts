import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliFlags } from '../cli.js';
import { handleCapabilityCommand, handleOperationsCommand } from './operations-cmd.js';

afterEach(() => vi.restoreAllMocks());

describe('operation discovery and terminal Studio', () => {
  it('reports the same listed and unlisted routes through the CLI descriptor', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const flags = { json: true } as CliFlags;

    expect(await handleOperationsCommand([], flags)).toBe(0);
    expect(log).toHaveBeenCalledTimes(1);
    const descriptor = JSON.parse(String(log.mock.calls[0]?.[0])) as {
      operations: Array<{
        id: string;
        availability: { deterministicCli: string };
        preparedCli?: { terminalStudio: string };
      }>;
      nativeOnlyCli: Array<{
        id: string;
        preparedCli: { terminalStudio: string; prepare: string };
      }>;
    };
    expect(
      descriptor.operations.find(({ id }) => id === 'text.setContent')?.preparedCli,
    ).toMatchObject({ terminalStudio: 'listed' });
    expect(descriptor.operations.find(({ id }) => id === 'caption.setTemplate')).toMatchObject({
      availability: { deterministicCli: 'not-supported' },
    });
    expect(
      descriptor.operations.find(({ id }) => id === 'caption.setTemplate')?.preparedCli,
    ).toBeUndefined();
    const color = descriptor.nativeOnlyCli.find(({ id }) => id === 'timeline.setTrackLabelColor');
    expect(color?.preparedCli).toMatchObject({
      terminalStudio: 'not-listed',
      prepare: expect.stringContaining('edit prepare timeline.setTrackLabelColor'),
    });

    for (const id of ['timeline.setSpeedCurve', 'timeline.rateStretchClip']) {
      expect(descriptor.nativeOnlyCli.find((entry) => entry.id === id)?.preparedCli).toMatchObject({
        terminalStudio: 'not-listed',
        prepare: expect.stringContaining(`edit prepare ${id} --clip <id> --track <id>`),
      });
      expect(descriptor.operations.some((entry) => entry.id === id)).toBe(false);
    }

    expect(handleCapabilityCommand(['show', 'timeline.setTrackLabelColor'], flags)).toBe(0);
    const capability = JSON.parse(String(write.mock.calls[0]?.[0]));
    expect(capability.entry).toEqual(color);
  });
});
