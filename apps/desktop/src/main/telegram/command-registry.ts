/**
 * Single shared JoyCode Telegram command registry.
 * Generates the Telegram `setMyCommands` menu, alias resolution, and contextual `/help`.
 *
 * Registry pattern adapted from Hermes Agent `hermes_cli/commands.py`
 * (NousResearch/hermes-agent, MIT License, rev d02acbd7034a7ee0ef091ba471968e53535ae990; see THIRD_PARTY_NOTICES.md).
 */
import { escapeTelegramHtml } from './format.js';

export type TelegramCommandCategory =
  'Sessions' | 'Model & Context' | 'Goal & Flow' | 'Approvals' | 'Inspect & Recovery';

export interface JoyCodeTelegramCommandSpec {
  readonly command: string;
  readonly aliases?: readonly string[] | undefined;
  readonly category: TelegramCommandCategory;
  readonly description: string;
  readonly usage: string;
  readonly detail: string;
  /** Included in Telegram's native `/` menu popup (Telegram caps menu size cleanly). */
  readonly inMenu: boolean;
}

export const JOYCODE_TELEGRAM_COMMAND_SPECS: readonly JoyCodeTelegramCommandSpec[] = Object.freeze([
  // Sessions
  {
    command: 'sessions',
    category: 'Sessions',
    description: 'Choose a shared JoyCode conversation',
    usage: '/sessions',
    detail: 'Lists only explicitly shared conversations from the open desktop project.',
    inMenu: true,
  },
  {
    command: 'resume',
    category: 'Sessions',
    description: 'Switch to another shared conversation',
    usage: '/resume',
    detail: 'Opens the shared conversation picker so you can switch sessions cleanly.',
    inMenu: true,
  },
  {
    command: 'status',
    category: 'Sessions',
    description: 'Show active session, model, effort, goal & queue',
    usage: '/status',
    detail:
      'Reports live run state, active engine/model, effort, workspace, approval mode, goal, tasks, and queued follow-ups.',
    inMenu: true,
  },
  {
    command: 'title',
    category: 'Sessions',
    description: 'Rename the active shared conversation',
    usage: '/title <new title>',
    detail: 'Renames the currently attached JoyCode session on desktop and Telegram.',
    inMenu: false,
  },
  {
    command: 'branch',
    category: 'Sessions',
    description: 'Branch the active conversation on desktop',
    usage: '/branch [title]',
    detail:
      'Explicitly creates a new branched conversation on desktop from the current session history.',
    inMenu: false,
  },
  {
    command: 'detach',
    category: 'Sessions',
    description: 'Disconnect and stop Remote Control',
    usage: '/detach',
    detail:
      'Revokes remote access for this session, cancels owned remote work, and removes the desktop Remote badge.',
    inMenu: true,
  },

  // Model & Context
  {
    command: 'model',
    category: 'Model & Context',
    description: 'Switch model within current provider/agent',
    usage: '/model [model-id]',
    detail:
      'Shows models for the current provider/account or ACP agent only. If a turn is running, applies on the next turn.',
    inMenu: true,
  },
  {
    command: 'effort',
    category: 'Model & Context',
    description: 'Change agent reasoning effort level',
    usage: '/effort [off|low|medium|high]',
    detail:
      'Shows supported reasoning effort levels and updates this session on desktop and Telegram.',
    inMenu: true,
  },
  {
    command: 'compact',
    aliases: ['compress'],
    category: 'Model & Context',
    description: 'Compact conversation context',
    usage: '/compact',
    detail:
      'Compacts closed conversation history while preserving goal, tasks, files, approvals, and receipts. Alias: /compress.',
    inMenu: true,
  },
  {
    command: 'context',
    category: 'Model & Context',
    description: 'Show context headroom & active workspace state',
    usage: '/context',
    detail:
      'Displays message count, estimated context headroom, compaction status, active goal/tasks, and workspace root.',
    inMenu: true,
  },
  {
    command: 'usage',
    category: 'Model & Context',
    description: 'Show measured session usage',
    usage: '/usage',
    detail:
      'Shows measured turns and token/cost totals when reported by the provider, or honestly marks ACP CLI usage unknown.',
    inMenu: true,
  },

  // Goal & Flow
  {
    command: 'goal',
    category: 'Goal & Flow',
    description: 'Set, inspect, pause, resume or clear session goal',
    usage: '/goal [objective | status | add <item> | remove <n> | pause | resume | clear]',
    detail: 'Tracks a persistent session goal and success criteria across compaction and turns.',
    inMenu: true,
  },
  {
    command: 'plan',
    category: 'Goal & Flow',
    description: 'Inspect and plan without making changes',
    usage: '/plan <request>',
    detail:
      'Runs a read-only planning turn. A plan alone never writes files, runs commands, or mutates the timeline.',
    inMenu: true,
  },
  {
    command: 'tasks',
    category: 'Goal & Flow',
    description: 'View or update the live task checklist',
    usage: '/tasks [add <item> | done <n> | clear]',
    detail: 'Shows the current task checklist maintained during coding and editing sessions.',
    inMenu: true,
  },
  {
    command: 'btw',
    category: 'Goal & Flow',
    description: 'Ask a quick isolated side question',
    usage: '/btw <question>',
    detail:
      'Answers from a read-only snapshot even while a main turn is busy. Never mutates history, timeline, or workspace.',
    inMenu: true,
  },
  {
    command: 'queue',
    aliases: ['q'],
    category: 'Goal & Flow',
    description: 'Queue, list, edit, reorder or clear follow-ups',
    usage: '/queue [<text> | list | edit <n> <text> | move <from> <to> | remove <n> | clear]',
    detail:
      'Queues follow-up prompts to run automatically when the active turn completes. Alias: /q.',
    inMenu: true,
  },
  {
    command: 'steer',
    aliases: ['s'],
    category: 'Goal & Flow',
    description: 'Steer an active coding turn at the next safe step',
    usage: '/steer <instruction>',
    detail:
      'Delivers steering before the next loop step (or visibly queues it if the current adapter cannot steer mid-turn). Alias: /s.',
    inMenu: true,
  },
  {
    command: 'stop',
    category: 'Goal & Flow',
    description: 'Stop owned turn, coding job & pause goal',
    usage: '/stop',
    detail:
      'Cancels the active Telegram turn, stops owned coding jobs, cancels pending proposals, and pauses goal continuation.',
    inMenu: true,
  },
  {
    command: 'export',
    category: 'Goal & Flow',
    description: 'Render and send an MP4 export of the active project',
    usage: '/export [encode|draft|master]',
    detail:
      'Renders the bound desktop project into a verified MP4 in its exports folder and delivers it to this chat (auto-compressing a preview if larger than 49 MB).',
    inMenu: true,
  },

  // Approvals
  {
    command: 'approve',
    category: 'Approvals',
    description: 'Show or change approval mode (off / auto / all)',
    usage: '/approve [status | off | auto | all]',
    detail:
      'off asks Approve once for every change; auto auto-applies safe timeline additions only (destructive timeline edits and coding actions still ask Approve once); all auto-applies session-scoped timeline edits including destructive timeline edits and non-destructive coding actions (use /undo to roll back; resets on /approve off, switch, detach, or restart), while destructive coding actions still require Approve once.',
    inMenu: true,
  },
  {
    command: 'deny',
    category: 'Approvals',
    description: 'Decline the currently pending edit or action',
    usage: '/deny',
    detail:
      'Rejects the pending timeline edit or coding action without changing files or timeline.',
    inMenu: true,
  },

  // Inspect & Recovery
  {
    command: 'diff',
    category: 'Inspect & Recovery',
    description: 'Show workspace changed files and unified diff',
    usage: '/diff [path]',
    detail:
      'Shows git or checkpoint unified diff for the authorized workspace with paging for large diffs.',
    inMenu: true,
  },
  {
    command: 'jobs',
    category: 'Inspect & Recovery',
    description: 'List owned coding jobs, tails & stop controls',
    usage: '/jobs [jobId]',
    detail:
      'Inspects running or recent workspace command jobs, output tails, and lets you stop owned jobs.',
    inMenu: true,
  },
  {
    command: 'history',
    category: 'Inspect & Recovery',
    description: 'Browse recent turns in this shared session',
    usage: '/history [count]',
    detail:
      'Shows recent saved user and assistant messages from this shared session (paged if long).',
    inMenu: true,
  },
  {
    command: 'retry',
    category: 'Inspect & Recovery',
    description: 'Retry the last failed or interrupted prompt',
    usage: '/retry',
    detail:
      'Explicitly re-runs only the last failed/interrupted prompt; refuses if the previous action already committed.',
    inMenu: false,
  },
  {
    command: 'undo',
    category: 'Inspect & Recovery',
    description: 'Preview and restore latest code checkpoint or edit',
    usage: '/undo',
    detail:
      'Previews exact files/diff or timeline receipt before restoring, checking for conflicts so external work is never overwritten.',
    inMenu: true,
  },
  {
    command: 'help',
    category: 'Sessions',
    description: 'Show available JoyCode commands',
    usage: '/help [command]',
    detail: 'Displays grouped JoyCode Telegram commands or detailed usage for a specific command.',
    inMenu: true,
  },
]);

const COMMAND_BY_CANONICAL = new Map<string, JoyCodeTelegramCommandSpec>();
const ALIAS_TO_CANONICAL = new Map<string, string>();

for (const spec of JOYCODE_TELEGRAM_COMMAND_SPECS) {
  COMMAND_BY_CANONICAL.set(spec.command, spec);
  ALIAS_TO_CANONICAL.set(spec.command, spec.command);
  for (const alias of spec.aliases ?? []) {
    ALIAS_TO_CANONICAL.set(alias, spec.command);
  }
}

/** Resolves a slash command (with or without leading `/`, including aliases) to its canonical name. */
export function resolveCanonicalTelegramCommand(rawCommand: string): string | undefined {
  const clean = rawCommand.replace(/^\//, '').trim().toLowerCase();
  return ALIAS_TO_CANONICAL.get(clean);
}

export function getTelegramCommandSpec(rawCommand: string): JoyCodeTelegramCommandSpec | undefined {
  const canonical = resolveCanonicalTelegramCommand(rawCommand);
  return canonical !== undefined ? COMMAND_BY_CANONICAL.get(canonical) : undefined;
}

/** Auto-generated Telegram Bot API `setMyCommands` payload derived directly from the registry. */
export const GENERATED_TELEGRAM_BOT_COMMANDS: readonly {
  readonly command: string;
  readonly description: string;
}[] = Object.freeze(
  JOYCODE_TELEGRAM_COMMAND_SPECS.filter((s) => s.inMenu).map((s) => ({
    command: s.command,
    description: s.description.slice(0, 256),
  })),
);

const CATEGORY_ORDER: readonly TelegramCommandCategory[] = [
  'Sessions',
  'Model & Context',
  'Goal & Flow',
  'Approvals',
  'Inspect & Recovery',
];

/** Renders either full grouped help or contextual help for a single command. */
export function renderTelegramHelp(topic?: string): {
  readonly plain: string;
  readonly html: string;
} {
  const cleanTopic = topic?.trim();
  if (cleanTopic && cleanTopic.length > 0) {
    const spec = getTelegramCommandSpec(cleanTopic);
    if (!spec) {
      const msg = `Unknown command "${cleanTopic}". Send /help to see all commands.`;
      return { plain: msg, html: escapeTelegramHtml(msg) };
    }
    const aliasLine =
      spec.aliases && spec.aliases.length > 0
        ? `Aliases: ${spec.aliases.map((a) => `/${a}`).join(', ')}`
        : undefined;
    const plain = [
      `Help · /${spec.command}`,
      `Usage: ${spec.usage}`,
      ...(aliasLine ? [aliasLine] : []),
      spec.detail,
    ].join('\n');
    const html = [
      `<b>Help · /${escapeTelegramHtml(spec.command)}</b>`,
      `<b>Usage:</b> <code>${escapeTelegramHtml(spec.usage)}</code>`,
      ...(aliasLine ? [`<b>${escapeTelegramHtml(aliasLine)}</b>`] : []),
      escapeTelegramHtml(spec.detail),
    ].join('\n');
    return { plain, html };
  }

  const plainLines: string[] = ['JOY Code · Remote Control'];
  const htmlLines: string[] = ['<b>JOY Code · Remote Control</b>'];
  for (const cat of CATEGORY_ORDER) {
    const specs = JOYCODE_TELEGRAM_COMMAND_SPECS.filter((s) => s.category === cat);
    if (specs.length === 0) continue;
    plainLines.push('', cat);
    htmlLines.push('', `<b>${escapeTelegramHtml(cat)}</b>`);
    for (const s of specs) {
      const aliasSuffix =
        s.aliases && s.aliases.length > 0 ? ` (${s.aliases.map((a) => `/${a}`).join(', ')})` : '';
      plainLines.push(`• /${s.command}${aliasSuffix} — ${s.description}`);
      htmlLines.push(
        `• <code>/${escapeTelegramHtml(s.command)}</code>${escapeTelegramHtml(aliasSuffix)} — ${escapeTelegramHtml(s.description)}`,
      );
    }
  }
  plainLines.push('', 'Tip: send /help <command> for exact syntax.');
  htmlLines.push('', '<i>Tip: send <code>/help &lt;command&gt;</code> for exact syntax.</i>');
  return { plain: plainLines.join('\n'), html: htmlLines.join('\n') };
}
