import * as readline from 'node:readline/promises';
import { ProfileSettingsError, profileSettingsView } from '@joy-media/project-persistence';
import {
  applyDesktopProfileOperation,
  readDesktopProfileSettings,
  undoDesktopProfileOperation,
  type ProfilePreparedPlan,
  type ProfileSettingsReceipt,
} from '@joy-media/project-persistence/desktop';
import type { CliFlags } from '../cli.js';
import type { StudioIo } from './studio.js';
import {
  executeProfileCommand,
  PROFILE_COMMAND_FAMILIES,
  requireProfileScope,
} from './profile-command.js';

const ACTIONS = [
  'settings show',
  'settings set',
  'guide show',
  'guide add',
  'guide move',
  'guide remove',
  'guide clear',
  'workspace list',
  'workspace show',
  'workspace restore',
  'plugin list',
  'plugin inspect',
  'plugin enable',
  'plugin disable',
  'apply',
  'discard',
  'undo',
  'help',
  'quit',
];
/** A profile-scoped Studio session: the same operations as machine CLI, never a project revision. */
export async function handleProfileStudio(
  args: string[],
  flags: CliFlags,
  io: StudioIo,
): Promise<number> {
  if (
    args.length ||
    flags.json ||
    flags.apply ||
    flags.dryRun ||
    flags.idempotencyKey !== undefined ||
    flags.expectedProfileRevision !== undefined ||
    flags.frameExtent !== undefined ||
    flags.output !== undefined ||
    io.input.isTTY !== true ||
    io.output.isTTY !== true
  ) {
    console.error('Use studio --desktop-profile <directory> in an interactive terminal.');
    return 2;
  }
  let profile: string;
  try {
    profile = requireProfileScope(flags);
    profileSettingsView(readDesktopProfileSettings(profile));
  } catch (error) {
    console.error(
      error instanceof ProfileSettingsError ? error.message : 'The Desktop profile is unavailable.',
    );
    return 1;
  }
  const rl = readline.createInterface({
    input: io.input,
    output: io.output,
    terminal: true,
    historySize: 64,
    completer: (line) => [
      ACTIONS.filter((action) => action.startsWith(line.trim().toLowerCase())),
      line,
    ],
  });
  const queue: string[] = [];
  let closed = false,
    interrupted = false;
  let waiting: ((value: string | undefined) => void) | undefined;
  rl.on('line', (line) => {
    if (waiting) {
      const resolve = waiting;
      waiting = undefined;
      resolve(line);
    } else queue.push(line);
  });
  rl.on('close', () => {
    closed = true;
    waiting?.(undefined);
    waiting = undefined;
  });
  rl.on('SIGINT', () => {
    interrupted = true;
    rl.close();
  });
  const say = (value: string) => {
    io.output.write(value + '\n');
  };
  const ask = async (prompt: string) => {
    const next = queue.length
      ? Promise.resolve(queue.shift())
      : closed
        ? Promise.resolve(undefined)
        : new Promise<string | undefined>((resolve) => {
            waiting = resolve;
          });
    if (!closed) io.output.write(prompt);
    return next;
  };
  let pending: ProfilePreparedPlan | undefined;
  let applied: ProfileSettingsReceipt | undefined;
  try {
    say('JOY Studio — Desktop profile authority');
    say('Profile revision: ' + readDesktopProfileSettings(profile).revision);
    say(
      'Type help for settings, guide, workspace and plugin commands. Reload Desktop to show external preference changes.',
    );
    while (true) {
      const input = await ask('studio> ');
      if (input === undefined) break;
      const line = input.trim();
      if (!line) continue;
      if (['quit', 'exit', '/quit', '/exit'].includes(line.toLowerCase())) break;
      if (line === 'help' || line === '/help') {
        say(ACTIONS.join(' | '));
        say(
          'Guide add/move requires --frame-extent <authored pixels>. Mutations prepare a retained review; apply, discard and undo are explicit.',
        );
        continue;
      }
      try {
        if (line === 'discard') {
          pending = undefined;
          say('Plan discarded; profile unchanged.');
          continue;
        }
        if (line === 'apply') {
          if (!pending) {
            say('There is no pending profile plan.');
            continue;
          }
          const choice = await ask('Apply the retained profile plan? Type apply or discard: ');
          if (choice?.trim() !== 'apply') {
            say('Retained profile plan was not applied.');
            continue;
          }
          const receipt = applyDesktopProfileOperation(profile, pending);
          applied = receipt.noOp ? undefined : receipt;
          pending = undefined;
          say(
            'Saved profile revision: ' +
              receipt.resultingRevision +
              (receipt.noOp ? ' (unchanged).' : '.'),
          );
          continue;
        }
        if (line === 'undo') {
          if (pending) {
            say('Discard the pending profile plan before Undo.');
            continue;
          }
          if (!applied) {
            say('There is no applied profile operation to undo.');
            continue;
          }
          const choice = await ask('Undo the last profile change? Type undo or keep: ');
          if (choice?.trim() !== 'undo') {
            say('Kept current profile.');
            continue;
          }
          const receipt = undoDesktopProfileOperation(
            profile,
            applied.requestKey,
            applied.resultingRevision,
          );
          applied = undefined;
          say('Undo saved at profile revision ' + receipt.resultingRevision + '.');
          continue;
        }
        const tokens = line.split(/\s+/u);
        const family = tokens.shift()!;
        if (
          !PROFILE_COMMAND_FAMILIES.includes(family as (typeof PROFILE_COMMAND_FAMILIES)[number]) ||
          family === 'profile'
        )
          throw new ProfileSettingsError(
            'PROFILE_USAGE',
            'Use one of the displayed profile commands.',
          );
        let frameExtent: number | undefined;
        const option = tokens.indexOf('--frame-extent');
        if (option !== -1) {
          if (
            option !== tokens.length - 2 ||
            !tokens[option + 1] ||
            !/^(?:\d+\.?\d*|\.\d+)$/u.test(tokens[option + 1]!)
          )
            throw new ProfileSettingsError(
              'PROFILE_USAGE',
              'Provide one numeric frame extent at the end of this guide command.',
            );
          frameExtent = Number(tokens[option + 1]);
          tokens.splice(option, 2);
        }
        if (
          pending &&
          ['set', 'restore', 'add', 'move', 'remove', 'clear', 'enable', 'disable'].includes(
            tokens[0] ?? '',
          )
        ) {
          say('Finish the retained profile plan with apply or discard first.');
          continue;
        }
        const result = executeProfileCommand(family, tokens, { ...flags, frameExtent }) as Record<
          string,
          unknown
        >;
        if (result.kind === 'joy-media-profile-plan') {
          pending = result as unknown as ProfilePreparedPlan;
          say(
            'Reviewed profile plan ' +
              pending.requestKey +
              '. Profile base ' +
              pending.baseRevision +
              '.',
          );
          say(
            JSON.stringify({
              operation: pending.operation,
              before: pending.before,
              after: pending.after,
            }),
          );
          say('Use apply to save the reviewed profile change or discard to leave it unchanged.');
        } else say(JSON.stringify(result));
      } catch (error) {
        say(
          error instanceof ProfileSettingsError
            ? error.code + ': ' + error.message
            : 'Profile command failed; the retained review is preserved.',
        );
      }
    }
    return interrupted ? 130 : 0;
  } finally {
    rl.close();
    say('Studio closed. Unapplied profile changes were not saved.');
  }
}
