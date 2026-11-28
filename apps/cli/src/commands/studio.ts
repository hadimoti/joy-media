import * as readline from 'node:readline/promises';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJoyEditorOperationDescriptor } from '@joy-media/agent-tools';
import { listTransitionShaders, LEGACY_TRANSITION_ALIASES } from '@joy-media/transition-shaders';
import {
  speechStatusFromEnvironment,
  speechStatusSummaryLines,
} from '@joy-media/worker/speech-status';
import {
  listSavedProjectHeads,
  readSavedProjectHead,
} from '@joy-media/project-persistence/desktop';
import type { CliFlags, parseStudioEditArguments } from '../cli.js';
import { getDefaultSqlitePath } from '../utils/config.js';
import { handleProfileStudio } from './profile-studio.js';
import { handleAssetsImport } from './assets-import.js';
import { handleCaptionCommand } from './caption-cmd.js';
import { handleEditCommand } from './edit-cmd.js';
import { handleMonitorFrameCommand } from './monitor-frame.js';
import { handleRenderEncodeCommand } from './render-encode.js';
import { handleSavedTimelineQuery } from './saved-timeline-query.js';
import { handleSavedGraphCommand } from './saved-graph-cmd.js';
import { inspectSavedScene, sceneInspectionLines } from './scene-cmd.js';
import { handleSpeechCommand, signalSpeechCommand } from './speech-command.js';
import { packSavedProjectPackage } from './project-package-pack.js';
import {
  inspectProjectPackageFile,
  ProjectPackageInspectionError,
} from './project-package-inspect.js';
import { ProjectPackageUnpackError, unpackProjectPackageFile } from './project-package-unpack.js';
import {
  FIRST_PARTY_WORKFLOW_EXECUTION_LIMITATION,
  inspectFirstPartyWorkflowInfo,
  listFirstPartyWorkflowInfo,
} from './workflow-cmd.js';

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const MEDIA_LABELS = { audio: 'Audio', image: 'Image', video: 'Video' } as const;
const IMPORT_LABELS = {
  audio: 'PCM WAV audio',
  image: 'static PNG image',
  video: 'H.264 MP4 video',
};
const SAFE_TRANSITION_DISPLAY_TYPES = new Set([
  ...listTransitionShaders().map((entry) => entry.id),
  ...Object.keys(LEGACY_TRANSITION_ALIASES),
  'unknown',
]);
const ACTIONS = [
  'looks',
  'title',
  'import',
  'place',
  'timeline',
  'transitions',
  'transition-keyframes',
  'tracks',
  'graph',
  'scene',
  'package',
  'validate-package',
  'unpack-package',
  'workflow',
  'speech status',
  'speech transcribe',
  'speech synthesize',
  'cues',
  'keyframes',
  'appearance-keyframes',
  'effects',
  'edit',
  'apply',
  'discard',
  'undo',
  'frame',
  'encode',
  'help',
  'quit',
] as const;
type Action = (typeof ACTIONS)[number];

export interface StudioIo {
  readonly input: NodeJS.ReadableStream & { isTTY?: boolean };
  readonly output: NodeJS.WritableStream & { isTTY?: boolean; columns?: number };
}

interface StudioPreparedPlan {
  readonly path: string;
  readonly reference: string;
  readonly baseRevision: string;
  readonly summary: string;
}

/** Interactive local editor. Saved project writes go through the native edit/render authorities. */
export async function handleStudioCommand(
  args: string[],
  flags: CliFlags,
  parseEditArguments: typeof parseStudioEditArguments,
  io: StudioIo = { input: process.stdin, output: process.stdout },
): Promise<number> {
  if (flags.desktopProfile !== undefined) return handleProfileStudio(args, flags, io);
  if (args[0] === 'speech') return handleSpeechCommand(args.slice(1), flags);
  let projectId = flags.project;
  if (
    args.length !== 0 ||
    flags.json ||
    flags.apply === true ||
    flags.idempotencyKey !== undefined ||
    flags.expectedPackageDigest !== undefined ||
    flags.output !== undefined ||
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
  const contract = createJoyEditorOperationDescriptor();
  const preparedOperations = [...contract.operations, ...contract.nativeOnlyCli].flatMap(
    ({ id, preparedCli }) => {
      if (!preparedCli) return [];
      const usage = preparedCli.prepare
        .slice(`joy-media edit prepare ${id} `.length)
        .replace(/ --project <catalog-id> --json$/u, '');
      return [{ id, usage }];
    },
  );
  const rl = readline.createInterface({
    input: io.input,
    output: io.output,
    terminal: true,
    historySize: 64,
    completer: (line) => {
      const editPrefix = /^edit\s+(\S*)$/iu.exec(line.trimStart())?.[1];
      if (editPrefix !== undefined) {
        return [
          preparedOperations
            .filter(({ id }) => id.toLowerCase().startsWith(editPrefix.toLowerCase()))
            .map(({ id }) => `edit ${id}`),
          line,
        ];
      }
      const matches = [...ACTIONS, '/help', '/history', '/search', '/quit'].filter((action) =>
        action.startsWith(line.trim().toLowerCase()),
      );
      return [matches, line];
    },
  });
  const width = () => Math.max(40, Math.min(120, io.output.columns ?? 80));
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
    signalSpeechCommand('SIGINT');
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
  let activePlan: StudioPreparedPlan | undefined;
  let undoPlan: StudioPreparedPlan | undefined;
  const importedAssetIds: string[] = [];
  const planDirectories: string[] = [];
  const savePlan = async (plan: object): Promise<string> => {
    const directory = await mkdtemp(join(tmpdir(), 'joy-studio-'));
    planDirectories.push(directory);
    const path = join(directory, 'plan.json');
    await writeFile(path, JSON.stringify(plan), { encoding: 'utf8', flag: 'wx' });
    return path;
  };
  const history: string[] = [];
  try {
    projectId ??= await pickStudioProject(database, ask, say);
    if (projectId === undefined) return interrupted ? 130 : 0;
    let head = readSavedProjectHead(database, projectId);
    if (head === undefined) {
      say('The saved local project was not found.');
      return 1;
    }
    const baseFlags = {
      ...flags,
      project: projectId,
      sqlitePath: database,
      json: false,
      machine: {
        ...flags.machine,
        signal:
          flags.machine === undefined
            ? cancellation.signal
            : AbortSignal.any([cancellation.signal, flags.machine.signal]),
      },
    };
    printHeader(say, width(), `${head.bundle.visual.title} (${projectId})`, head.revision);
    say('Local project authority. Type /help for actions.');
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
          'Actions: speech status — report local speech preflight without dispatch; speech transcribe / speech synthesize - run explicitly configured local speech and save a new output; title — prepare a clean title; import — import PCM WAV, static PNG, or H.264 MP4; place — review an imported media placement; package [path] — save a Desktop-editable .joyproject.json package; validate-package [path] — read-only validate a package; unpack-package [path] — review, then import a package as a new project; timeline — inspect saved items; transitions — inspect saved presets, controls and removal eligibility; transition-keyframes <id> <parameter> — inspect saved transition-local keys; tracks — inspect native track rows and statuses; graph — inspect saved workflow topology; scene inspect [id] — inspect saved 3D scene state and preview limits; workflow list / workflow inspect <id> — inspect bundled first-party definitions; cues [clip-id] — list caption IDs, text and timing; keyframes <object-id> [opacity|x|y|scaleX|scaleY|rotationDeg] — list saved keys and exact times; effects <clip-id> <track-id> or --object <id> — list ordered effect IDs and parameters; appearance-keyframes <clip-id> <track-id> <color-property> or <clip-id> <track-id> <effect-instance-id> <parameter> — list saved appearance keys; appearance-keyframes output <property> or --object <id> <effect> <param> — inspect output/object keys; edit — list and prepare native edit operations; apply / discard — handle the reviewed plan; undo — undo; frame — save a PNG of the current saved revision; encode — verified MP4; /search <word>; /history; ↑ history; Tab completes; quit.',
        );
        continue;
      }
      if (action === 'speech status') {
        for (const line of speechStatusSummaryLines(speechStatusFromEnvironment(process.env)))
          say(line);
        continue;
      }
      if (action === 'speech transcribe' || action === 'speech synthesize') {
        const tokens = studioEditTokens(value.replace(/^speech\s+/iu, ''));
        if (tokens === undefined) {
          say('Use speech transcribe or synthesize followed by valid quoted arguments.');
          continue;
        }
        try {
          const parsed = parseEditArguments(tokens, [
            'asset',
            'language',
            'speech-model',
            'text-file',
            'consent',
            'library-reference',
            'purpose',
            'output',
            'start',
            'end',
          ]);
          const current = readSavedProjectHead(database, projectId);
          if (current === undefined) {
            say('The saved local project was not found.');
            continue;
          }
          const result = await captureConsoleAsync(() =>
            handleSpeechCommand(parsed.positionals, {
              ...parsed.flags,
              project: projectId,
              sqlitePath: database,
              expectedRevision: current.revision,
              json: true,
            }),
          );
          if (result.code !== 0) say('Speech: ' + safeMessage(result.output));
          else {
            const receipt: unknown = JSON.parse(result.output);
            say(
              isRecord(receipt) && typeof receipt.output === 'string'
                ? 'Saved local speech output: ' + receipt.output
                : 'Speech did not return a valid output receipt.',
            );
          }
        } catch {
          say('Use speech transcribe or synthesize with supported local speech arguments.');
        }
        continue;
      }
      if (action === 'package') {
        const tokens = studioEditTokens(value.replace(/^package\s*/iu, ''));
        if (tokens === undefined || tokens.length > 1) {
          say('Use package with at most one new .joyproject.json path.');
          continue;
        }
        const destination = tokens[0] ?? (await ask('New .joyproject.json path: '))?.trim();
        if (destination === undefined || destination.length === 0) {
          say('No package path selected.');
          continue;
        }
        const packageHead = readSavedProjectHead(database, projectId);
        if (packageHead === undefined) {
          say('The saved local project was not found.');
          continue;
        }
        try {
          const result = packSavedProjectPackage(
            database,
            projectId,
            unquotePath(destination),
            packageHead.revision,
          );
          say(`Created editable project package at ${result.outputPath}.`);
          for (const warning of result.warnings) {
            say(`${warning.code}: media asset ${warning.assetId} was omitted.`);
          }
          if (result.warningsOmitted > 0) {
            say(`${result.warningsOmitted} additional media warning(s) were summarized.`);
          }
        } catch (error) {
          say(
            `Package failed safely: ${error instanceof Error ? error.message : 'local operation failed'}`,
          );
        }
        continue;
      }
      if (action === 'validate-package') {
        const tokens = studioEditTokens(value.replace(/^validate-package\s*/iu, ''));
        if (tokens === undefined || tokens.length > 1) {
          say('Use validate-package with at most one .joyproject.json path.');
          continue;
        }
        const packagePath = tokens[0] ?? (await ask('Package path to validate: '))?.trim();
        if (packagePath === undefined || packagePath.length === 0) {
          say('No package path selected.');
          continue;
        }
        try {
          const result = inspectProjectPackageFile(unquotePath(packagePath));
          say(
            `Package valid (read only): ${result.documents.compositions} compositions, ${result.documents.assets} assets, ${result.media.embedded} embedded media verified (${result.media.verifiedBytes} bytes), ${result.media.missing} missing media.`,
          );
        } catch (error) {
          say(
            `Package validation failed: ${error instanceof ProjectPackageInspectionError ? error.message : 'local validation failed'}`,
          );
        }
        continue;
      }
      if (action === 'unpack-package') {
        const tokens = studioEditTokens(value.replace(/^unpack-package\s*/iu, ''));
        if (tokens === undefined || tokens.length > 1) {
          say('Use unpack-package with at most one .joyproject.json path.');
          continue;
        }
        const packagePath = tokens[0] ?? (await ask('Project package path: '))?.trim();
        if (!packagePath) {
          say('Package import cancelled.');
          continue;
        }
        const targetProjectId = (await ask('New target project ID: '))?.trim();
        if (!targetProjectId) {
          say('Package import cancelled; project unchanged.');
          continue;
        }
        const requestKey = (await ask('Idempotency key for this import: '))?.trim();
        if (!requestKey) {
          say('Package import cancelled; project unchanged.');
          continue;
        }
        const unpackOptions = {
          packagePath: unquotePath(packagePath),
          databasePath: database,
          projectId: targetProjectId,
          requestKey,
        };
        let prepared;
        try {
          prepared = unpackProjectPackageFile({ ...unpackOptions, apply: false });
        } catch (error) {
          const message =
            error instanceof ProjectPackageUnpackError ||
            error instanceof ProjectPackageInspectionError
              ? error.message
              : 'The package could not be safely prepared.';
          say(`Package preparation failed safely: ${message}`);
          continue;
        }
        say(
          `Package import ready for new project ${prepared.projectId}: ${prepared.media.embedded} embedded media verified (${prepared.media.verifiedBytes} bytes), ${prepared.media.missing} missing media.`,
        );
        say(`Reviewed package digest ${prepared.contentDigest}.`);
        const choice = (await ask('Apply this exact package import? Type apply or discard: '))
          ?.trim()
          .toLowerCase();
        if (choice !== 'apply') {
          say(
            choice === 'discard'
              ? 'Package import discarded; project unchanged.'
              : 'Package import not applied; project unchanged.',
          );
          continue;
        }
        let applied;
        try {
          applied = unpackProjectPackageFile({
            ...unpackOptions,
            apply: true,
            expectedPackageDigest: prepared.contentDigest,
          });
        } catch (error) {
          const message =
            error instanceof ProjectPackageUnpackError ||
            error instanceof ProjectPackageInspectionError
              ? error.message
              : 'The package import could not be safely applied.';
          say(`Package import failed safely: ${message}`);
          continue;
        }
        if (
          applied.kind !== 'project-package-unpacked' ||
          applied.resultingRevision === undefined
        ) {
          say('The package import did not return a saved project receipt.');
          continue;
        }
        let currentRevision: string | undefined;
        try {
          currentRevision = readSavedProjectHead(database, targetProjectId)?.revision;
        } catch {
          // The durable import receipt remains authoritative if this optional readback fails.
        }
        if (currentRevision === undefined) {
          say(
            `Import receipt confirmed for ${targetProjectId} at saved revision ${applied.resultingRevision}; the current target revision could not be read back.`,
          );
        } else if (currentRevision !== applied.resultingRevision) {
          say(
            `Import receipt confirmed for ${targetProjectId} at saved revision ${applied.resultingRevision}; the target has since advanced to ${currentRevision}.`,
          );
        } else {
          say(
            `Imported editable package as new project ${targetProjectId}; saved revision ${applied.resultingRevision}.`,
          );
        }
        continue;
      }
      if (action === 'cues') {
        const tokens = studioEditTokens(value.replace(/^cues\s*/iu, ''));
        if (tokens === undefined || tokens.length > 1) {
          say('Use cues with at most one caption clip ID.');
          continue;
        }
        const clipId = tokens[0] ?? (await ask('Caption clip ID: '))?.trim();
        if (clipId === undefined || clipId.length === 0) {
          say('No caption clip selected.');
          continue;
        }
        const queryHead = readSavedProjectHead(database, projectId);
        if (queryHead === undefined) {
          say('The saved local project was not found.');
          continue;
        }
        const result = await captureConsoleAsync(() =>
          handleCaptionCommand(['cues'], {
            ...baseFlags,
            clip: clipId,
            json: true,
            expectedRevision: queryHead.revision,
          }),
        );
        showCaptionCues(result, say);
        continue;
      }
      if (action === 'looks') {
        const tokens = studioEditTokens(value.replace(/^looks\s*/iu, ''));
        if (tokens === undefined || tokens.length > 1) {
          say('Use looks with at most one saved instance ID.');
          continue;
        }
        const result = await captureConsoleAsync(() =>
          handleEditCommand(['looks', ...tokens], { ...baseFlags, json: true }),
        );
        if (result.code !== 0) say('Could not read Looks: ' + safeMessage(result.output));
        else {
          const resultValue: unknown = JSON.parse(result.output);
          if (
            isRecord(resultValue) &&
            Array.isArray(resultValue.packs) &&
            Array.isArray(resultValue.instances)
          ) {
            for (const entry of resultValue.packs)
              if (isRecord(entry) && isRecord(entry.definition)) {
                say(String(entry.definition.id) + ' · ' + String(entry.definition.title));
                if (Array.isArray(entry.definition.slots))
                  say(
                    '  Slots: ' +
                      entry.definition.slots
                        .filter(isRecord)
                        .map(
                          (slot) => String(slot.id) + (slot.required === true ? ' (required)' : ''),
                        )
                        .join(', '),
                  );
                if (Array.isArray(entry.definition.controls))
                  say(
                    '  Controls: ' +
                      entry.definition.controls
                        .filter(isRecord)
                        .map(
                          (control) => String(control.id) + '=' + JSON.stringify(control.default),
                        )
                        .join(', '),
                  );
              }
            for (const instance of resultValue.instances)
              if (isRecord(instance))
                say(
                  String(instance.id) +
                    ' · ' +
                    String(instance.definitionId) +
                    (instance.orphaned === true ? ' · rebind or detach' : ''),
                );
          }
        }
        continue;
      }
      if (action === 'keyframes') {
        const tokens = studioEditTokens(value.replace(/^keyframes\s*/iu, ''));
        if (tokens === undefined || tokens.length > 2) {
          say(
            'Use keyframes with one root visual object ID and an optional property: opacity, x, y, scaleX, scaleY, or rotationDeg.',
          );
          continue;
        }
        const objectId = tokens[0] ?? (await ask('Visual object ID: '))?.trim();
        if (!objectId) {
          say('No visual object selected.');
          continue;
        }
        const queryHead = readSavedProjectHead(database, projectId);
        if (queryHead === undefined) {
          say('The saved local project was not found.');
          continue;
        }
        const result = await captureConsoleAsync(() =>
          handleEditCommand(['keyframes'], {
            ...baseFlags,
            object: objectId,
            property: tokens[1] ?? 'opacity',
            json: true,
            expectedRevision: queryHead.revision,
          }),
        );
        showPropertyKeyframes(result, say);
        continue;
      }
      if (action === 'appearance-keyframes') {
        const tokens = studioEditTokens(value.replace(/^appearance-keyframes\s*/iu, ''));
        if (
          tokens === undefined ||
          !(
            (tokens[0] === 'output' && tokens.length === 2) ||
            (tokens[0] === '--object' && tokens.length === 4) ||
            (tokens[0] !== '--object' && (tokens.length === 3 || tokens.length === 4))
          )
        ) {
          say(
            'Use appearance-keyframes <clip> <track> <property>, <clip> <track> <effect> <param>, output <property>, or --object <id> <effect> <param>.',
          );
          continue;
        }
        const queryHead = readSavedProjectHead(database, projectId);
        if (queryHead === undefined) {
          say('The saved local project was not found.');
          continue;
        }
        const result = await captureConsoleAsync(() =>
          handleEditCommand(['appearance-keyframes'], {
            ...baseFlags,
            json: true,
            ...(tokens[0] === 'output' && tokens.length === 2
              ? { scope: 'output', property: tokens[1] }
              : tokens[0] === '--object'
                ? { object: tokens[1], effectInstance: tokens[2], param: tokens[3] }
                : {
                    clip: tokens[0],
                    track: tokens[1],
                    ...(tokens.length === 4
                      ? { effectInstance: tokens[2], param: tokens[3] }
                      : { property: tokens[2] }),
                  }),
            expectedRevision: queryHead.revision,
          }),
        );
        if (result.code !== 0) {
          say('Could not inspect appearance keyframes: ' + safeMessage(result.output));
          continue;
        }
        try {
          const parsed = JSON.parse(result.output) as {
            kind?: string;
            binding?: { propertyId?: string; timeDomain?: string };
            keyTimesUs?: number[];
            value?: unknown;
          };
          if (parsed.kind !== 'appearance-keyframe-list' || !Array.isArray(parsed.keyTimesUs))
            throw new Error('Incomplete appearance keyframe response.');
          say(
            'Saved appearance keys · ' +
              parsed.binding?.propertyId +
              ' · ' +
              parsed.binding?.timeDomain +
              ' time.',
          );
          say(
            parsed.keyTimesUs.length === 0
              ? 'No keys on this channel.'
              : parsed.keyTimesUs.map((time) => time / 1_000_000 + 's').join(', '),
          );
          say(JSON.stringify(parsed.value));
        } catch {
          say('The saved appearance keyframes could not be displayed.');
        }
        continue;
      }
      if (action === 'effects') {
        const tokens = studioEditTokens(value.replace(/^effects\s*/iu, ''));
        if (tokens === undefined || tokens.length > 2) {
          say('Use effects with a clip ID and track ID.');
          continue;
        }
        const objectScope = tokens[0] === '--object';
        const clipId = objectScope
          ? undefined
          : (tokens[0] ?? (await ask('Visual clip ID: '))?.trim());
        const trackId = objectScope
          ? undefined
          : (tokens[1] ?? (await ask('Visual track ID: '))?.trim());
        if (objectScope ? !tokens[1] : !clipId || !trackId) {
          say('No clip effect stack selected.');
          continue;
        }
        const queryHead = readSavedProjectHead(database, projectId);
        if (queryHead === undefined) {
          say('The saved local project was not found.');
          continue;
        }
        const result = await captureConsoleAsync(() =>
          handleEditCommand(['effects'], {
            ...baseFlags,
            ...(objectScope ? { object: tokens[1] } : { clip: clipId, track: trackId }),
            json: true,
            expectedRevision: queryHead.revision,
          }),
        );
        showClipEffects(result, say);
        continue;
      }
      if (action === 'edit') {
        const tokens = studioEditTokens(value.replace(/^edit\s*/iu, ''));
        if (tokens === undefined) {
          say('Close the quote before preparing the edit.');
          continue;
        }
        const [operationId, ...operands] = tokens;
        if (operationId === undefined) {
          say('Use edit followed by one of these local operations.');
          for (const { id, usage } of preparedOperations) say(`${id} ${usage}`);
          continue;
        }
        const operation = preparedOperations.find(
          ({ id }) => id.toLowerCase() === operationId.toLowerCase(),
        );
        if (operation === undefined) {
          say('Unknown native operation. Type edit for supported operations.');
          continue;
        }
        if (operands.length === 0) {
          say(`edit ${operation.id} ${operation.usage}`);
          continue;
        }
        if (activePlan) {
          say('Finish the reviewed plan with apply or discard before preparing another edit.');
          continue;
        }
        const current = readSavedProjectHead(database, projectId);
        if (current === undefined) {
          say('The saved local project was not found.');
          continue;
        }
        let parsedEdit: ReturnType<typeof parseStudioEditArguments>;
        try {
          const optionNames = Array.from(
            operation.usage.matchAll(/--([a-z][a-z-]*)/gu),
            (match) => match[1]!,
          );
          parsedEdit = parseEditArguments(
            operands,
            optionNames,
            operation.id.startsWith('transition.'),
          );
        } catch (error) {
          say(
            `Could not prepare edit: ${error instanceof Error ? error.message : 'Invalid arguments.'}`,
          );
          continue;
        }
        const result = await captureConsoleAsync(() =>
          handleEditCommand(['prepare', operation.id, ...parsedEdit.positionals], {
            ...parsedEdit.flags,
            project: projectId,
            sqlitePath: database,
            expectedRevision: current.revision,
            apply: false,
            json: true,
            machine: baseFlags.machine,
          }),
        );
        if (result.code !== 0) {
          say(`Could not prepare edit: ${safeMessage(result.output)}`);
          continue;
        }
        let plan: unknown;
        try {
          plan = JSON.parse(result.output);
        } catch {
          say('The edit plan could not be read. Prepare it again.');
          continue;
        }
        if (
          !isRecord(plan) ||
          !isRecord(plan.operation) ||
          typeof plan.requestKey !== 'string' ||
          typeof plan.operationDigest !== 'string' ||
          plan.baseRevision !== current.revision
        ) {
          say('The edit plan was incomplete. Prepare it again.');
          continue;
        }
        activePlan = {
          path: await savePlan(plan),
          reference: plan.requestKey,
          baseRevision: current.revision,
          summary: operation.id,
        };
        say(`Reviewed plan ${plan.requestKey} · ${operation.id} · base ${current.revision}`);
        for (const [field, value] of Object.entries(plan.operation)) {
          if (field !== 'kind') say(`${field} ${JSON.stringify(value)}`);
        }
        say('Use apply to approve this exact edit or discard to remove the plan.');
        continue;
      }
      if (action === 'graph') {
        const [, cursor, ...extra] = value.split(/\s+/u);
        if (extra.length > 0) {
          say('Use graph, or graph followed by the cursor from its previous page.');
          continue;
        }
        const result = captureConsole(() =>
          handleSavedGraphCommand(['inspect'], { ...baseFlags, cursor, limit: 20 }),
        );
        if (result.output) for (const line of result.output.split('\n')) say(line);
        else if (result.code !== 0) say('Could not inspect the saved workflow graph.');
        continue;
      }
      if (action === 'scene') {
        const tokens = studioEditTokens(value);
        if (
          tokens === undefined ||
          tokens[0] !== 'scene' ||
          (tokens[1] !== undefined && tokens[1] !== 'inspect') ||
          tokens.length > 3
        ) {
          say('Use scene inspect [saved-scene-id].');
          continue;
        }
        try {
          const result = inspectSavedScene(projectId!, tokens[2], database, undefined);
          for (const line of sceneInspectionLines(result)) say(line);
        } catch (error) {
          say(error instanceof Error ? error.message : 'The saved scene could not be inspected.');
        }
        continue;
      }
      if (action === 'workflow') {
        const tokens = studioEditTokens(value);
        if (tokens === undefined || tokens[0] !== 'workflow') {
          say('Use workflow list or workflow inspect <first-party-workflow-id>.');
          continue;
        }
        if (tokens.length === 2 && tokens[1] === 'list') {
          say('Bundled first-party workflow definitions · inspection only.');
          for (const workflow of listFirstPartyWorkflowInfo()) {
            say(
              `${workflow.id} · ${workflow.name} · v${workflow.definitionVersion} · ${workflow.nodeCount} nodes · ${workflow.approvalRequirements.length} approval points`,
            );
          }
          say(FIRST_PARTY_WORKFLOW_EXECUTION_LIMITATION);
          continue;
        }
        if (tokens.length === 3 && tokens[1] === 'inspect') {
          const workflow = inspectFirstPartyWorkflowInfo(tokens[2]!);
          if (workflow === undefined) {
            say(`No bundled first-party workflow matches “${tokens[2]}”.`);
            continue;
          }
          say(`${workflow.id} · ${workflow.name}`);
          say(
            `Definition version ${workflow.definitionVersion} · format ${workflow.formatVersion}`,
          );
          say(`Node order: ${workflow.nodeOrder.join(' → ')}`);
          say(`Node kinds: ${workflow.nodeKinds.join(', ')}`);
          say(
            `Approval points: ${workflow.approvalRequirements.map(({ nodeId, kind }) => `${nodeId}${kind === undefined ? '' : ` (${kind})`}`).join(', ') || 'none'}`,
          );
          say(
            `Runtime permissions: ${workflow.runtimeRequirements.permissions.join(', ') || 'none'}`,
          );
          say(FIRST_PARTY_WORKFLOW_EXECUTION_LIMITATION);
          continue;
        }
        say('Use workflow list or workflow inspect <first-party-workflow-id>.');
        continue;
      }
      if (action === 'timeline') {
        const queryHead = readSavedProjectHead(database, projectId);
        if (queryHead === undefined) {
          say('The saved local project was not found.');
          continue;
        }
        const trackInput = (await ask('Track ID [all]: '))?.trim();
        const startInput = (await ask('Start seconds [all]: '))?.trim();
        const endInput = (await ask('End seconds [all]: '))?.trim();
        const start = startInput ? Number(startInput) : undefined;
        const end = endInput ? Number(endInput) : undefined;
        if (
          (startInput && (start === undefined || !Number.isFinite(start) || start < 0)) ||
          (endInput && (end === undefined || !Number.isFinite(end) || end < 0))
        ) {
          say('Use non-negative start and end seconds, or leave them blank.');
          continue;
        }
        const result = captureConsole(() =>
          handleSavedTimelineQuery('timeline', [], {
            ...baseFlags,
            json: true,
            expectedRevision: queryHead.revision,
            track: trackInput || undefined,
            start,
            end,
            limit: 20,
          }),
        );
        showSavedQuery(result, 'timeline', say);
        continue;
      }
      if (action === 'tracks') {
        const queryHead = readSavedProjectHead(database, projectId);
        if (queryHead === undefined) {
          say('The saved local project was not found.');
          continue;
        }
        const result = captureConsole(() =>
          handleSavedTimelineQuery('track', [], {
            ...baseFlags,
            json: true,
            expectedRevision: queryHead.revision,
            limit: 50,
          }),
        );
        showSavedQuery(result, 'tracks', say);
        continue;
      }
      if (action === 'transition-keyframes') {
        const tokens = studioEditTokens(value.replace(/^transition-keyframes\s*/iu, ''));
        if (tokens === undefined || tokens.length !== 2) {
          say('Use transition-keyframes <transition-id> <parameter>.');
          continue;
        }
        const queryHead = readSavedProjectHead(database, projectId);
        if (queryHead === undefined) {
          say('The saved local project was not found.');
          continue;
        }
        const result = await captureConsoleAsync(() =>
          handleEditCommand(['transition-keyframes', tokens[0]!], {
            ...baseFlags,
            param: tokens[1],
            json: true,
            expectedRevision: queryHead.revision,
          }),
        );
        if (result.code !== 0) {
          say('Could not inspect transition keyframes: ' + safeMessage(result.output));
          continue;
        }
        try {
          const parsed = JSON.parse(result.output) as {
            kind?: string;
            binding?: { propertyId?: string; timeDomain?: string };
            keyTimesUs?: number[];
            value?: unknown;
          };
          if (parsed.kind !== 'transition-keyframe-list' || !Array.isArray(parsed.keyTimesUs))
            throw new Error('Incomplete transition keyframe response.');
          say(
            'Saved transition keys · ' +
              parsed.binding?.propertyId +
              ' · ' +
              parsed.binding?.timeDomain +
              ' time.',
          );
          say(
            parsed.keyTimesUs.length === 0
              ? 'No keys on this channel.'
              : parsed.keyTimesUs.map((time) => time / 1_000_000 + 's').join(', '),
          );
          say(JSON.stringify(parsed.value));
        } catch {
          say('The saved transition keyframes could not be displayed.');
        }
        continue;
      }
      if (action === 'transitions') {
        const queryHead = readSavedProjectHead(database, projectId);
        if (queryHead === undefined) {
          say('The saved local project was not found.');
          continue;
        }
        const result = await captureConsoleAsync(() =>
          handleEditCommand(['transitions'], {
            ...baseFlags,
            json: true,
            expectedRevision: queryHead.revision,
          }),
        );
        showSavedTransitions(result, say);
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
        const planResult = await captureConsoleAsync(() =>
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
        const path = await savePlan(parsed);
        activePlan = {
          path,
          reference: parsed.requestKey,
          baseRevision: parsed.baseRevision,
          summary: `add title “${content}” at ${start}s for ${duration}s`,
        };
        say(
          `Reviewed plan ${parsed.requestKey}: add title “${content}” at ${start}s for ${duration}s. Native base ${parsed.baseRevision}.`,
        );
        const choice = (await ask('Apply this exact plan? Type apply or discard: '))
          ?.trim()
          .toLowerCase();
        if (choice !== 'apply') {
          if (choice === 'discard') {
            await rm(join(path, '..'), { recursive: true, force: true });
            activePlan = undefined;
            say('Plan discarded; project unchanged.');
            continue;
          }
          say('Plan remains pending. Type apply to commit this plan or discard to remove it.');
          continue;
        }
        const applied = await captureConsoleAsync(() =>
          handleEditCommand(['apply', path], { ...baseFlags, apply: true }),
        );
        if (applied.code !== 0) {
          say(`Save failed; selection retained for retry: ${applied.output}`);
          continue;
        }
        undoPlan = activePlan;
        activePlan = undefined;
        head = readSavedProjectHead(database, projectId) ?? head;
        say(`Saved revision: ${head.revision}. ${applied.output || 'Native project updated.'}`);
        continue;
      }
      if (action === 'import') {
        if (activePlan) {
          say('Finish the reviewed plan with apply or discard before importing another asset.');
          continue;
        }
        const source = (
          await ask('Local PCM WAV, static PNG, or H.264 MP4 path (quotes optional): ')
        )?.trim();
        if (!source) {
          say('Import cancelled.');
          continue;
        }
        const importBaseRevision = head.revision;
        const imported = await captureConsoleAsync(() =>
          handleAssetsImport(['import', unquotePath(source)], {
            ...baseFlags,
            expectedRevision: importBaseRevision,
            json: true,
          }),
        );
        let receipt: unknown;
        try {
          receipt = JSON.parse(imported.output);
        } catch {
          say(`Import failed safely: ${safeMessage(imported.output)}`);
          continue;
        }
        if (
          imported.code !== 0 ||
          !isRecord(receipt) ||
          receipt.kind !== 'asset-imported' ||
          receipt.projectId !== projectId ||
          (receipt.mediaKind !== 'audio' &&
            receipt.mediaKind !== 'image' &&
            receipt.mediaKind !== 'video') ||
          typeof receipt.assetId !== 'string' ||
          typeof receipt.revision !== 'string'
        ) {
          say(`Import failed safely: ${safeMessage(imported.output)}`);
          continue;
        }
        const refreshed = readSavedProjectHead(database, projectId);
        if (
          refreshed === undefined ||
          refreshed.revision !== receipt.revision ||
          refreshed.bundle.visual.assets[receipt.assetId]?.kind !== receipt.mediaKind
        ) {
          say('The project changed during import. Refresh the project and retry.');
          continue;
        }
        head = refreshed;
        if (!importedAssetIds.includes(receipt.assetId)) importedAssetIds.push(receipt.assetId);
        const mediaLabel = IMPORT_LABELS[receipt.mediaKind];
        say(`Imported ${mediaLabel} ${String(receipt.displayName ?? '')} as ${receipt.assetId}.`);
        say(`Saved revision: ${head.revision}. Type place to review a timeline placement.`);
        continue;
      }
      if (action === 'place') {
        if (activePlan) {
          say('Finish the reviewed plan with apply or discard before preparing another placement.');
          continue;
        }
        const placementHead = readSavedProjectHead(database, projectId);
        if (placementHead === undefined) {
          say('The saved local project was not found.');
          return 1;
        }
        head = placementHead;
        const assets = importedAssetIds
          .map((id) => placementHead.bundle.visual.assets[id])
          .filter(
            (asset): asset is NonNullable<typeof asset> & { kind: keyof typeof MEDIA_LABELS } =>
              asset?.kind === 'audio' || asset?.kind === 'image' || asset?.kind === 'video',
          );
        if (assets.length === 0) {
          say('Import a PCM WAV, static PNG, or H.264 MP4 first with import.');
          continue;
        }
        if (assets.length > 1) {
          say('Imported assets');
          assets.forEach((asset, index) =>
            say(`${index + 1}. ${MEDIA_LABELS[asset!.kind]}: ${asset!.displayName} (${asset!.id})`),
          );
        }
        const assetChoice =
          assets.length > 1
            ? (await ask(`Asset number 1-${assets.length} (or q to cancel): `))?.trim()
            : undefined;
        if (assetChoice?.toLowerCase() === 'q') {
          say('Placement cancelled.');
          continue;
        }
        const selectedAsset =
          assets.length === 1
            ? assets[0]!
            : /^\d+$/u.test(assetChoice ?? '')
              ? assets[Number(assetChoice) - 1]
              : assets.find((asset) => asset?.id === assetChoice);
        if (!selectedAsset) {
          say('Choose one of the listed imported assets; project unchanged.');
          continue;
        }
        const family = selectedAsset.kind === 'audio' ? 'audio' : 'visual';
        const root =
          placementHead.bundle.timeline.compositions[
            placementHead.bundle.timeline.rootCompositionId
          ];
        const matchingTracks = root?.tracks.filter((track) => track.family === family) ?? [];
        if (matchingTracks.length === 0) {
          say(`This project has no ${family} track. Add one in Desktop, then retry place.`);
          continue;
        }
        say(
          `${MEDIA_LABELS[selectedAsset.kind]} asset: ${selectedAsset.displayName} (${selectedAsset.id}).`,
        );
        matchingTracks.forEach((track, index) => say(`${index + 1}. ${track.name} (${track.id})`));
        const trackChoice = (
          await ask(`Track number 1-${matchingTracks.length} (or q to cancel): `)
        )?.trim();
        if (trackChoice?.toLowerCase() === 'q') {
          say('Placement cancelled.');
          continue;
        }
        const track = /^\d+$/u.test(trackChoice ?? '')
          ? matchingTracks[Number(trackChoice) - 1]
          : matchingTracks.find((candidate) => candidate.id === trackChoice);
        if (!track) {
          say(`No ${family} track selected; project unchanged.`);
          continue;
        }
        const start = (await ask('Start time in seconds [0]: '))?.trim() || '0';
        const naturalDuration =
          typeof selectedAsset.descriptor?.durationUs === 'number'
            ? String(selectedAsset.descriptor.durationUs / 1_000_000)
            : '3';
        const duration =
          (await ask(`Duration in seconds [${naturalDuration}]: `))?.trim() || naturalDuration;
        const prepared = await captureConsoleAsync(() =>
          handleEditCommand(['prepare', 'timeline.insertExistingAsset'], {
            ...baseFlags,
            asset: selectedAsset.id,
            track: track.id,
            start: Number(start),
            duration: Number(duration),
            apply: false,
          }),
        );
        let parsed: unknown;
        try {
          parsed = JSON.parse(prepared.output);
        } catch {
          say(`Could not prepare placement: ${safeMessage(prepared.output)}`);
          continue;
        }
        if (
          prepared.code !== 0 ||
          !isRecord(parsed) ||
          typeof parsed.requestKey !== 'string' ||
          typeof parsed.operationDigest !== 'string' ||
          parsed.baseRevision !== placementHead.revision
        ) {
          say(`Could not prepare placement: ${safeMessage(prepared.output)}`);
          continue;
        }
        const path = await savePlan(parsed);
        activePlan = {
          path,
          reference: parsed.requestKey,
          baseRevision: parsed.baseRevision,
          summary: `place ${selectedAsset.kind} ${selectedAsset.displayName} on ${track.name} at ${start}s for ${duration}s`,
        };
        say(
          `Reviewed plan ${parsed.requestKey}: ${activePlan.summary}. Native base ${placementHead.revision}.`,
        );
        say(
          'Use apply to save this reviewed placement or discard to leave the timeline unchanged.',
        );
        continue;
      }
      if (action === 'apply') {
        if (!activePlan) {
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
        const current = readSavedProjectHead(database, projectId);
        if (current === undefined || current.revision !== activePlan.baseRevision) {
          say('This reviewed plan is stale. Discard it and prepare a fresh plan.');
          continue;
        }
        say(`Applying reviewed request ${activePlan.reference}: ${activePlan.summary}.`);
        const applied = await captureConsoleAsync(() =>
          handleEditCommand(['apply', activePlan!.path], { ...baseFlags, apply: true }),
        );
        if (applied.code !== 0) {
          say(`Save failed; the same reviewed plan remains available: ${applied.output}`);
          continue;
        }
        undoPlan = activePlan;
        activePlan = undefined;
        head = readSavedProjectHead(database, projectId) ?? head;
        say(`Saved revision: ${head.revision}.`);
        continue;
      }
      if (action === 'discard') {
        if (!activePlan) {
          say('There is no pending Studio plan to discard.');
          continue;
        }
        await rm(join(activePlan.path, '..'), { recursive: true, force: true });
        activePlan = undefined;
        say('Plan discarded; project unchanged.');
        continue;
      }
      if (action === 'undo') {
        if (activePlan) {
          say('Discard the pending plan before undoing the last applied edit.');
          continue;
        }
        const applied = undoPlan;
        if (applied === undefined) {
          say('There is no Studio edit available to undo.');
          continue;
        }
        const choice = (await ask('Undo the last Studio change? Type undo or keep: '))
          ?.trim()
          .toLowerCase();
        if (choice !== 'undo') {
          say('Kept current project.');
          continue;
        }
        say(`Undoing reviewed request ${applied.reference}.`);
        const current = readSavedProjectHead(database, projectId);
        if (current === undefined || current.revision !== head.revision) {
          say('The saved project changed after this Studio edit; undo is unavailable.');
          continue;
        }
        const result = await captureConsoleAsync(() =>
          handleEditCommand(['undo', applied.path], { ...baseFlags, apply: true }),
        );
        if (result.code !== 0) {
          say(`Undo failed; selection retained: ${result.output}`);
          continue;
        }
        undoPlan = undefined;
        head = readSavedProjectHead(database, projectId) ?? head;
        say(
          `Undo saved at revision ${head.revision}. ${result.output || 'The previous project state was restored.'}`,
        );
        continue;
      }
      if (action === 'frame') {
        const start = (await ask('Saved frame time in seconds [0]: '))?.trim();
        if (start === undefined) continue;
        const output = (await ask('New PNG destination path: '))?.trim();
        if (!output) {
          say('Frame sampling cancelled.');
          continue;
        }
        try {
          const result = await handleMonitorFrameCommand(['frame'], {
            ...baseFlags,
            apply: false,
            expectedRevision: head.revision,
            start: Number(start),
            output: unquotePath(output),
            machine: { signal: cancellation.signal },
          });
          if (interrupted) {
            say(result === 0 ? 'PNG saved before Studio closed.' : 'Studio cancelled.');
            return result === 0 ? 0 : 130;
          }
          say(result === 0 ? 'Verified PNG saved.' : 'No PNG was saved.');
        } catch (error) {
          if (!interrupted) throw error;
          say('Studio cancelled.');
          return 130;
        }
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
    if (interrupted) {
      say('Studio cancelled.');
      return 130;
    }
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
  if (/^speech\s+transcribe(?:\s|$)/u.test(normalized)) return 'speech transcribe';
  if (/^speech\s+synthesize(?:\s|$)/u.test(normalized)) return 'speech synthesize';
  if (/^edit\s/u.test(normalized)) return 'edit';
  if (/^appearance-keyframes(?:\s|$)/u.test(normalized)) return 'appearance-keyframes';
  if (/^transition-keyframes(?:\s|$)/u.test(normalized)) return 'transition-keyframes';
  if (/^looks(?:\s|$)/u.test(normalized)) return 'looks';
  if (/^effects(?:\s|$)/u.test(normalized)) return 'effects';
  if (/^graph\s/u.test(normalized)) return 'graph';
  if (/^scene(?:\s|$)/u.test(normalized)) return 'scene';
  if (/^workflow(?:\s|$)/u.test(normalized)) return 'workflow';
  if (/^package(?:\s|$)/u.test(normalized)) return 'package';
  if (/^validate-package(?:\s|$)/u.test(normalized)) return 'validate-package';
  if (/^unpack-package(?:\s|$)/u.test(normalized)) return 'unpack-package';
  if (/^cues(?:\s|$)/u.test(normalized)) return 'cues';
  if (/^keyframes(?:\s|$)/u.test(normalized)) return 'keyframes';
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

function showClipEffects(
  result: { readonly code: number; readonly output: string },
  say: (value: string) => void,
): void {
  if (result.code !== 0) {
    const message = safeMessage(result.output);
    say(`Could not inspect clip effects: ${message}${/[.!?]$/u.test(message) ? '' : '.'}`);
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.output);
  } catch {
    say('The saved effect stack was malformed; no project data was changed.');
    return;
  }
  if (
    !isRecord(parsed) ||
    (parsed.kind !== 'clip-effect-list' && parsed.kind !== 'object-effect-list') ||
    typeof parsed.baseRevision !== 'string' ||
    !Array.isArray(parsed.effects)
  ) {
    say('The saved effect stack was incomplete; no project data was changed.');
    return;
  }
  say(`Saved effect stack · revision ${parsed.baseRevision} · ${parsed.effects.length} entries.`);
  if (parsed.effects.length === 0) {
    say('No effects are attached to this target.');
    return;
  }
  parsed.effects.forEach((value, index) => {
    if (!isRecord(value)) return;
    const amount = typeof value.amount === 'number' ? ` · amount ${value.amount}` : '';
    say(`${index + 1}. ${String(value.id)} · ${String(value.effectId)}${amount}`);
    if (isRecord(value.params)) say(JSON.stringify(value.params));
  });
}

function showPropertyKeyframes(
  result: { readonly code: number; readonly output: string },
  say: (value: string) => void,
): void {
  if (result.code !== 0) {
    const message = safeMessage(result.output);
    say(`Could not inspect keyframes: ${message}${/[.!?]$/u.test(message) ? '' : '.'}`);
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.output);
  } catch {
    say('The saved keyframes were malformed; no project data was changed.');
    return;
  }
  if (
    !isRecord(parsed) ||
    (parsed.kind !== 'opacity-keyframe-list' && parsed.kind !== 'property-keyframe-list') ||
    typeof parsed.propertyId !== 'string' ||
    typeof parsed.baseRevision !== 'string' ||
    typeof parsed.objectId !== 'string' ||
    !Array.isArray(parsed.keyframes)
  ) {
    say('The saved keyframes were incomplete; no project data was changed.');
    return;
  }
  say(`Saved ${parsed.propertyId} keys · ${parsed.objectId} · revision ${parsed.baseRevision}`);
  if (parsed.keyframes.length === 0) {
    say(`No ${parsed.propertyId} keyframes are set.`);
    return;
  }
  for (const keyframe of parsed.keyframes) {
    if (
      isRecord(keyframe) &&
      typeof keyframe.id === 'string' &&
      typeof keyframe.timeUs === 'number' &&
      typeof keyframe.value === 'number' &&
      typeof keyframe.interpolation === 'string'
    )
      say(`${keyframe.id} · ${keyframe.timeUs} μs · ${keyframe.value} · ${keyframe.interpolation}`);
  }
}

function studioEditTokens(line: string): string[] | undefined {
  const tokens: string[] = [];
  let token: string | undefined;
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else if (char === '\\' && (line[index + 1] === quote || line[index + 1] === '\\')) {
        token = (token ?? '') + line[++index];
      } else token = (token ?? '') + char;
    } else if (char === '"' || char === "'") {
      quote = char;
      token ??= '';
    } else if (/\s/u.test(char)) {
      if (token !== undefined) tokens.push(token);
      token = undefined;
    } else token = (token ?? '') + char;
  }
  if (quote !== undefined) return undefined;
  if (token !== undefined) tokens.push(token);
  return tokens;
}

function showSavedQuery(
  result: { readonly code: number; readonly output: string },
  kind: 'timeline' | 'tracks',
  say: (value: string) => void,
): void {
  if (result.code !== 0) {
    const message = safeMessage(result.output);
    say(`Could not inspect saved ${kind}: ${message}${/[.!?]$/u.test(message) ? '' : '.'}`);
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.output);
  } catch {
    say(`The saved ${kind} result was malformed; no project data was changed.`);
    return;
  }
  if (
    !isRecord(parsed) ||
    !Array.isArray(parsed.items) ||
    typeof parsed.baseRevision !== 'string'
  ) {
    say(`The saved ${kind} result was incomplete; no project data was changed.`);
    return;
  }
  const items = parsed.items.filter(isRecord);
  const total = typeof parsed.total === 'number' ? parsed.total : items.length;
  const composition = typeof parsed.compositionId === 'string' ? parsed.compositionId : 'root';
  say(
    `Saved ${kind} · revision ${parsed.baseRevision} · composition ${composition} · ${items.length}/${total}.`,
  );
  if (items.length === 0) {
    say(kind === 'timeline' ? 'No saved timeline items match.' : 'No saved track rows were found.');
    return;
  }
  for (const item of items) {
    if (kind === 'tracks') {
      const status = [
        item.enabled === true ? 'enabled' : 'disabled',
        item.locked === true ? 'locked' : 'unlocked',
        item.muted === true ? 'muted' : 'unmuted',
        ...(item.solo === true ? ['solo'] : []),
      ].join(' · ');
      say(
        `${String(item.order)}. ${String(item.name)} (${String(item.id)}; ${String(item.family)}; ${status})`,
      );
    } else {
      say(
        `${String(item.trackId)} · ${String(item.id)} · ${String(item.elementKind)} · ${String(item.startUs)}–${String(item.endUs)} μs`,
      );
    }
  }
}

function showSavedTransitions(
  result: { readonly code: number; readonly output: string },
  say: (value: string) => void,
): void {
  if (result.code !== 0) {
    const message = safeMessage(result.output);
    say(`Could not inspect saved transitions: ${message}${/[.!?]$/u.test(message) ? '' : '.'}`);
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.output);
  } catch {
    say('The saved transition result was malformed; no project data was changed.');
    return;
  }
  if (
    !isRecord(parsed) ||
    !Array.isArray(parsed.transitions) ||
    typeof parsed.baseRevision !== 'string'
  ) {
    say('The saved transition result was incomplete; no project data was changed.');
    return;
  }
  const transitions = parsed.transitions.flatMap((entry) => {
    if (
      !isRecord(entry) ||
      !isSafeTransitionDisplayId(entry.id) ||
      !isSafeTransitionDisplayId(entry.trackId) ||
      !isSafeTransitionDisplayId(entry.leftClipId) ||
      !isSafeTransitionDisplayId(entry.rightClipId)
    )
      return [];
    return [entry];
  });
  const totalCount = typeof parsed.totalCount === 'number' ? parsed.totalCount : transitions.length;
  const omittedCount = typeof parsed.omittedCount === 'number' ? parsed.omittedCount : 0;
  const truncatedCount = typeof parsed.truncatedCount === 'number' ? parsed.truncatedCount : 0;
  say(`Saved transitions · revision ${parsed.baseRevision} · ${transitions.length}/${totalCount}.`);
  if (omittedCount > 0) say(`${omittedCount} transition entries omitted as unaddressable.`);
  if (truncatedCount > 0) say(`${truncatedCount} transition entries beyond the display limit.`);
  if (transitions.length === 0) {
    say('No saved transitions were found.');
    return;
  }
  for (const transition of transitions) {
    const transitionType =
      typeof transition.type === 'string' && SAFE_TRANSITION_DISPLAY_TYPES.has(transition.type)
        ? transition.type
        : 'unknown';
    const eligibility = isRecord(transition.prepareEligibility)
      ? transition.prepareEligibility.state === 'eligible'
        ? 'ready to prepare'
        : transition.prepareEligibility.reason === 'ambiguous-target' ||
            transition.prepareEligibility.reason === 'unsupported-backend' ||
            transition.prepareEligibility.reason === 'locked' ||
            transition.prepareEligibility.reason === 'disabled' ||
            transition.prepareEligibility.reason === 'scope-mismatch'
          ? `blocked · ${transition.prepareEligibility.reason}`
          : 'blocked · scope-mismatch'
      : 'blocked · scope-mismatch';
    say(
      `${transition.id} · ${transitionType} · ${transition.trackId} · ${transition.leftClipId} → ${transition.rightClipId} · ${eligibility}`,
    );
    if (Array.isArray(transition.editableParameters)) {
      const parameters = transition.editableParameters.filter(isSafeTransitionDisplayId);
      if (parameters.length > 0)
        say('Float controls: ' + parameters.join(', ') + ' · transition-local keys.');
    }
  }
}

function isSafeTransitionDisplayId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/u.test(value);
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

function showCaptionCues(
  result: { readonly code: number; readonly output: string },
  say: (value: string) => void,
): void {
  if (result.code !== 0) {
    const message = safeMessage(result.output);
    say(`Could not inspect caption cues: ${message}${/[.!?]$/u.test(message) ? '' : '.'}`);
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.output);
  } catch {
    say('The caption cue result was malformed; no project data was changed.');
    return;
  }
  if (
    !isRecord(parsed) ||
    parsed.kind !== 'caption-cues' ||
    !Array.isArray(parsed.cues) ||
    typeof parsed.baseRevision !== 'string' ||
    typeof parsed.clipId !== 'string'
  ) {
    say('The caption cue result was incomplete; no project data was changed.');
    return;
  }
  say(`Saved caption cues · ${parsed.clipId} · revision ${parsed.baseRevision}`);
  for (const cue of parsed.cues) {
    if (
      !isRecord(cue) ||
      typeof cue.id !== 'string' ||
      typeof cue.startUs !== 'number' ||
      typeof cue.endUs !== 'number' ||
      typeof cue.text !== 'string'
    ) {
      say('A caption cue was incomplete; no project data was changed.');
      return;
    }
    say(`${cue.id} ${cue.startUs}–${cue.endUs} μs ${cue.text}`);
  }
  say(`${parsed.cues.length} cues · clip-relative microseconds`);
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

async function captureConsoleAsync(
  operation: () => number | Promise<number>,
): Promise<{ code: number; output: string }> {
  const original = console.log;
  const originalWrite = process.stdout.write;
  const lines: string[] = [];
  console.log = (...values: unknown[]) => lines.push(values.map(String).join(' '));
  process.stdout.write = ((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    return { code: await operation(), output: lines.join('\n') };
  } finally {
    console.log = original;
    process.stdout.write = originalWrite;
  }
}

function unquotePath(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1)
    : value;
}

function safeMessage(value: string): string {
  try {
    const parsed: unknown = JSON.parse(value);
    if (isRecord(parsed) && typeof parsed.message === 'string') return parsed.message.slice(0, 300);
    if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string')
      return parsed.error.message.slice(0, 300);
  } catch {
    // Native handlers normally return a structured message; use a fixed fallback otherwise.
  }
  return 'local validation failed';
}
