import * as readline from 'node:readline/promises';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  listSavedProjectHeads,
  readSavedProjectHead,
} from '@joy-media/project-persistence/desktop';
import type { CliFlags } from '../cli.js';
import { getDefaultSqlitePath } from '../utils/config.js';
import { handleEditCommand } from './edit-cmd.js';
import { handleRenderEncodeCommand } from './render-encode.js';

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const ACTIONS = ['title', 'apply', 'discard', 'undo', 'encode', 'help', 'quit'] as const;
type Action = (typeof ACTIONS)[number];

export interface StudioIo {
  readonly input: NodeJS.ReadableStream & { isTTY?: boolean };
  readonly output: NodeJS.WritableStream & { isTTY?: boolean; columns?: number };
}

/** Model-free interactive local editor. All writes go through the native edit/render authorities. */
export async function handleStudioCommand(
  args: string[],
  flags: CliFlags,
  io: StudioIo = { input: process.stdin, output: process.stdout },
): Promise<number> {
  let projectId = flags.project;
  if (
    args.length !== 0 ||
    flags.json ||
    (projectId !== undefined && !PROJECT_ID.test(projectId)) ||
    flags.apiKey !== undefined ||
    flags.provider !== undefined ||
    flags.model !== undefined ||
    flags.baseUrl !== undefined ||
    flags.profile !== undefined ||
    flags.oauth
  ) {
    console.error(
      'Usage: joy-media studio [--project <catalog-id>] (interactive terminal required).',
    );
    return 2;
  }
  if (io.input.isTTY !== true || io.output.isTTY !== true) {
    console.error('studio requires an interactive terminal; use edit/render commands for scripts.');
    return 2;
  }

  const database = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
  const terminalWidth = Math.max(40, Math.min(120, io.output.columns ?? 80));
  const rl = readline.createInterface({
    input: io.input,
    output: io.output,
    terminal: true,
    historySize: 64,
    completer: (line) => {
      const matches = [...ACTIONS, '/help', '/history', '/search', '/quit'].filter((action) =>
        action.startsWith(line.trim().toLowerCase()),
      );
      return [matches, line];
    },
  });
  const width = () => terminalWidth;
  const say = (value: string) => {
    if (value.startsWith('┌') || value.startsWith('│') || value.startsWith('└')) {
      io.output.write(`${value}\n`);
      return;
    }
    for (const line of wrap(value, width())) io.output.write(`${line}\n`);
  };
  const queued: string[] = [];
  let closed = false;
  let interrupted = false;
  const cancellation = new AbortController();
  let waiting: ((line: string | undefined) => void) | undefined;
  rl.on('line', (line) => {
    if (waiting) {
      const resolve = waiting;
      waiting = undefined;
      resolve(line);
    } else queued.push(line);
  });
  rl.on('close', () => {
    closed = true;
    waiting?.(undefined);
    waiting = undefined;
  });
  rl.on('SIGINT', () => {
    interrupted = true;
    cancellation.abort();
    rl.close();
  });
  const ask = async (prompt: string): Promise<string | undefined> => {
    rl.setPrompt(prompt);
    const hasQueuedLine = queued.length > 0;
    const next = queued.length
      ? Promise.resolve(queued.shift())
      : closed
        ? Promise.resolve(undefined)
        : new Promise<string | undefined>((resolve) => {
            waiting = resolve;
          });
    if (hasQueuedLine || !closed) {
      const promptLines = wrap(prompt, width());
      for (const line of promptLines.slice(0, -1)) io.output.write(`${line}\n`);
      io.output.write(promptLines.at(-1) ?? '');
    }
    return next;
  };
  let activePlan: { readonly path: string; readonly reference: string } | undefined;
  let lastApplied = false;
  const planDirectories: string[] = [];
  const history: string[] = [];
  try {
    projectId ??= await pickStudioProject(database, ask, say);
    if (projectId === undefined) return interrupted ? 130 : 0;
    let head = readSavedProjectHead(database, projectId);
    if (head === undefined) {
      say('The saved local project was not found.');
      return 1;
    }
    const baseFlags = { ...flags, project: projectId, sqlitePath: database, json: false };
    printHeader(say, width(), `${head.bundle.visual.title} (${projectId})`, head.revision);
    say('Model-free • local project authority only. Type /help for actions.');
    while (true) {
      const input = await ask('studio> ');
      if (input === undefined) {
        say(interrupted ? 'Studio cancelled.' : 'Session ended.');
        return interrupted ? 130 : 0;
      }
      const value = input.trim();
      if (!value) continue;
      history.push(value);
      if (history.length > 64) history.shift();
      const action = resolveAction(value, say, history);
      if (action === undefined) {
        say(`No action matches “${value}”. Type /help or /search <word>.`);
        continue;
      }
      if (action === 'quit') {
        say('Studio closed.');
        return 0;
      }
      if (action === 'help') {
        say(
          'Actions: title — prepare a clean title; apply / discard — handle a retained plan; undo — undo; encode — verified MP4; /search <word>; /history; ↑ history; Tab completes; quit.',
        );
        continue;
      }
      if (action === 'title') {
        if (activePlan) {
          say(
            'Finish the current reviewed plan with apply, discard, or undo before preparing another title.',
          );
          continue;
        }
        const content = (await ask('Title text (Unicode supported): '))?.trim();
        if (!content) {
          say('No title prepared.');
          continue;
        }
        const start = (await ask('Start time in seconds [0]: '))?.trim() ?? '0';
        const duration = (await ask('Duration in seconds [3]: '))?.trim() || '3';
        const planResult = captureConsole(() =>
          handleEditCommand(['prepare', 'text.insertTemplate', 'clean-title', content], {
            ...baseFlags,
            start: Number(start),
            duration: Number(duration),
            preset: 'center',
            apply: false,
          }),
        );
        if (planResult.code !== 0 || !planResult.output) {
          say(`Could not prepare title: ${planResult.output || 'project validation failed'}`);
          continue;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(planResult.output);
        } catch {
          say('The prepared title plan was malformed; no change was made.');
          continue;
        }
        if (
          !isRecord(parsed) ||
          typeof parsed.requestKey !== 'string' ||
          typeof parsed.operationDigest !== 'string' ||
          typeof parsed.baseRevision !== 'string'
        ) {
          say('The prepared title plan was missing its durable reference; no change was made.');
          continue;
        }
        const tmp = await mkdtemp(join(tmpdir(), 'joy-studio-'));
        planDirectories.push(tmp);
        const path = join(tmp, 'plan.json');
        const json = JSON.stringify(parsed);
        await writeFile(path, json, { encoding: 'utf8', flag: 'wx' });
        activePlan = { path, reference: parsed.requestKey };
        say(
          `Reviewed plan ${parsed.requestKey}: add title “${content}” at ${start}s for ${duration}s. Native base ${parsed.baseRevision}.`,
        );
        const choice = (await ask('Apply this exact plan? Type apply or discard: '))
          ?.trim()
          .toLowerCase();
        if (choice !== 'apply') {
          if (choice === 'discard') {
            await rm(tmp, { recursive: true, force: true });
            activePlan = undefined;
            say('Plan discarded; project unchanged.');
            continue;
          }
          say('Plan remains pending. Type apply to commit this plan or discard to remove it.');
          continue;
        }
        const applied = captureConsole(() =>
          handleEditCommand(['apply', path], { ...baseFlags, apply: true }),
        );
        if (applied.code !== 0) {
          say(`Save failed; selection retained for retry: ${applied.output}`);
          continue;
        }
        lastApplied = true;
        head = readSavedProjectHead(database, projectId) ?? head;
        say(`Saved revision: ${head.revision}. ${applied.output || 'Native project updated.'}`);
        continue;
      }
      if (action === 'apply') {
        if (!activePlan || lastApplied) {
          say('There is no pending Studio plan to apply.');
          continue;
        }
        const choice = (await ask('Apply the retained reviewed plan? Type apply or discard: '))
          ?.trim()
          .toLowerCase();
        if (choice !== 'apply') {
          say('Retained plan was not applied.');
          continue;
        }
        say(`Applying reviewed request ${activePlan.reference}.`);
        const applied = captureConsole(() =>
          handleEditCommand(['apply', activePlan!.path], { ...baseFlags, apply: true }),
        );
        if (applied.code !== 0) {
          say(`Save failed; the same reviewed plan remains available: ${applied.output}`);
          continue;
        }
        lastApplied = true;
        head = readSavedProjectHead(database, projectId) ?? head;
        say(`Saved revision: ${head.revision}.`);
        continue;
      }
      if (action === 'discard') {
        if (!activePlan || lastApplied) {
          say('There is no pending Studio plan to discard.');
          continue;
        }
        await rm(join(activePlan.path, '..'), { recursive: true, force: true });
        activePlan = undefined;
        say('Plan discarded; project unchanged.');
        continue;
      }
      if (action === 'undo') {
        if (!activePlan || !lastApplied) {
          say('There is no Studio title available to undo.');
          continue;
        }
        const choice = (await ask('Undo the last Studio title? Type undo or keep: '))
          ?.trim()
          .toLowerCase();
        if (choice !== 'undo') {
          say('Kept current project.');
          continue;
        }
        say(`Undoing reviewed request ${activePlan.reference}.`);
        const result = captureConsole(() =>
          handleEditCommand(['undo', activePlan!.path], { ...baseFlags, apply: true }),
        );
        if (result.code !== 0) {
          say(`Undo failed; selection retained: ${result.output}`);
          continue;
        }
        lastApplied = false;
        activePlan = undefined;
        head = readSavedProjectHead(database, projectId) ?? head;
        say(
          `Undo saved at revision ${head.revision}. ${result.output || 'The previous project state was restored.'}`,
        );
        continue;
      }
      if (action === 'encode') {
        const output = (await ask('MP4 destination path: '))?.trim();
        if (!output) {
          say('Encode cancelled.');
          continue;
        }
        const result = await handleRenderEncodeCommand([], {
          ...baseFlags,
          output,
          preset: 'mp4',
          json: false,
          apply: false,
          machine: { signal: cancellation.signal },
        });
        if (interrupted) {
          say(result === 0 ? 'Encode completed before Studio closed.' : 'Studio cancelled.');
          return result === 0 ? 0 : 130;
        }
        say(
          result === 0
            ? 'Verified MP4 encode completed.'
            : 'Encode did not complete; project selection is unchanged.',
        );
      }
    }
  } catch (error) {
    say(
      `Studio stopped safely: ${error instanceof Error ? error.message : 'local operation failed'}`,
    );
    return 1;
  } finally {
    rl.close();
    await Promise.all(
      planDirectories.map((directory) =>
        rm(directory, { recursive: true, force: true }).catch(() => undefined),
      ),
    );
  }
}

async function pickStudioProject(
  database: string,
  ask: (prompt: string) => Promise<string | undefined>,
  say: (value: string) => void,
): Promise<string | undefined> {
  let afterId: string | undefined;
  for (;;) {
    const page = listSavedProjectHeads(database, afterId, 11);
    if (page.length === 0) {
      say('There are no saved Desktop projects on this page.');
      return undefined;
    }
    const visible = page.slice(0, 10);
    say('Saved Desktop projects');
    visible.forEach(({ title, projectId }, index) => say(`${index + 1}. ${title} (${projectId})`));
    let advance = false;
    while (!advance) {
      const choice = (
        await ask(page.length > 10 ? 'Project number, next, or quit: ' : 'Project number or quit: ')
      )?.trim();
      if (choice === undefined || choice === 'quit') return undefined;
      if (choice === 'next' && page.length > 10) {
        afterId = visible.at(-1)!.projectId;
        advance = true;
      } else {
        const selected = /^[1-9][0-9]?$/u.test(choice) ? visible[Number(choice) - 1] : undefined;
        if (selected !== undefined) return selected.projectId;
        say('Choose one of the displayed project numbers.');
      }
    }
  }
}

function resolveAction(
  value: string,
  say: (value: string) => void,
  history: readonly string[],
): Action | undefined {
  const normalized = value.toLowerCase();
  if (normalized === '/history') {
    say(history.length ? `Recent: ${history.slice(-8).join(' · ')}` : 'No actions yet.');
    return 'help';
  }
  if (normalized.startsWith('/search ')) {
    const query = normalized.slice(8).trim();
    const matches = ACTIONS.filter((action) => action.includes(query));
    say(matches.length ? `Matches: ${matches.join(', ')}` : 'No matching actions.');
    return 'help';
  }
  const aliases: Readonly<Record<string, Action>> = {
    '/help': 'help',
    '/quit': 'quit',
    exit: 'quit',
    '/exit': 'quit',
    q: 'quit',
  };
  return aliases[normalized] ?? ACTIONS.find((action) => action === normalized);
}

function printHeader(
  say: (value: string) => void,
  width: number,
  project: string,
  revision: string,
): void {
  const border = `┌${'─'.repeat(Math.max(0, width - 2))}┐`;
  say(border);
  say(`│${fit(' JOY Media Studio • Local', width - 2)}│`);
  for (const line of wrap(`Project: ${project}`, width - 4)) say(`│ ${fit(line, width - 4)} │`);
  for (const line of wrap(`Revision: ${revision}`, width - 4)) say(`│ ${fit(line, width - 4)} │`);
  say(`│${fit(' No provider • model • credential • network', width - 2)}│`);
  say(`└${'─'.repeat(Math.max(0, width - 2))}┘`);
}

function wrap(value: string, width: number): string[] {
  const words = value.split(/\s+/u);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const points = Array.from(word);
    if (points.length > width) {
      if (line) {
        lines.push(line);
        line = '';
      }
      while (points.length > width) lines.push(points.splice(0, width).join(''));
    }
    const next = line ? `${line} ${points.join('')}` : points.join('');
    if (Array.from(next).length > width) {
      lines.push(line);
      line = points.join('');
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

function fit(value: string, width: number): string {
  const points = Array.from(value);
  return points.length > width
    ? points.slice(0, width).join('')
    : value + ' '.repeat(width - points.length);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function captureConsole(operation: () => number): { code: number; output: string } {
  const original = console.log;
  const originalWrite = process.stdout.write;
  const lines: string[] = [];
  console.log = (...values: unknown[]) => lines.push(values.map(String).join(' '));
  process.stdout.write = ((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    return { code: operation(), output: lines.join('\n') };
  } finally {
    console.log = original;
    process.stdout.write = originalWrite;
  }
}
