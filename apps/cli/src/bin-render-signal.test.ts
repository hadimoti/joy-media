import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  vi.doUnmock('./cli.js');
  vi.doUnmock('./machine-command.js');
  vi.doUnmock('./commands/speech-command.js');
  vi.doUnmock('./commands/render-encode.js');
  vi.doUnmock('./utils/logger.js');
});

describe('entrypoint render signal ownership', () => {
  it.each([true, false])(
    'waits for an active render after repeated signals (machine=%s)',
    async (machine) => {
      const handlers = new Map<string, (signal: NodeJS.Signals) => void>();
      vi.spyOn(process, 'on').mockImplementation(((
        event: string,
        handler: (signal: NodeJS.Signals) => void,
      ) => {
        if (event === 'SIGINT' || event === 'SIGTERM') handlers.set(event, handler);
        return process;
      }) as typeof process.on);
      const exit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => undefined) as typeof process.exit);
      let finish!: (code: number) => void;
      const pending = new Promise<number>((resolve) => {
        finish = resolve;
      });
      const signalRender = vi.fn(() => true);
      const signalMachine = vi.fn(() => true);
      vi.doMock('./cli.js', () => ({
        runCli: () => pending,
        formatError: String,
        handleUnhandledError: vi.fn(),
      }));
      vi.doMock('./machine-command.js', () => ({
        usesMachineContract: () => machine,
        signalMachineCommand: signalMachine,
      }));
      vi.doMock('./commands/speech-command.js', () => ({ signalSpeechCommand: () => false }));
      vi.doMock('./commands/render-encode.js', () => ({ signalLinuxRender: signalRender }));
      vi.doMock('./utils/logger.js', () => ({ logError: vi.fn() }));
      try {
        await import('./bin.js');
        handlers.get('SIGINT')?.('SIGINT');
        handlers.get('SIGINT')?.('SIGINT');
        handlers.get('SIGTERM')?.('SIGTERM');
        expect(signalRender).toHaveBeenCalledTimes(3);
        expect(signalMachine).toHaveBeenCalledTimes(machine ? 3 : 0);
        expect(exit).not.toHaveBeenCalled();
      } finally {
        finish(0);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
  );
});
