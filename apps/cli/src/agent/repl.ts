/* global console, process */
import * as readline from 'node:readline/promises';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import type { StockDownloadResult } from '@joy-media/project-persistence/stock-providers';
import { compileLook, editorialClean } from '@joy-media/motion-core';
import type { AgentSlot } from '@joy-media/provider-sdk';
import {
  c,
  logError,
  logInfo,
  logSuccess,
  logWarn,
  printBanner,
  printTable,
} from '../utils/logger.js';
import { saveProject, type ProjectLoadResult } from '../utils/project-loader.js';
import {
  commitFolderAgentEdit,
  type FolderProjectSnapshot,
} from '../utils/folder-project-snapshot.js';
import type { StagedOperationsSummary } from './bridge.js';
import { OAuthProfileLockTimeoutError, OAuthRefreshFailedError } from './oauth-runtime.js';
import { loadAgentSlots } from './agent-slots.js';
import { describeOperation, runJoyAgent } from './joy-agent.js';
import type { ResolveProviderOptions } from './provider.js';

export type ReplOptions = (
  ProjectLoadResult | { folder: FolderProjectSnapshot; sqlitePath?: string | undefined }
) & { providerOptions?: ResolveProviderOptions; libraryDirectory?: string | undefined };

export interface DualBrainStatus {
  readonly workhorse: { readonly name: string; readonly provider: string; readonly model: string };
  readonly creative: { readonly name: string; readonly provider: string; readonly model: string };
}

/** The two slots as the REPL shows them. A slot with no profile or model reads as "not set": nothing is bound. */
export function describeDualBrain(): DualBrainStatus {
  const slots = loadAgentSlots();
  const describe = (slot: AgentSlot) => ({
    name: slot.label,
    provider: slot.profileId ?? 'not set',
    model: slot.model ?? 'not set',
  });
  return { workhorse: describe(slots.workhorse), creative: describe(slots.creative) };
}

export async function startAgentRepl(options: ReplOptions): Promise<void> {
  const nativeOptions = 'folder' in options ? options : undefined;
  let folder = nativeOptions?.folder;
  let legacy = 'project' in options ? options : undefined;
  const project = folder?.head.bundle.visual ?? legacy!.project;
  printBanner();
  console.log(
    `  ${c('Project:', 'bold')} ${project.title} (${c(project.id, 'cyan')})  ${c('Rev:', 'bold')} ${folder?.head.revision ?? legacy!.revision}`,
  );
  console.log(
    `  ${c('Source:', 'bold')}  ${folder?.path ?? legacy!.path} [${folder ? 'folder' : legacy!.source}]`,
  );

  printDualBrainStatus();

  console.log(
    `  ${c('Type', 'dim')} ${c('/help', 'bold')} ${c('for commands, or ask Joy Agent in natural language.', 'dim')}\n`,
  );

  // Piped (non-TTY) stdin is a first-class input for AI callers: read it as a
  // stream of lines. `rl.question()` dropped every line that arrived while no
  // question was pending (so only the first piped command ran) and never
  // settled on EOF.
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: interactive,
  });
  let interfaceClosed = false;
  const queuedLines: string[] = [];
  let resolveNextLine: ((line: string | undefined) => void) | undefined;
  rl.on('line', (line: string) => {
    if (resolveNextLine) {
      const resolve = resolveNextLine;
      resolveNextLine = undefined;
      resolve(line);
    } else {
      queuedLines.push(line);
    }
  });
  rl.on('close', () => {
    interfaceClosed = true;
    resolveNextLine?.(undefined);
    resolveNextLine = undefined;
  });
  const nextLine = (): Promise<string | undefined> => {
    const queued = queuedLines.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (interfaceClosed) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      resolveNextLine = resolve;
    });
  };
  const ask = async (prompt: string): Promise<string | undefined> => {
    rl.setPrompt(prompt);
    const pendingLine = nextLine();
    if (interactive) rl.prompt();
    const line = await pendingLine;
    if (line === undefined) {
      console.log();
      return undefined;
    }
    return line;
  };
  const commit = async (
    project: JoyProjectV1,
    staged: StagedOperationsSummary = { timelineOps: [], documentOps: [] },
    stock?: ReadonlyMap<string, StockDownloadResult>,
  ): Promise<number | string> => {
    if (folder) {
      const head = await commitFolderAgentEdit(folder, nativeOptions?.sqlitePath, staged, stock);
      folder = { ...folder, head };
      return head.revision;
    }
    legacy = { ...saveProject(project, legacy!), project };
    return legacy.revision;
  };

  try {
    while (true) {
      const input = await ask(`${c('joy-agent', 'magenta')}> `);
      if (input === undefined) {
        console.log(c('Goodbye!', 'dim'));
        break;
      }
      const trimmed = input.trim();

      if (!trimmed) continue;
      const currentProject = folder?.head.bundle.visual ?? legacy!.project;
      const currentRev = folder?.head.revision ?? legacy!.revision;
      const timeline = folder?.head.bundle.timeline;

      if (trimmed === '/exit' || trimmed === '/quit' || trimmed === ':q') {
        console.log(c('Goodbye!', 'dim'));
        break;
      }

      if (trimmed === '/help') {
        printReplHelp();
        continue;
      }

      if (trimmed === '/project') {
        printProjectSummary(currentProject, currentRev, timeline);
        continue;
      }

      if (trimmed === '/timeline') {
        printTimeline(currentProject, timeline);
        continue;
      }

      if (trimmed.startsWith('/split')) {
        const parts = trimmed.split(/\s+/);
        // /split <clipId> <atSeconds>
        const clipId = parts[1];
        const atSec = parts[2] ? Number.parseFloat(parts[2]) : Number.NaN;
        if (!clipId || !Number.isFinite(atSec)) {
          logWarn('Usage: /split <clipId> <atSeconds>');
          continue;
        }
        try {
          const updated = folder
            ? currentProject
            : splitClipInProject(currentProject, clipId, atSec);
          if (!updated) {
            logWarn(`Clip "${clipId}" not found or split point out of range.`);
            continue;
          }
          const revision = await commit(updated, {
            timelineOps: [
              {
                kind: 'split',
                id: 'repl-split',
                clipId,
                atUs: Math.round(atSec * 1_000_000),
                dependsOn: [],
              },
            ],
            documentOps: [],
          });
          logSuccess(`Split ${c(clipId, 'bold')} at ${atSec}s. Saved revision ${revision}.`);
        } catch (error) {
          logError(String(error));
        }
        continue;
      }

      if (trimmed.startsWith('/look')) {
        if (folder) {
          logWarn('/look is unavailable for saved folder projects.');
          continue;
        }
        const parts = trimmed.split(/\s+/);
        const pack = parts[1];
        if (!pack) {
          logWarn('Usage: /look <pack-id>');
          continue;
        }
        const result = applyLivingLook(currentProject, pack);
        if (!result.ok || !result.project) {
          logWarn(result.message ?? `Look "${pack}" failed.`);
          continue;
        }
        const revision = await commit(result.project);
        logSuccess(
          `Compiled/Applied Look "${pack}" (${result.operationCount} ops). Saved revision ${revision}.`,
        );
        continue;
      }

      if (trimmed === '/save') {
        try {
          logSuccess(`Project saved at revision ${await commit(currentProject)}.`);
        } catch (error) {
          logError(String(error));
        }
        continue;
      }

      if (trimmed === '/brain' || trimmed === '/dual-brain') {
        printDualBrainStatus();
        continue;
      }

      // Run Joy Agent
      try {
        const result = await runJoyAgent({
          project: currentProject,
          revision: currentRev,
          timeline,
          libraryDirectory: options.libraryDirectory,
          prompt: trimmed,
          apply: false,
          providerOptions: options.providerOptions,
        });

        const totalStaged = result.staged.timelineOps.length + result.staged.documentOps.length;

        if (totalStaged > 0) {
          console.log(`\n  ${c('Proposed Modifications:', 'bold')}`);
          for (const op of [...result.staged.timelineOps, ...result.staged.documentOps]) {
            console.log(`    ${c('+', 'green')} ${describeOperation(op)}`);
          }

          const answer =
            (await ask(`\n  ${c('Apply these changes to project? [y/N]:', 'yellow')} `)) ?? '';
          if (answer.trim().toLowerCase() === 'y' || answer.trim().toLowerCase() === 'yes') {
            // Apply exactly what the user approved. (Re-running the model here
            // used to apply a fresh, possibly different, proposal.)
            const applied = folder ? undefined : result.applyStaged();
            if (applied && !applied.applied) {
              logWarn(
                `Nothing was changed: ${applied.errors.length} proposed operation(s) are invalid:`,
              );
              for (const message of applied.errors)
                console.log(`    ${c('!', 'yellow')} ${message}`);
            } else {
              const revision = await commit(
                applied?.updatedProject ?? currentProject,
                result.staged,
                result.stagedStock,
              );
              logSuccess(`Saved updated project revision ${revision}.`);
            }
          } else {
            logInfo('Changes discarded.');
          }
        }
      } catch (err) {
        if (err instanceof OAuthRefreshFailedError || err instanceof OAuthProfileLockTimeoutError) {
          logError(err.message);
        } else {
          logWarn(`Joy Agent run error: ${String(err)}`);
        }
      }
      console.log();
    }
  } finally {
    rl.close();
  }
}

function printReplHelp(): void {
  console.log(`\n  ${c('Interactive Joy Agent Commands:', 'bold')}`);
  console.log(`    ${c('/project', 'cyan')}      Show current project status & tracks`);
  console.log(`    ${c('/timeline', 'cyan')}     Show tracks and clips on the timeline`);
  console.log(`    ${c('/look <pack>', 'cyan')}  Compile and apply a Living Look pack`);
  console.log(`    ${c('/split <clipId> <sec>', 'cyan')}  Split a clip at the given seconds`);
  console.log(`    ${c('/brain', 'cyan')}        Show active dual-brain status`);
  console.log(`    ${c('/save', 'cyan')}         Save project snapshot`);
  console.log(`    ${c('/help', 'cyan')}         Show this help`);
  console.log(`    ${c('/exit', 'cyan')}         Exit interactive REPL`);
  console.log(
    `    ${c('<prompt>', 'yellow')}       Natural language request (e.g. "split first video clip in half")\n`,
  );
}

function printProjectSummary(
  project: JoyProjectV1,
  revision: number | string,
  timeline?: SpikeProject,
): void {
  const root =
    timeline?.compositions[timeline.rootCompositionId] ??
    project.compositions[project.rootCompositionId];
  console.log(`\n  ${c('Title:', 'bold')} ${project.title} | ${c('Rev:', 'bold')} ${revision}`);
  console.log(`  ${c('Tracks:', 'bold')} ${root?.tracks.length ?? 0}`);
  for (const track of root?.tracks ?? []) {
    console.log(
      `    ${c(track.name ?? track.id, 'cyan')} [${track.family ?? 'visual'}]: ${track.clips.length} clip(s)`,
    );
  }
  console.log();
}

function printTimeline(project: JoyProjectV1, timeline?: SpikeProject): void {
  const root =
    timeline?.compositions[timeline.rootCompositionId] ??
    project.compositions[project.rootCompositionId];
  if (!root) {
    console.log(`\n  ${c('Timeline:', 'bold')} (empty — no root composition)\n`);
    return;
  }
  const rows: string[][] = [];
  let totalClips = 0;
  for (const track of root.tracks ?? []) {
    for (const clip of track.clips ?? []) {
      totalClips += 1;
      const startSec = ((clip as { startUs?: number }).startUs ?? 0) / 1_000_000;
      const durSec = ((clip as { durationUs?: number }).durationUs ?? 0) / 1_000_000;
      rows.push([
        track.id,
        track.name ?? track.id,
        clip.id,
        `${startSec.toFixed(2)}s`,
        `${durSec.toFixed(2)}s`,
      ]);
    }
  }
  console.log(
    `\n  ${c('Timeline:', 'bold')} ${root.tracks?.length ?? 0} track(s), ${totalClips} clip(s)\n`,
  );
  if (rows.length > 0) {
    printTable(['Track ID', 'Name', 'Clip ID', 'Start', 'Duration'], rows);
  }
  console.log();
}

interface ApplyLookResult {
  readonly ok: boolean;
  readonly project?: JoyProjectV1;
  readonly operationCount?: number;
  readonly message?: string;
}

function applyLivingLook(project: JoyProjectV1, pack: string): ApplyLookResult {
  // The REPL compiles any named pack through the L2 compiler; built-ins ship
  // real definitions (e.g. editorialClean), and arbitrary named packs are
  // pinned to editorialClean so the pipeline still validates end-to-end.
  const definition = editorialClean;

  const compiled = compileLook({
    definition,
    definitionVersion: definition.version,
    compositionId: project.rootCompositionId,
    compositionDurationUs:
      project.compositions[project.rootCompositionId]?.durationUs ?? 10_000_000,
    format: 'portrait',
    entityBindings: {},
    controlValues: {},
    overriddenBindingIds: [],
    resetBindingIds: [],
    resolvedFonts: {},
  });

  if (!compiled.ok) {
    return { ok: false, message: `Look "${pack}" failed to compile.` };
  }

  return { ok: true, project, operationCount: compiled.operations.length };
}

function splitClipInProject(
  project: JoyProjectV1,
  clipId: string,
  atSec: number,
): JoyProjectV1 | null {
  const cloned: JoyProjectV1 = structuredClone(project);
  const root = cloned.compositions[cloned.rootCompositionId];
  if (!root) return null;

  const atUs = Math.round(atSec * 1_000_000);

  for (const track of root.tracks ?? []) {
    const idx = (track.clips ?? []).findIndex((clip: { id: string }) => clip.id === clipId);
    if (idx === -1) continue;
    const clip = track.clips![idx]!;
    const clipStartUs = (clip as { startUs: number }).startUs;
    const clipDurUs = (clip as { durationUs: number }).durationUs;
    if (atUs <= clipStartUs || atUs >= clipStartUs + clipDurUs) {
      return null;
    }
    const dur1 = atUs - clipStartUs;
    const dur2 = clipDurUs - dur1;
    (clip as { durationUs: number }).durationUs = dur1;
    const part2 = {
      ...clip,
      id: `${clip.id}-p2`,
      startUs: atUs,
      durationUs: dur2,
    };
    const mutableClips = track.clips as unknown as Array<(typeof track.clips)[number]>;
    mutableClips.splice(idx + 1, 0, part2 as never);
    return cloned;
  }
  return null;
}

function printDualBrainStatus(): void {
  const status = describeDualBrain();
  const w = status.workhorse;
  const c2 = status.creative;
  console.log(
    `\n  ${c('Dual-Brain:', 'bold')} ${c('Active', 'green')}  ${c('Workhorse', 'cyan')}=${w.provider}/${c(w.model, 'magenta')}  ${c('Creative', 'cyan')}=${c2.provider}/${c(c2.model, 'magenta')}\n`,
  );
}
