/* global process */
// MUST stay the first import: silences node:sqlite's ExperimentalWarning before it is delivered.
import './process-warnings.js';
import { runCli, formatError, handleUnhandledError } from './cli.js';
import { logError } from './utils/logger.js';
import { signalMachineCommand, usesMachineContract } from './machine-command.js';
import { signalSpeechCommand } from './commands/speech-command.js';
import { signalLinuxRender } from './commands/render-encode.js';
import { signalRenderPlan } from './commands/render-cmd.js';

let exiting = false;
let versionedOutput = false;
let machineSignalsReceived = 0;

/** Conventional shell exit status for a process stopped by a signal (128 + signo). */
export const SIGNAL_EXIT_CODES: Readonly<Partial<Record<NodeJS.Signals, number>>> = {
  SIGINT: 130,
  SIGTERM: 143,
};

async function exitWithCode(code: number, codeOverride?: NodeJS.Signals): Promise<void> {
  if (exiting) {
    process.exit(code);
    return;
  }
  exiting = true;
  // Record the code first: if anything below lets the event loop drain, Node
  // still exits with the right status instead of falling back to 0.
  process.exitCode = code;
  if (!versionedOutput && code !== 0 && process.env.JOY_CLI_DEBUG) {
    const reason = codeOverride ? ` (signal: ${codeOverride})` : '';
    logError(`Process exiting with code ${code}${reason}.`);
  }
  const drained = Promise.all([flushStream(process.stdout), flushStream(process.stderr)]);
  if (versionedOutput) {
    // A machine result is bounded, but its reader can take longer than a
    // human diagnostic. Drain the terminal record or let a broken pipe settle.
    await drained;
  } else {
    // Preserve the bounded shutdown time of the legacy CLI.
    let flushTimeout: NodeJS.Timeout | undefined;
    await Promise.race([
      drained,
      new Promise<void>((resolve) => {
        flushTimeout = setTimeout(resolve, 250);
      }),
    ]);
    if (flushTimeout) clearTimeout(flushTimeout);
  }
  if (process.platform !== 'win32') process.exit(code);
}

function flushStream(stream: NodeJS.WriteStream | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    try {
      if (!stream || stream.destroyed || !stream.writable) {
        resolve();
        return;
      }
      stream.write('', () => resolve());
    } catch {
      resolve();
    }
  });
}

/**
 * The reader went away (`joy-media ... | head -1`). That is not a failure of
 * the command: stop writing to that stream and let the command finish with its
 * own exit code instead of dying with an unhandled `write EPIPE`.
 */
function isBrokenPipe(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'ECONNRESET';
}

function installStreamErrorHandlers(): void {
  process.stdout.on('error', (err) => {
    if (isBrokenPipe(err)) return;
    logError(`Cannot write to stdout: ${formatError(err)}`);
    void exitWithCode(1);
  });
  process.stderr.on('error', (err) => {
    if (isBrokenPipe(err)) return;
    void exitWithCode(1);
  });
}

function installSignalHandlers(): void {
  const onSignal = (sig: NodeJS.Signals): void => {
    const code = SIGNAL_EXIT_CODES[sig] ?? 130;
    if (signalLinuxRender(sig)) {
      if (versionedOutput) signalMachineCommand(sig);
      return;
    }
    if (signalRenderPlan(sig)) return;
    if (versionedOutput) {
      machineSignalsReceived += 1;
      if (machineSignalsReceived > 1) {
        process.exit(code);
        return;
      }
      // The terminal record has already been chosen once flushing starts.
      // A first signal must not split that record or contradict its result.
      if (exiting || signalMachineCommand(sig)) return;
    }
    if (signalSpeechCommand(sig)) return;
    // A second signal while shutting down exits immediately.
    if (exiting) {
      process.exit(code);
      return;
    }
    // For long-running operations (REPL, agent run), let the inner handler decide.
    if (currentLongRunning > 0) {
      logError(`Received ${sig}. Cancelling long-running operation...`);
      currentLongRunning = -1; // mark cancel requested
      return;
    }
    logError(`Received ${sig}. Shutting down.`);
    void exitWithCode(code, sig);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('uncaughtException', (err) => {
    handleUnhandledError(err, 'uncaughtException');
    void exitWithCode(1);
  });
  process.on('unhandledRejection', (reason) => {
    handleUnhandledError(reason, 'unhandledRejection');
    void exitWithCode(1);
  });
}

// Tracks whether a long-running operation is in flight so signal handlers
// can decide whether to immediately exit or propagate cancellation.
export let currentLongRunning = 0;

export function trackLongRunning<T>(fn: () => Promise<T>): Promise<T> {
  currentLongRunning++;
  return fn().finally(() => {
    currentLongRunning = Math.max(0, currentLongRunning - 1);
  });
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  if (argv[0] === 'mcp') {
    const mcpArgs = argv.slice(1);
    if (mcpArgs.includes('--help') || mcpArgs.includes('-h')) {
      const code = await runCli(argv);
      await exitWithCode(code);
      return;
    }
    try {
      const { parseMcpCliArgs, serveMcp } = await import('./mcp-stdio.js');
      const mcpOptions = parseMcpCliArgs(mcpArgs);
      await serveMcp(process.stdin, process.stdout, mcpOptions);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`MCP server stopped: ${msg}\n`);
      process.exitCode = msg.startsWith('Usage:') ? 2 : 1;
    }
    return;
  }
  versionedOutput = usesMachineContract(argv);
  installStreamErrorHandlers();
  installSignalHandlers();
  try {
    const code = await runCli(argv);
    await exitWithCode(code);
  } catch (error) {
    logError(`Fatal CLI error: ${formatError(error)}`);
    await exitWithCode(1);
  }
}

main();
