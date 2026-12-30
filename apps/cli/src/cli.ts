/* global console, process */
import {
  isSpeedEditKind,
  isTransitionOperationKind,
  SPEED_EDIT_OPTIONS,
} from './commands/edit-kinds.js';
import { handleRenderCommand, handleRenderHeadlessProjectCommand } from './commands/render-cmd.js';
import {
  type CliOptionSpec,
  type ParsedCommandLine,
  NUMERIC_RANGES,
  UsageError,
  parseCommandLine,
  parseFloatFlag,
  parseIntFlag,
  suggest,
} from './utils/flags.js';
import {
  c,
  emitStructuredCliValue,
  logError,
  printBanner,
  printJson,
  setMachineOutput,
} from './utils/logger.js';
import {
  MACHINE_COMMAND_ROUTES,
  usesMachineContract,
  runMachineCommand,
} from './machine-command.js';
import { CLI_VERSION } from './version.js';
export { CLI_VERSION } from './version.js';

export interface CliFlags {
  bundle?: string | undefined;
  desktopData?: string | undefined;
  /** Token-level duplicates for transition plans whose kind is known only after loading. */
  repeatedOptions?: readonly string[];
  desktopProfile?: string | undefined;
  expectedProfileRevision?: string | undefined;
  frameExtent?: number | undefined;
  machine?: {
    readonly editPlan?: unknown;
    readonly signal: AbortSignal;
    readonly claimPublication?: () => boolean;
    readonly assertActive?: () => void;
  };
  expectedRevision?: string | undefined;
  moments?: string | undefined;
  expectedFrames?: string | undefined;
  input?: string | undefined;
  expectedPackageDigest?: string | undefined;
  expectedArchiveDigest?: string | undefined;
  expectedGeneration?: number | undefined;
  encrypt?: boolean | undefined;
  keyFile?: string | undefined;
  remix?: boolean | undefined;
  report?: string | undefined;
  dryRun?: boolean | undefined;
  replace?: boolean | undefined;
  native?: boolean | undefined;
  local?: boolean | undefined;
  idempotencyKey?: string | undefined;
  project: string | undefined;
  apply: boolean;
  name: string | undefined;
  provider: string | undefined;
  model: string | undefined;
  apiKey: string | undefined;
  key?: string | undefined;
  keyStdin?: boolean | undefined;
  baseUrl: string | undefined;
  output: string | undefined;
  width: number | undefined;
  height: number | undefined;
  fps: number | undefined;
  track: string | undefined;
  bus?: string | undefined;
  clip: string | undefined;
  asset: string | undefined;
  start: number | undefined;
  duration: number | undefined;
  end: number | undefined;
  at: number | undefined;
  object?: string | undefined;
  property?: string | undefined;
  value?: number | undefined;
  scale: number | undefined;
  gain?: number | undefined;
  pan?: number | undefined;
  mute?: boolean | undefined;
  unmute?: boolean | undefined;
  fontSize?: number | undefined;
  fontFamily?: string | undefined;
  fontWeight?: number | undefined;
  textShadow?: string | undefined;
  maxWidth?: number | undefined;
  accentWord?: string | undefined;
  accentColor?: string | undefined;
  highlightSpans?: string | undefined;
  xPx?: number | undefined;
  yPx?: number | undefined;
  color?: string | undefined;
  lift?: number | undefined;
  gamma?: number | undefined;
  saturation?: number | undefined;
  enabled?: string | undefined;
  effect?: string | undefined;
  effectInstance?: string | undefined;
  index?: number | undefined;
  amount?: number | undefined;
  params?: string | undefined;
  param?: string | undefined;
  paramValue?: string | undefined;
  adjust?: string | undefined;
  wheels?: string | undefined;
  curves?: string | undefined;
  hsl?: string | undefined;
  lut?: string | undefined;
  scope?: string | undefined;
  sqlitePath: string | undefined;
  projectsRoot?: string | undefined;
  projectFolder?: string | undefined;
  sourceDb?: string | undefined;
  backupDir?: string | undefined;
  restoreDb?: string | undefined;
  expectedBackupDigest?: string | undefined;
  preset: string | undefined;
  bitrate?: string | undefined;
  crf?: number | undefined;
  points?: string | undefined;
  targetDuration?: string | undefined;
  targetTime?: string | undefined;
  keepPitch?: string | undefined;
  edge?: string | undefined;
  out: string | undefined;
  concurrency: number | undefined;
  json: boolean;
  system: boolean;
  'media-engine': boolean;
  ripple?: boolean | undefined;
  timelineRelative?: boolean | undefined;
  /** `render`: render even when a used clip's file is missing (black and silent). */
  allowMissing?: boolean | undefined;
  hostReport?: boolean | undefined;
  headlessFixture?: string | undefined;
  requireWebgl?: boolean | undefined;
  checksumManifest?: string | undefined;
  slot?: string | undefined;
  acceptPublicEndpoint?: boolean | undefined;
  oauth: boolean;
  profile?: string | undefined;
  instructions?: string | undefined;
  temperature?: string | undefined;
  maxOutputTokens?: string | undefined;
  kind?: string | undefined;
  search?: string | undefined;
  library?: string | undefined;
  libraryDir?: string | undefined;
  page?: number | undefined;
  place?: boolean | undefined;
  composition?: string | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
  language?: string | undefined;
  speechModel?: string | undefined;
  textFile?: string | undefined;
  consent?: boolean | undefined;
  libraryReference?: boolean | undefined;
  purpose?: string | undefined;
  outputRoot?: string | undefined;
  dir?: string | undefined;
  skill?: string | undefined;
  sha256?: string | undefined;
  startUs?: string | undefined;
  durationUs?: string | undefined;
  camera?: string | undefined;
  lighting?: string | undefined;
  take?: string | undefined;
  loopDurationUs?: string | undefined;
  sceneId?: string | undefined;
  withCapabilities?: boolean | undefined;
  compact?: boolean | undefined;
  budget?: string | undefined;
  noPlace?: boolean | undefined;
  job?: string | undefined;
  deliver?: boolean | undefined;
  cancel?: boolean | undefined;
  quality?: string | undefined;
  proofFrame?: number | undefined;
  strictRange?: boolean | undefined;
  maxWaitMs?: number | undefined;
  budgetMs?: number | undefined;
  rate?: string | undefined;
  spec?: string | undefined;
  source?: string | undefined;
  inlineSource?: string | undefined;
  presetFallback?: string | undefined;
  scultaBin?: string | undefined;
  scultaSource?: string | undefined;
  probe?: boolean | undefined;
  allowLan?: boolean | undefined;
  noAllowLan?: boolean | undefined;
  coexistence?: string | undefined;
  effort?: string | undefined;
  timeoutMs?: number | undefined;
  auth?: string | undefined;
  enable?: boolean | undefined;
  disable?: boolean | undefined;
  prompt?: string | undefined;
  template?: string | undefined;
  aspect?: string | undefined;
  resolution?: string | undefined;
  seed?: number | undefined;
  steps?: number | undefined;
  negativePrompt?: string | undefined;
  startImage?: string | undefined;
}

/**
 * Every option any command reads. Options are global (accepted before or after
 * the command); anything not listed here is a usage error (exit 2), so a new
 * flag MUST be declared here before a command can read it.
 */
export const CLI_OPTIONS = {
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  json: { type: 'boolean' },
  bundle: { type: 'string' },
  'desktop-data': { type: 'string' },
  format: { type: 'string' },
  'non-interactive': { type: 'boolean' },
  'request-id': { type: 'string' },
  diagnostics: { type: 'boolean' },
  'timeout-ms': { type: 'string', numeric: true },
  input: { type: 'string' },
  'expected-revision': { type: 'string' },
  moments: { type: 'string' },
  'expected-frames': { type: 'string' },
  'expected-package-digest': { type: 'string' },
  'expected-archive-digest': { type: 'string' },
  'expected-generation': { type: 'string', numeric: true },
  encrypt: { type: 'boolean' },
  'key-file': { type: 'string' },
  remix: { type: 'boolean' },
  report: { type: 'string' },
  'dry-run': { type: 'boolean' },
  project: { type: 'string', short: 'p' },
  apply: { type: 'boolean' },
  replace: { type: 'boolean' },
  native: { type: 'boolean' },
  local: { type: 'boolean' },
  'idempotency-key': { type: 'string' },
  name: { type: 'string', short: 'n' },
  provider: { type: 'string' },
  model: { type: 'string', short: 'm' },
  language: { type: 'string' },
  'speech-model': { type: 'string' },
  'text-file': { type: 'string' },
  consent: { type: 'boolean' },
  'library-reference': { type: 'boolean' },
  purpose: { type: 'string' },
  'api-key': { type: 'string' },
  key: { type: 'string' },
  'key-stdin': { type: 'boolean' },
  'base-url': { type: 'string' },
  url: { type: 'string', short: 'u' },
  output: { type: 'string', short: 'o' },
  width: { type: 'string', numeric: true },
  height: { type: 'string', numeric: true },
  fps: { type: 'string', numeric: true },
  track: { type: 'string' },
  bus: { type: 'string' },
  clip: { type: 'string' },
  asset: { type: 'string' },
  start: { type: 'string', numeric: true },
  duration: { type: 'string', numeric: true },
  end: { type: 'string', numeric: true },
  at: { type: 'string', numeric: true },
  object: { type: 'string' },
  property: { type: 'string' },
  value: { type: 'string', numeric: true },
  scale: { type: 'string', numeric: true },
  gain: { type: 'string', numeric: true },
  pan: { type: 'string', numeric: true },
  mute: { type: 'boolean' },
  unmute: { type: 'boolean' },
  'font-size': { type: 'string', numeric: true },
  'font-family': { type: 'string' },
  'font-weight': { type: 'string', numeric: true },
  'text-shadow': { type: 'string' },
  'max-width': { type: 'string', numeric: true },
  'accent-word': { type: 'string' },
  'accent-color': { type: 'string' },
  'highlight-spans': { type: 'string' },
  'x-px': { type: 'string', numeric: true },
  'y-px': { type: 'string', numeric: true },
  color: { type: 'string' },
  lift: { type: 'string', numeric: true },
  gamma: { type: 'string', numeric: true },
  saturation: { type: 'string', numeric: true },
  enabled: { type: 'string' },
  effect: { type: 'string' },
  'effect-instance': { type: 'string' },
  index: { type: 'string', numeric: true },
  amount: { type: 'string', numeric: true },
  params: { type: 'string' },
  param: { type: 'string' },
  'param-value': { type: 'string' },
  adjust: { type: 'string' },
  wheels: { type: 'string' },
  curves: { type: 'string' },
  hsl: { type: 'string' },
  lut: { type: 'string' },
  scope: { type: 'string' },
  'sqlite-path': { type: 'string' },
  'projects-root': { type: 'string' },
  'output-root': { type: 'string' },
  'project-folder': { type: 'string' },
  'source-db': { type: 'string' },
  'backup-dir': { type: 'string' },
  'restore-db': { type: 'string' },
  'expected-backup-digest': { type: 'string' },
  'desktop-profile': { type: 'string' },
  'expected-profile-revision': { type: 'string' },
  'frame-extent': { type: 'string', numeric: true },
  preset: { type: 'string' },
  bitrate: { type: 'string' },
  crf: { type: 'string', numeric: true },
  points: { type: 'string' },
  'target-duration': { type: 'string' },
  'target-time': { type: 'string' },
  'keep-pitch': { type: 'string' },
  edge: { type: 'string' },
  out: { type: 'string' },
  concurrency: { type: 'string', numeric: true },
  system: { type: 'boolean' },
  'media-engine': { type: 'boolean' },
  ripple: { type: 'boolean' },
  'timeline-relative': { type: 'boolean' },
  'allow-missing': { type: 'boolean' },
  'host-report': { type: 'boolean' },
  'headless-fixture': { type: 'string' },
  'require-webgl': { type: 'boolean' },
  'checksum-manifest': { type: 'string' },
  slot: { type: 'string' },
  'accept-public-endpoint': { type: 'boolean' },
  oauth: { type: 'boolean' },
  profile: { type: 'string' },
  instructions: { type: 'string' },
  temperature: { type: 'string' },
  'max-output-tokens': { type: 'string' },
  kind: { type: 'string' },
  search: { type: 'string' },
  library: { type: 'string' },
  'library-dir': { type: 'string' },
  page: { type: 'string', numeric: true },
  place: { type: 'boolean' },
  composition: { type: 'string' },
  limit: { type: 'string', numeric: true },
  cursor: { type: 'string' },
  dir: { type: 'string' },
  skill: { type: 'string' },
  sha256: { type: 'string' },
  'start-us': { type: 'string' },
  'duration-us': { type: 'string' },
  camera: { type: 'string' },
  lighting: { type: 'string' },
  take: { type: 'string' },
  'loop-duration-us': { type: 'string' },
  'scene-id': { type: 'string' },
  'with-capabilities': { type: 'boolean' },
  compact: { type: 'boolean' },
  budget: { type: 'string' },
  'no-place': { type: 'boolean' },
  job: { type: 'string' },
  deliver: { type: 'boolean' },
  cancel: { type: 'boolean' },
  quality: { type: 'string' },
  'proof-frame': { type: 'string', numeric: true },
  'strict-range': { type: 'boolean' },
  'max-wait-ms': { type: 'string', numeric: true },
  'budget-ms': { type: 'string', numeric: true },
  rate: { type: 'string' },
  spec: { type: 'string' },
  source: { type: 'string' },
  'inline-source': { type: 'string' },
  'preset-fallback': { type: 'string' },
  'sculta-bin': { type: 'string' },
  'sculta-source': { type: 'string' },
  probe: { type: 'boolean' },
  'allow-lan': { type: 'boolean' },
  'no-allow-lan': { type: 'boolean' },
  coexistence: { type: 'string' },
  effort: { type: 'string' },
  auth: { type: 'string' },
  enable: { type: 'boolean' },
  disable: { type: 'boolean' },
  prompt: { type: 'string' },
  template: { type: 'string' },
  aspect: { type: 'string' },
  resolution: { type: 'string' },
  seed: { type: 'string', numeric: true },
  steps: { type: 'string', numeric: true },
  'negative-prompt': { type: 'string' },
  'start-image': { type: 'string' },
} as const satisfies Record<string, CliOptionSpec>;

interface CommandHelp {
  readonly summary: string;
  readonly usage: string;
  readonly subcommands?: ReadonlyArray<readonly [string, string]>;
  readonly options?: ReadonlyArray<readonly [string, string]>;
  readonly notes?: readonly string[];
}

const SPEECH_HELP_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  [
    '--project <catalog-id> --asset <asset-id>',
    'Registered project original; synthesis references normally require a root timeline placement',
  ],
  ['--language en-US|fa-IR', 'Speech language'],
  [
    '--speech-model <id>',
    'Whisper transcription, Kokoro English, or Chatterbox English/Persian; language-compatible defaults apply',
  ],
  ['--text-file <utf8.txt>', 'Synthesis text: at most 1,000 graphemes and 16 KiB'],
  ['--consent', 'Explicit generation and reference-voice rights acknowledgement'],
  [
    '--library-reference',
    'Allow the selected registered project audio without a timeline placement',
  ],
  [
    '--purpose general|personal-noncommercial',
    'Intended synthesis purpose (defaults to general; MIT Persian allows commercial use)',
  ],
  ['--output <new.json|new.wav>', 'Verified speech output; existing files are never overwritten'],
  ['--start <seconds> --end <seconds>', 'Optional transcription range; supply both'],
  ['--expected-revision <revision>', 'Require the selected saved project revision'],
  [
    '--format json|ndjson --timeout-ms <1-300000>',
    'Versioned output and a bounded speech deadline',
  ],
];

const COMMAND_HELP: Readonly<Record<string, CommandHelp>> = {
  settings: {
    summary: 'Inspect or review allowlisted Desktop profile preferences',
    usage:
      'joy-media settings show [key] | settings set <key> <value> --desktop-profile <directory>',
    notes: [
      'Writes preview by default. Apply requires --apply, --expected-profile-revision and --idempotency-key. Provider secrets and project scope are excluded.',
    ],
  },
  guide: {
    summary: 'Inspect or review real Monitor guides in authored frame pixels',
    usage:
      'joy-media guide show|add <x|y> <position>|move <index> <position>|remove <index>|clear --desktop-profile <directory>',
    notes: [
      'Add and move require --frame-extent <authored pixels>. Indices are bound to the reviewed profile revision. Guides remain editor overlays.',
    ],
  },
  workspace: {
    summary: 'List, inspect or restore an existing Desktop workspace preset',
    usage: 'joy-media workspace list|show [preset]|restore <preset> --desktop-profile <directory>',
    notes: [
      'Reload Desktop to restore the selected preset and its existing saved Dockview geometry.',
    ],
  },
  plugin: {
    summary: 'Inspect or review first-party plugin enablement under the current policy',
    usage:
      'joy-media plugin list|inspect <id>|enable <id>|disable <id> --desktop-profile <directory>',
    notes: [
      'Safe mode and existing grants still apply. settings set plugin.safeMode controls the existing safe-mode switch. Plugin data is preserved and omitted from output.',
    ],
  },
  profile: {
    summary: 'Apply a retained Desktop profile review or undo its exact receipt',
    usage:
      'joy-media profile apply <plan.json>|undo <request-key> --desktop-profile <directory> --apply',
    notes: [
      'Undo requires --expected-profile-revision. Preview output may be saved as the plan. Project IDs and --sqlite-path are rejected.',
    ],
  },
  studio: {
    summary: 'Interactive local project editor and explicit local speech',
    usage:
      'joy-media studio [--project <catalog-id>] | joy-media studio --desktop-profile <directory> | joy-media studio speech <status|presets|transcribe|synthesize> [options]',
    subcommands: [
      ['speech status', 'Report local speech capability status; never dispatches a job'],
      ['speech presets', 'List installed MIT voice presets without exposing host paths'],
      ['speech transcribe', 'Transcribe a registered project original to a new JSON file'],
      ['speech synthesize', 'Generate a new local WAV with explicit consent'],
      ['title', 'Prepare, review, and explicitly apply a clean title'],
      ['graph [cursor]', 'Inspect saved workflow topology'],
      ['scene inspect [id]', 'Inspect a saved 3D scene'],
      ['workflow list / inspect <id>', 'Inspect bundled first-party workflow definitions'],
      ['undo', 'Undo the last Studio edit'],
      ['encode', 'Encode a verified local MP4'],
      ['/help, /search, /history, quit', 'Browse actions and session history'],
    ],
    options: [
      ['--project, -p <catalog-id>', 'Saved native project for the interactive editor'],
      ...SPEECH_HELP_OPTIONS,
    ],
    notes: [
      'The editor requires a terminal; direct speech commands also support scripts. Speech uses explicitly configured local runtimes and never installs models.',
    ],
  },
  agent: {
    summary: 'Full-power Joy Agent AI editing commands',
    usage: 'joy-media agent <subcommand> [options]',
    subcommands: [
      ['chat', 'Interactive Joy Agent REPL (default; needs a terminal)'],
      ['run "<instruction>"', 'One-shot agent edit of a project'],
      ['probe', 'Check the configured LLM provider capabilities'],
      ['config', 'Show or update the agent configuration'],
      ['provider [list|add|use|remove] <name>', 'Manage AI providers'],
      [
        'model [get|set <model-id>] [--slot <workhorse|creative>]',
        'Show or set the default model, or an agent slot model',
      ],
      [
        'slot [list|set|clear] <workhorse|creative>',
        'Show or change an agent slot (the desktop app keeps its own slots)',
      ],
      ['models [provider]', 'List models offered by a provider (network)'],
    ],
    options: [
      [
        '--project, -p <id|file.json|folder.joyproj>',
        'Target project (default: newest legacy project)',
      ],
      ['--project-folder <directory>', 'Select an existing .joyproj folder for run or chat'],
      [
        'Stock downloads',
        'Stock imports save to the local Asset Library before project edit approval, including during a dry run',
      ],
      ['--apply', 'Commit agent changes to the project'],
      ['--provider <name>', 'Provider override'],
      ['--model, -m <id>', 'Model override'],
      ['--api-key <key>', 'API key override'],
      ['--url, -u <url> / --base-url <url>', 'Provider base URL'],
      ['--name, -n <name>', 'Provider name (provider add/use/remove)'],
      ['--slot <workhorse|creative>', 'Agent slot for model get/set'],
      ['--profile <name>', 'Provider profile for an agent slot'],
      ['--json', 'Machine-readable output where supported'],
    ],
  },
  project: {
    summary: 'Local SQLite project management',
    usage: 'joy-media project <subcommand> [options]',
    subcommands: [
      ['list', 'List local projects (default)'],
      ['create <title...>', 'Create a project'],
      ['show <id|file.json>', 'Show tracks and clips'],
      [
        'inspect <id|file.json> [--compact [--budget 4k|standard]]',
        'Inspect tracks, clips, capabilities, project summary, or bounded compact grounding',
      ],
      ['open <catalog-id>', 'Read the saved Desktop project revision and summary'],
      [
        'rename <catalog-id> <title...>',
        'Rename a saved Desktop project with revision and approval',
      ],
      [
        'duplicate <source-catalog-id> <title...>',
        'Duplicate a saved project with revision and approval; streams folder originals up to 5 GiB each',
      ],
      ['trash <catalog-id>', 'Move a saved native project to reversible Trash'],
      ['restore <catalog-id>', 'Restore a trashed native project'],
      [
        'status <catalog-id>',
        'Read saved lifecycle state and capabilities, including an explicit folder',
      ],
      [
        'migrate <project-id>',
        'Migrate a legacy v1.1.2 SQLite project into a .joyproj folder after verified T1 backup',
      ],
      [
        'migrate-rollback <project-id>',
        'Verify T1 backup and roll back a legacy migration cleanly without touching backup or media',
      ],
      ['export <id>', 'Export a project to JSON'],
      ['import <file.json>', 'Import a project from JSON'],
      [
        'interchange otio-export <track.json> --output <new.otio> --json',
        'Export one explicit cut-only track with a loss report',
      ],
      [
        'interchange otio-export --project <id> --track <id> --output <new.otio|new.otioz>',
        'Export one saved root track as cut-only OTIO; OTIOZ includes verified folder originals',
      ],
      [
        'interchange fcpxml-export --project <id> [--track <id>] --output <new.fcpxml|new.fcpxmld>',
        'Export a saved project or track as FCPXML 1.10+ with fidelity sidecar',
      ],
      [
        'interchange fcpxml-import <file.fcpxml|dir.fcpxmld>',
        'Preview or import FCPXML 1.10+ into a new folder project',
      ],
      [
        'interchange xmeml-export (<input.json>|--project <id>) --output <new.xml>',
        'Export Premiere/Resolve XMEML with a structured fidelity sidecar',
      ],
      [
        'interchange xmeml-import <file.xml>',
        'Preview or import Premiere/Resolve XMEML into a new folder project',
      ],
      [
        'interchange capcut-export (<input.json>|--project <id>) --output <new-dir|new.json>',
        'Export a CapCut draft with bundled/relative media and fidelity sidecar',
      ],
      [
        'interchange capcut-import <draft-dir|draft_content.json>',
        'Preview or import a CapCut draft into a new folder project',
      ],
      [
        'interchange jianying-export (<input.json>|--project <id>) --output <new-dir|new.json>',
        'Export a Jianying Pro draft with draft_meta_info.json and fidelity sidecar',
      ],
      [
        'interchange jianying-import <draft-dir|draft_content.json>',
        'Preview or import a Jianying Pro draft into a new folder project',
      ],
      [
        'interchange otio-preview <file.otio|file.otioz> --json',
        'Preview supported cuts (Clip.1/Clip.2) and unresolved relink hints without changing a project',
      ],
      [
        'interchange otio-import <file.otioz|file.otio> --project <new-id> --idempotency-key <key> --projects-root <directory>',
        'Prepare a new folder project from OTIOZ or plain OTIO (Clip.1/Clip.2). Commit with --apply --expected-archive-digest <sha256>.',
      ],
      [
        'package pack <catalog-id>',
        'Create a Desktop-editable .joyproject.json package from one saved revision',
      ],
      [
        'package inspect <file.joyproject.json>',
        'Read-only validate package documents and embedded media; does not import',
      ],
      [
        'package unpack <file.joyproject.json> --project <new-id> --idempotency-key <key>',
        'Preview an import to a new project ID; use --projects-root for a folder project. Commit with --apply --expected-package-digest <sha256>.',
      ],
      [
        'archive-pack [<catalog-id>] --output <new.joyarchive>',
        'Pack a closed .joyproj folder into a portable checksummed archive (--encrypt optional)',
      ],
      [
        'archive-inspect <file.joyarchive>',
        'Verify and inspect a portable .joyarchive bundle without unpacking',
      ],
      [
        'archive-unpack <file.joyarchive> --projects-root <directory>',
        'Preview or unpack a portable .joyarchive bundle (--apply --expected-archive-digest <sha256> to publish)',
      ],
    ],
    options: [
      ['--width <px> --height <px> --fps <n>', 'Canvas settings for create'],
      [
        '--projects-root <directory>',
        'Parent directory for a new folder project; required for folder create with --sqlite-path',
      ],
      ['--project-folder <directory>', 'Open a specific existing folder project'],
      ['--native', 'Create or list projects for the Desktop editor'],
      ['--duration <seconds>', 'Timeline capacity for native create (default 60 seconds)'],
      ['--limit <1-200> --cursor <token>', 'Advance a page of saved Desktop projects'],
      [
        '--output, -o <file.json>',
        'Export or package destination (new .joyproject.json path for package pack)',
      ],
      [
        '--report <new.fidelity.json>',
        'Write structured JSON fidelity/loss sidecar for interchange exports',
      ],
      ['--expected-revision <revision>', 'Required saved revision for native project changes'],
      ['--expected-package-digest <sha256>', 'Require the reviewed package bytes before import'],
      [
        '--expected-archive-digest <sha256>',
        'Require the reviewed archive or OTIOZ bytes before import',
      ],
      ['--encrypt', 'Encrypt packed .joyarchive payload with AES-256-GCM'],
      [
        '--key-file <file.key>',
        'Write (on pack) or read (on inspect/unpack) base64 AES-256-GCM archive key',
      ],
      ['--remix', 'Unpack portable archive as a new project UUID and title'],
      ['--expected-generation <n>', 'Required lifecycle generation for trash and restore'],
      [
        '--idempotency-key <key>',
        'Required before versioned project create; identifies approved project requests',
      ],
      ['--apply', 'Approve a supported project mutation'],
      ['--compact', 'Emit bounded compact timeline grounding (project inspect / show)'],
      ['--budget <4k|standard>', 'Compact grounding byte budget tier (requires --compact)'],
      [
        '--sqlite-path <path>',
        'Project database (Windows default %APPDATA%\\@joy-media\\desktop\\joy-media.sqlite3; Linux default $XDG_CONFIG_HOME/@joy-media/desktop/joy-media.sqlite3 or ~/.config/@joy-media/desktop/joy-media.sqlite3; with JOY_MEDIA_HOME set, <JOY_MEDIA_HOME>/desktop/joy-media.sqlite3)',
      ],
      ['--json', 'Machine-readable output where supported'],
    ],
    notes: [
      'Rename changes the native saved bundle and listing. Reopen the verified project in Desktop to refresh its library title.',
      'Duplicate creates a new native project head and reuses the source project’s saved media references in this profile.',
      'Trash and restore update versioned native lifecycle metadata without changing the saved project head or media. SQLite guards reject writes from older clients while a project is trashed.',
    ],
  },
  graph: {
    summary: 'Inspect the saved workflow graph',
    usage: 'joy-media graph inspect --project <catalog-id>',
    subcommands: [['inspect', 'List saved nodes, ports and connections']],
    options: [
      ['--project <catalog-id>', 'Saved native project (required)'],
      ['--limit <1-200>', 'Maximum topology rows per page'],
      ['--cursor <token>', 'Continue the same saved revision'],
      ['--format json|ndjson', 'Versioned machine output'],
    ],
  },
  scene: {
    summary:
      'Inspect saved 3D/HTML scenes, validate or write openfilm-0.1 HTML scenes, generate/import GLB, and stage presets onto timeline tracks',
    usage:
      'joy-media scene <inspect|validate|write-html|import-glb|place-preset|generate-prop|export-glb|inspect-glb|check-resources> [options]',
    subcommands: [
      ['inspect [id]', 'Inspect one saved scene, camera and project render layers'],
      [
        'validate <file-or-dir-or-payload.json> [--json]',
        'Offline pre-flight validation of openfilm-0.1 HTML scenes, directories, or MCP payloads',
      ],
      [
        'write-html --project <id> --source <index.html|scene-dir> [--scene-id <id>] [--name <title>] [--track <trackId>] [--start-us <n>] [--duration-us <n>] [--no-place] --expected-revision <rev> --idempotency-key <key>',
        'Validate, stage sidecars, and commit an openfilm-0.1 HTML scene under CAS',
      ],
      [
        'generate-prop (--source <file> | --inline-source <text>) [--out <file.glb>] [--preset-fallback <id>]',
        'Run optional external sculta sidecar in supervised confinement with MIT preset fallback',
      ],
      [
        'import-glb [<file.glb>] [--sculta-source <file>] [--preset-fallback <id>] --project <id> --track <trackId|new-visual-track> --start-us <n> --duration-us <n>',
        'Verify, stage, and place a confined GLB or generated prop onto a timeline track in one commit',
      ],
      [
        'place-preset <preset-id> --project <id> --track <trackId|new-visual-track> --start-us <n> --duration-us <n>',
        'Place a built-in MIT 3D scene preset onto a timeline track',
      ],
      ['export-glb --project <id> --out <new.glb> [id]', 'Export a saved 3D scene to GLB'],
      [
        'inspect-glb <file.glb> [--project-folder <dir>]',
        'Inspect a GLB binary and resolve project-relative textures',
      ],
      [
        'check-resources --project <id> --project-folder <dir> [id]',
        'Verify saved 3D scene texture and model references',
      ],
    ],
    options: [
      [
        '--project <catalog-id>',
        'Saved native project (required for inspect/import-glb/place-preset/export-glb/check-resources)',
      ],
      ['--projects-root <directory>', 'Confine GLB/source reads and locate folder project store'],
      [
        '--project-folder <directory>',
        'Confine GLB/scene resource resolution to this project folder',
      ],
      [
        '--source <file>',
        'Confined sculta source file (generate-prop) or HTML file/dir (write-html)',
      ],
      [
        '--no-place',
        'Register HTML scene in visual.agentHtmlScenes without placing a timeline clip (write-html)',
      ],
      ['--sculta-source <file>', 'Confined sculta scene source file for fused scene import-glb'],
      ['--inline-source <text>', 'Inline sculta scene source text (<= 256 KiB)'],
      [
        '--preset-fallback <presetId>',
        'Built-in MIT preset fallback when sculta is unavailable/fails',
      ],
      [
        '--sculta-bin <absPath>',
        'Explicit trusted external sculta executable path (no ambient PATH probing)',
      ],
      ['--budget-ms <ms>', 'Maximum sidecar execution deadline (capped at 5000 ms)'],
      [
        '--track <trackId|new-visual-track>',
        'Target visual track or new-visual-track for scene placement',
      ],
      ['--start-us <n> --duration-us <n>', 'Placement window in integer microseconds'],
      [
        '--camera <fit|imported|full-body-three-quarter|medium-reaction>',
        'Camera framing preset (default fit)',
      ],
      ['--lighting <three-point|imported|none>', 'Scene lighting rig preset (default three-point)'],
      [
        '--take <animationId> [--loop-duration-us <n>]',
        'Bind an animation clip take on the placed SceneClip',
      ],
      ['--sha256 <hex>', 'Verify closed GLB bytes against expected SHA-256 digest'],
      [
        '--expected-revision <id> --idempotency-key <key>',
        'CAS revision and durable idempotency key',
      ],
      ['--out, -o <new.glb>', 'GLB export destination'],
      ['--sqlite-path <path>', 'Project database'],
      ['--format json|ndjson', 'Versioned machine output'],
    ],
    notes: [
      'Scene coordinates have no saved physical unit. Inspection reads saved metadata only; it does not load source files, invoke WebGL, or claim rendered-pixel fidelity. Offscreen MP4 encoding currently refuses 3D scene objects.',
      'External sculta sidecar crosses a strict GLB-only MIT firewall and performs zero ambient PATH probes by default.',
    ],
  },
  workflow: {
    summary: 'Inspect bundled first-party workflow definitions',
    usage: 'joy-media workflow list | inspect <workflow-id> [--json]',
    subcommands: [
      ['list', 'List bundled first-party definitions'],
      [
        'inspect <workflow-id>',
        'Inspect definition version, node order, approvals and runtime requirements',
      ],
    ],
    options: [['--format json|ndjson', 'Versioned machine output']],
    notes: [
      'Inspection is limited to bundled first-party definitions and never runs them. The separate joy-workflow runner has no JOY Desktop/provider ports; port-backed nodes can report capability errors and approval nodes wait for human input.',
    ],
  },
  timeline: {
    summary: 'Direct scriptable timeline operations',
    usage: 'joy-media timeline <subcommand> --project <id> [options]',
    subcommands: [
      ['query', 'Read a revision-bound page from a saved Desktop timeline'],
      ['add-clip', 'Add a clip (--track --asset --start --duration)'],
      ['split', 'Split a clip (--clip --at)'],
      ['trim', 'Trim a clip (--clip --start --end|--duration)'],
      ['remove-clip', 'Remove a clip (--clip)'],
    ],
    options: [
      ['--project, -p <id|file.json>', 'Target project (required)'],
      ['--track <id> --clip <id> --asset <id>', 'Targets'],
      ['--start <s> --end <s> --at <s>', 'Timeline positions in seconds (>= 0)'],
      ['--duration <s>', 'Clip length in seconds (>= 0.001)'],
      ['--sqlite-path <path>', 'Project database'],
      [
        '--composition <id> --limit <1-200> --cursor <token>',
        'Query a saved composition and advance its page',
      ],
    ],
  },
  track: {
    summary: 'Inspect or create rows in a saved Desktop project',
    usage:
      'joy-media track <list|create> [args] --project <catalog-id> [--composition <id>] [--track <new-track-id>]',
    subcommands: [
      ['list', 'List row family, order, mute, visibility and lock state'],
      ['create <visual|audio> <name>', 'Add a new enabled visual or audio track row'],
    ],
  },
  speech: {
    summary: 'Local offline speech status, MIT voice presets, transcription, and synthesis',
    usage: 'joy-media speech <status|presets|transcribe|synthesize|captions|evaluate> [options]',
    subcommands: [
      ['status', 'Report local speech capability status; never dispatches a job'],
      [
        'presets [--language en-US|fa-IR]',
        'List installed MIT voice presets without leaking host paths',
      ],
      ['transcribe', 'Transcribe a registered project original to a new JSON file'],
      ['synthesize', 'Generate a new local WAV with explicit consent'],
      ['captions', 'Build or import bilingual speech captions'],
      ['evaluate', 'Run local speech transcription evaluation'],
    ],
    options: [...SPEECH_HELP_OPTIONS, ['--json', 'One JSON document on stdout']],
    notes: [
      'Direct alias for local speech routes shared with joy-media worker speech and joy-media studio speech. No runtime or model is installed automatically.',
    ],
  },
  worker: {
    summary: 'Local AI worker & GPU inference',
    usage: 'joy-media worker <subcommand> [options]',
    subcommands: [
      ['status', 'GPU, AI environments and model weights (default)'],
      ['speech status', 'Versioned local speech engine preflight; does not dispatch jobs'],
      ['speech presets', 'List installed MIT voice presets without leaking host paths'],
      ['speech transcribe', 'Transcribe a registered project original to a new JSON file'],
      ['speech synthesize', 'Generate a new local WAV with explicit consent'],
      ['upscale <input-image>', 'RealESRGAN upscale (--scale 1-16, default 4)'],
      ['denoise <input-audio>', 'DeepFilterNet noise reduction'],
    ],
    options: [
      ...SPEECH_HELP_OPTIONS,
      ['--scale <n>', 'Upscale factor, integer 1-16'],
      ['--output, -o <file>', 'Output file (default: <input>-upscaled-4x.<ext>)'],
      ['--json', 'One JSON document on stdout'],
    ],
    notes: [
      'Environment: JOY_MODELS_DIR overrides legacy worker weights. Speech uses JOY_MEDIA_SPEECH_* local setup; speech status reports readiness. No runtime or model is installed automatically.',
    ],
  },
  render: {
    summary:
      'Render manifest, headless artifact, verified video, JPEG cover, review storyboard, PNG sequence, or saved audio bus',
    usage:
      'joy-media render [plan] --project <id|file.json> [options] | joy-media render headless --project <id> --out <file> [--preset <png|rgba|mp4|prores>] [--at <seconds>] | joy-media render encode --project <catalog-id> --output <file.mp4> [options] | joy-media render cover <source.mp4> --project <id> --start <s> --output <new.mp4> [--expected-revision <rev>] | joy-media render gif --project <catalog-id> --start <s> --end <s> --output <new.gif> | joy-media render sequence --project <catalog-id> --start <s> --end <s> --output <new.zip> | joy-media render storyboard --project <id> --moments <s,...> --output <new.pdf|new.pptx> | joy-media render bus --project <catalog-id> --bus <saved-track-bus-id> --start <s> --end <s> --output <new.wav|new.flac|new.m4a>',
    subcommands: [
      ['plan', 'Write the existing render manifest and no media (also the default)'],
      [
        'headless',
        'Render a deterministic offline PNG, RGBA, H.264 MP4, or ProRes artifact from a saved project',
      ],
      ['encode', 'Encode and fully decode a local saved project as H.264/AAC MP4'],
      [
        'cover',
        'Copy supported H.264/AAC MP4 streams and attach a JPEG from one exact saved-project moment; never overwrites',
      ],
      [
        'gif',
        'Render and verify a saved-project range as an infinite-loop GIF (up to 60 seconds, 1800 frames, 1080p, 100 fps; no audio or source transparency; never overwrites)',
      ],
      [
        'sequence',
        'Render a saved-project range as original RGBA PNG frames in a ZIP (up to 60 seconds, 1800 frames, 1080p; no audio; never overwrites)',
      ],
      [
        'storyboard',
        'Export 1–12 explicit saved-project moments as one landscape PDF or PowerPoint deck; never overwrites',
      ],
      [
        'bus',
        'Bounce one saved track-bound bus to WAV, FLAC, or AAC in M4A (includes that bus and master processing; excludes other buses; no master or legacy unbound bus; never overwrites)',
      ],
      [
        'workprint',
        'Synchronously render a <= 6s <= 180-frame 640x360/960x540 workprint MP4 and single-pass decoded seam/text/audio QC bundle with zero polling',
      ],
      [
        'master',
        'Submit an async 1080p master MP4 job on rational clock and pinned software encode',
      ],
      [
        'status',
        'Inspect, wait/deliver (--deliver), or cancel (--cancel) an async master render job',
      ],
    ],
    options: [
      [
        '--output <file>',
        'Encode, headless, cover MP4, GIF, ZIP sequence, storyboard, or audio bus destination',
      ],
      [
        '--input <file.mp4>',
        'Machine interface only: cover source path; human mode uses a positional MP4 path',
      ],
      [
        '--moments <seconds,...>',
        'Storyboard only: 1–12 explicit saved-project moments in the requested order',
      ],
      ['--bus <id>', 'Bus only: require one exact saved, track-bound audio bus ID'],
      ['--replace', 'Encode only: replace an existing regular output file'],
      ['--idempotency-key <key>', 'Encode only: reuse the exact earlier verified result'],
      [
        '--expected-revision <id>',
        'Cover, storyboard, encode, GIF, sequence, or bus: optionally pin this saved project revision',
      ],
      ['--at <seconds>', 'Headless only: sample frame timestamp in seconds (default 0)'],
      [
        '--start <seconds> --end <seconds>',
        'Cover: sample one saved moment. Encode, GIF, or sequence: export the half-open range on video frames. Bus: export the requested audio-time range.',
      ],
      [
        '--project, -p <id|file.json>',
        'Plan: ID or JSON file. Headless, cover, encode, GIF, sequence, storyboard, bus: saved project ID.',
      ],
      [
        '--project-folder <directory>',
        'Headless, cover, monitor frame, or storyboard: select this saved Desktop folder project',
      ],
      [
        '--preset <id>',
        'Plan: mp4, webm, prores. Headless: png, rgba, mp4, prores. Encode: mp4, custom, social-h264-aac, reels-1080, shorts-1080, youtube-1080, high-bitrate, tiktok-1080, instagram-feed-4x5, square-1080, landscape-4k, or prores (.mov, alpha).',
      ],
      [
        '--bitrate <bps|15M|15Mbps>',
        'Encode only (H.264 MP4): override target video bitrate (100000..300000000 bps)',
      ],
      ['--crf <0-51>', 'Encode only (H.264 MP4): constant rate factor quality override'],
      [
        '--out <dir|file>',
        'Plan/fixture: manifest directory (default ./renders). Headless: output file path.',
      ],
      [
        '--host-report [--require-webgl]',
        'Report local headless WebGL/CPU backend and FFmpeg/FFprobe readiness',
      ],
      [
        '--headless-fixture <default-cube|scene.json>',
        'Render a 3D SceneDocumentV1 fixture headlessly and optionally emit --checksum-manifest',
      ],
      ['--concurrency <1-32>', 'Plan only: parallel clips (default 2)'],
      ['--allow-missing', 'Plan only: allow missing source files in the manifest'],
      ['--sqlite-path <path>', 'Project database'],
      ['--json', 'Legacy JSON: plan streams records, headless/encode return one document'],
    ],
  },
  monitor: {
    summary: 'Read-only saved timeline frame sampling',
    usage:
      'joy-media monitor frame --project <id> --start <seconds> --output <new.png|new.jpg|new.webp|new.tif|new.tiff>',
    subcommands: [
      [
        'frame',
        'Sample one offline PNG, JPEG, WebP, or TIFF frame from the selected saved project revision',
      ],
    ],
    options: [
      ['--project, -p <id>', 'Saved Desktop project (required)'],
      ['--start <seconds>', 'Timeline sample time (required)'],
      [
        '--output <new.png|new.jpg|new.webp|new.tif|new.tiff>',
        'New PNG, JPEG, WebP, or TIFF destination; existing files are never replaced',
      ],
      ['--sqlite-path <path>', 'Project database'],
      ['--project-folder <directory>', 'Select this saved Desktop folder project'],
      ['--expected-revision <id>', 'Require this exact saved revision'],
      ['--json', 'One JSON result document'],
    ],
    notes: [
      'WebP is lossless with alpha; RGB under fully transparent pixels may be normalized.',
      'JPEG is flattened over the saved export backdrop and has no alpha channel.',
    ],
  },
  verify: {
    summary: 'Independent local MP4 and ProRes MOV verification',
    usage:
      'joy-media verify export <file.mp4|file.mov> [--expected-frames <positive-integer>] [--json]',
    subcommands: [
      [
        'export <file.mp4|file.mov>',
        'Fully decode an existing MP4 or ProRes MOV and report stream facts',
      ],
    ],
    options: [
      ['--expected-frames <n>', 'Require this decoded video frame count'],
      ['--json', 'One JSON verification report document on stdout'],
    ],
    notes: [
      'Runs the packaged offscreen decoder locally; does not mutate projects or call a model.',
    ],
  },
  job: {
    summary: 'Durable local MP4 delivery jobs',
    usage: 'joy-media job <start|list|show|wait|cancel> --project <catalog-id>',
    subcommands: [
      ['start --output <file.mp4> --idempotency-key <key>', 'Queue an exact saved revision'],
      ['list', 'List this project’s recent local jobs'],
      ['show <job-id>', 'Read stored state and result'],
      ['wait <job-id>', 'Wait up to 30 seconds for a terminal job state'],
      ['cancel <job-id>', 'Request cancellation of queued or running work'],
    ],
    options: [
      [
        '--start <seconds> --end <seconds>',
        'Start only: freeze a half-open timeline range; bounds snap to output frames',
      ],
    ],
  },
  qc: {
    summary: 'Technical quality check of one media file (black, frozen, audio and picture checks)',
    usage: 'joy-media qc <file> [--json]',
    options: [['--json', 'One QC report document on stdout (the Worker report shape)']],
    notes: [
      'Runs locally with FFmpeg and FFprobe only: no model, no network.',
      'Exit codes: 0 no faults, 1 findings or a failure, 2 usage error.',
      'Hard cuts (scene-cut) are listed but do not fail the file.',
    ],
  },
  benchmark: {
    summary: 'Diagnostic & benchmark suite',
    usage: 'joy-media benchmark [options]',
    options: [
      ['--system', 'Disk I/O, SQLite and heap benchmarks'],
      ['--media-engine', 'Timeline scrub, collision and look benchmarks'],
      ['--json', 'Newline-delimited JSON measurements'],
    ],
  },
  doctor: {
    summary: 'System health check & diagnostics',
    usage: 'joy-media doctor [--json] [--bundle <freshpath> [--desktop-data <userData>]]',
    options: [
      ['--json', 'One JSON document of core checks'],
      [
        '--bundle <freshpath>',
        'Write an offline, shareable diagnostic bundle to a new local file (requires --json)',
      ],
      ['--desktop-data <userData>', 'Include local Desktop observations in the bundle'],
    ],
    notes: [
      'Exit code 1 when a check fails; warnings (optional features missing) exit 0.',
      'Data location: the project database in use and whether it comes from JOY_MEDIA_HOME, --sqlite-path or the default.',
      'Environment: JOY_MEDIA_HOME=<dir> moves all CLI data, including the project database at <dir>\\desktop\\joy-media.sqlite3 (Linux: <dir>/desktop/joy-media.sqlite3);',
      '--sqlite-path still wins. JOY_MEDIA_EDGE_URL=<url>|off sets or disables the edge connectivity probe;',
      'JOY_MODELS_DIR overrides the model weights directory.',
    ],
  },
  'doctor-local': {
    summary: 'Explicit local checks for models, environments, and provider settings',
    usage: 'joy-media doctor-local [--json]',
    options: [['--json', 'Machine-readable output']],
  },
  assets: {
    summary: 'Read and import local native assets',
    usage: 'joy-media assets <list|show|path|import|inspect> [options]',
    subcommands: [
      [
        'relink <id> <file.wav|file.png|file.mp4|file.cube> --project <catalog-id>',
        'Restore an attached original from matching bytes',
      ],
      ['inspect <id> --project <catalog-id>', 'Check the saved asset and its bound original bytes'],
      ['list', 'List assets in the local library'],
      ['show <id>', 'Show an asset record'],
      ['path <id>', 'Print an asset path'],
      [
        'import <local.wav|local.png|local.mp4|local.cube>',
        'Import PCM WAV, supported PNG, verified H.264 MP4, or 3D .cube LUT into a saved Desktop project',
      ],
    ],
    options: [
      ['--kind <image|audio|video|lut>', 'Filter assets by media kind'],
      ['--limit <1-200>', 'Return a bounded asset page'],
      ['--cursor <cursor>', 'Continue an unchanged asset listing'],
      ['--search <text>', 'Filter asset names and IDs'],
      ['--library <dir>', 'Asset library directory'],
      ['--project <catalog-id>', 'Native project to update when importing media'],
      ['--sqlite-path <path>', 'Native Desktop project database'],
      ['--json', 'Machine-readable output'],
    ],
  },
  caption: {
    summary: 'Inspect, import, or export saved subtitle cues as SRT, WebVTT, or ASS',
    usage: 'joy-media caption <cues|import|export|undo> [options]',
    subcommands: [
      [
        'cues --project <id> --clip <caption-clip-id> [--expected-revision <revision>]',
        'Read bounded clip-relative cues and stable cue IDs',
      ],
      [
        'export --project <id> --clip <id> --output <file.srt|file.vtt|file.ass> [--timeline-relative]',
        'Write clip-relative captions or root-timeline timestamps',
      ],
      [
        'import <file.srt|file.vtt> --project <id> --start <sec> --expected-revision <rev> --idempotency-key <key> --apply',
        'Import captions through saved-head CAS',
      ],
      [
        'undo --project <id> --expected-revision <import-result-rev> --idempotency-key <import-key> --apply',
        'Restore the exact revision before the current caption import',
      ],
    ],
  },
  catalog: {
    summary: 'Discover bundled fonts, title and caption templates, motion presets, and Looks',
    usage: 'joy-media catalog [list [family]|show <family> <id>] [--format json]',
    subcommands: [
      ['list [family]', 'Discover the local catalog families or entries'],
      ['show <family> <id>', 'Read metadata and available editor entry points'],
    ],
  },
  capabilities: {
    summary: 'Discover verified editor operations and local CLI routes',
    usage: 'joy-media capabilities [list|show <capability-id>] [--format json]',
    subcommands: [
      ['list', 'List registered operations and local delivery routes'],
      ['show <capability-id>', 'Show exact scope and arguments for one capability'],
    ],
  },
  schema: {
    summary: 'Show the versioned JSON and NDJSON response schema',
    usage: 'joy-media schema [--format json]',
  },
  operations: {
    summary: 'Read the registered editor operation descriptor',
    usage: 'joy-media operations [--json]',
    options: [['--json', 'Versioned machine-readable operation and host capability contract']],
    notes: [
      'Read-only discovery. Registered editor operations produce approval previews; this command does not execute or apply them.',
    ],
  },
  edit: {
    summary: 'Prepare and apply a deterministic edit to a saved Desktop project',
    usage:
      'joy-media edit <looks|effects|keyframes|appearance-keyframes|prepare|apply|undo> --project <catalog-id> [options]',
    subcommands: [
      [
        'looks [instance-id]',
        'Read all five Look packs, slots, control options, and saved instances',
      ],
      [
        'prepare look.apply <pack-id> --params <JSON>',
        'Apply bindings and controls; optional bakeFromAudio uses verified composition audio',
      ],
      [
        'prepare look.update <instance-id> --params <JSON>',
        'Update bindings/controls while protecting manual overrides',
      ],
      [
        'prepare look.resetOverrides <instance-id> --params <JSON>',
        'Reset the explicitly named bindingIds',
      ],
      [
        'prepare look.detach <instance-id>',
        'Detach the instance while retaining its appearance and motion',
      ],
      [
        'prepare effect.addObject --object <id> --effect <catalog-id> [--params <JSON>]',
        'Prepare an effect on a supported placed visual object',
      ],
      [
        'prepare color.setOutputGrade [--adjust <JSON>] [--wheels <JSON>] [--curves <JSON>] [--hsl <JSON>] [--lut <JSON>]',
        'Prepare whole-program Color controls',
      ],
      [
        'prepare adjustment.addLayer --clip <target-id> --track <target-track>',
        'Prepare the same neutral adjustment layer and timing as Desktop',
      ],
      [
        'appearance-keyframes --scope output --property <channel> | --object <id> --effect-instance <id> --param <key>',
        'Read output Color or object effect keys',
      ],
      [
        'effects --clip <id> --track <id> | effects --object <id> [--composition <id>]',
        'List ordered effects on an exact visual clip or supported object',
      ],
      [
        'prepare effect.addClip --clip <id> --track <id> --effect <catalog-id> [--params <JSON>]',
        'Prepare a built-in effect with catalog parameters',
      ],
      [
        'prepare effect.setClipParam --clip <id> --track <id> --effect-instance <id> --param <key> --param-value <JSON>',
        'Prepare one static effect parameter',
      ],
      [
        'prepare color.setClipGrade --clip <id> --track <id> [--adjust <JSON>] [--wheels <JSON>] [--curves <JSON>] [--hsl <JSON>] [--lut <JSON>]',
        'Prepare bounded clip Color controls',
      ],
      [
        'prepare effect.setClipKeyframe|effect.removeClipKeyframe --clip <id> --track <id> --effect-instance <id> --param <key> --at <composition-seconds> [--param-value <JSON>]',
        'Prepare one supported effect keyframe',
      ],
      [
        'prepare color.setClipKeyframe|color.removeClipKeyframe --clip <id> --track <id> --property <channel> --at <clip-local-seconds> [--param-value <JSON>]',
        'Prepare one supported Color keyframe',
      ],
      [
        'appearance-keyframes --clip <id> --track <id> [--effect-instance <id> --param <key> | --property <channel>]',
        'Read exact saved appearance keyframes and their time domain',
      ],
      [
        'prepare effect.setClipAmount --clip <id> --track <id> --effect-instance <id> --amount <0.01..1>',
        'Prepare an exact Sepia amount update',
      ],
      [
        'prepare effect.removeClip --clip <id> --track <id> --effect-instance <id>',
        'Prepare removal of one exact built-in effect entry',
      ],
      [
        'prepare media.replaceAsset <old-asset-id> <imported-replacement-id>',
        'Review a verified same-kind media substitution; retain original records and unsupported history references',
      ],
      [
        'prepare scene.setCamera <scene-id> <position-json> <target-json>',
        'Update saved 3D viewer camera; does not regenerate image-backed layers or enable 3D MP4 export',
      ],
      [
        'prepare timeline.duplicateClip --clip <id> --track <id> --start <seconds>',
        'Prepare a bounded source-preserving copy on the same visual track',
      ],
      [
        'prepare timeline.freezeFrame --clip <id> --track <id> --at <seconds> --duration <seconds>',
        'Insert a silent freeze hold in a supported root video clip',
      ],
      [
        'prepare timeline.toggleClipReverse --clip <id> --track <id>',
        'Prepare a bounded source-window-preserving video direction change',
      ],
      [
        'prepare timeline.setClipRate --clip <id> --track <id> --value <0.1..8>',
        'Prepare a source-range-preserving speed change on a supported root video clip',
      ],
      [
        'prepare effect.setClipEnabled --clip <id> --track <id> --effect-instance <id> --enabled true|false',
        'Prepare an effect enabled-state change',
      ],
      [
        'prepare effect.reorderClip --clip <id> --track <id> --effect-instance <id> --index <zero-based-position>',
        'Prepare one effect stack order change',
      ],
      [
        'prepare transform.setProperty --object <id> --clip <id> --track <id> --property x|y|scaleX|scaleY|rotationDeg --value <property-bounds>',
        'Prepare a scoped static position, scale, or rotation',
      ],
      [
        'prepare transform.setCrop <left> <top> <right> <bottom> --object <id> --clip <id> --track <id>',
        'Prepare picture crop with insets from 0 to 0.49',
      ],
      [
        'prepare motion.setKeyframe --object <id> --property <opacity|x|y|scaleX|scaleY|rotationDeg> --at <seconds> --value <number>',
        'Prepare a root composition-time keyframe: opacity 0..1, x/y ±100000, scale 0.001..1000, rotation ±3600',
      ],
      [
        'keyframes --object <id> --property <opacity|x|y|scaleX|scaleY|rotationDeg>',
        'List exact saved key times and interpolation for one root visual property',
      ],
      ['transitions', 'List saved transition IDs, presets, float controls and removal support'],
      [
        'transition-keyframes <transition-id> --param <name>',
        'List exact saved transition-local key times and values',
      ],
      [
        'prepare motion.removeKeyframe --object <id> --property <opacity|x|y|scaleX|scaleY|rotationDeg> --at <seconds>',
        'Prepare removal of one exact root visual keyframe',
      ],
      ['prepare text.setContent <object-id> <text>', 'Emit a frozen plan as JSON'],
      [
        'prepare timeline.splitClip --clip <id> --track <id> --at <seconds>',
        'Prepare a source-continuous asset split',
      ],
      [
        'prepare timeline.setSpeedCurve --clip <id> --track <id> (--preset <id> | --points <json>) [--target-duration <seconds>] [--keep-pitch false]',
        'Prepare an authored video speed curve shape change',
      ],
      [
        'prepare timeline.rateStretchClip --clip <id> --track <id> (--target-duration <seconds> | --edge <start|end> --target-time <seconds>) [--keep-pitch false]',
        'Prepare an authored video speed curve duration change',
      ],
      [
        'prepare transition.addAtJunction <outgoing-id> <incoming-id> --track <id> --duration <seconds> [--preset <catalog-id>]',
        'Prepare a root-track preset transition; default gl:fade, discover with catalog list transitions',
      ],
      [
        'prepare transition.setPreset <transition-id> --preset <catalog-id>',
        'Replace a saved transition preset and reset its static defaults while retaining keys',
      ],
      [
        'prepare transition.setParam <transition-id> --param <name> --param-value <JSON-number>',
        'Set one unanimated Desktop float control',
      ],
      [
        'prepare transition.setKeyframe <transition-id> --param <name> --at <local-seconds> --param-value <JSON-number>',
        'Set one exact transition-local float key',
      ],
      [
        'prepare transition.removeKeyframe <transition-id> --param <name> --at <local-seconds>',
        'Remove one exact transition-local float key',
      ],
      [
        'prepare transition.remove <transition-id>',
        'Prepare removal of one exact saved transition',
      ],
      [
        'prepare timeline.removeClip --clip <id> --track <id> [--ripple]',
        'Prepare a scoped clip removal',
      ],
      [
        'prepare text.insertTemplate <template-id> <text> --start <seconds> --duration <seconds> [--preset center|top|upper|bottom|lower-third] [--x-px <px>] [--y-px <px>] [--font-family <name>] [--font-weight <100..900>] [--font-size <8..512>] [--color <#RGB|#RRGGBB>] [--max-width <16..8192>] [--text-shadow <JSON>] [--accent-word <word>] [--accent-color <#RGB|#RRGGBB>] [--highlight-spans <JSON>]',
        'Insert a styled title object from a catalog template with optional typography, numeric placement, and word highlights',
      ],
      [
        'prepare text.setStyle <object-id> [--font-size <8..512>] [--color <#RGB|#RRGGBB>] [--font-family <name>] [--font-weight <100..900>] [--max-width <16..8192>] [--text-shadow <JSON|none>] [--accent-word <word>] [--accent-color <#RGB|#RRGGBB>] [--highlight-spans <JSON>] [--x-px <px>] [--y-px <px>]',
        'Update title typography, color, shadow, wrap width, numeric placement, and per-word/span highlights',
      ],
      [
        'prepare timeline.insertExistingAsset --track <id> --asset <id> --start <seconds> --duration <seconds>',
        'Place a registered project asset on a compatible timeline track',
      ],
      ['prepare caption.setBurnIn <true|false>', 'Prepare a project-wide caption burn-in change'],
      [
        'prepare caption.setSegmentText --clip <clip-id> <segment-id> <text>',
        'Prepare a caption cue text edit',
      ],
      [
        'prepare caption.setSegmentTiming --clip <clip-id> <segment-id> --start <seconds> --end <seconds>',
        'Prepare a caption cue timing edit',
      ],
      [
        'prepare timeline.addTrack <visual|audio> <name> --track <new-track-id>',
        'Prepare a new empty root timeline track',
      ],
      [
        'prepare timeline.setTrackLabelColor <track-id> <color|default>',
        'Set a track label color in a catalog-bound folder with saved command history',
      ],
      [
        'prepare timeline.setTrackLocked <track-id> <bool>',
        'Prepare a durable timeline lock change',
      ],
      [
        'prepare timeline.setTrackMuted <audio-track-id> <bool>',
        'Prepare a durable audio mute change',
      ],
      ['prepare timeline.setTrackSolo <track-id> <bool>', 'Prepare a durable track solo change'],
      ['prepare property.setTrackEnabled <track-id> <bool>', 'Prepare a track visibility change'],
      [
        'prepare timeline.reorderTracks <track-id>...',
        'Prepare a full-deck reorder; every track must appear once',
      ],
      ['apply <plan.json> --apply', 'Approve and apply a checked plan'],
      ['undo <plan.json> --apply', 'Restore the exact prior state if this edit is still current'],
    ],
    options: [
      ['--project <catalog-id>', 'Select the saved native project explicitly'],
      ['--sqlite-path <path>', 'Use the selected local project profile'],
      ['--effect-instance <id>', 'Select one exact saved effect instance'],
      ['--index <n>', 'Set the zero-based final effect stack position'],
      ['--json', 'Emit the versioned edit receipt or structured error'],
    ],
  },
  help: {
    summary: 'Show help for the CLI or one command',
    usage: 'joy-media help [command]',
  },
  skills: {
    summary: 'List and install shipped offline JOY Media agent skills',
    usage:
      'joy-media skills install --local [--dir <workspace>] [--skill joy-media-desktop|joy-media-cli|joy-film-craft|joy-media-assets] [--json] | joy-media skills list [--json]',
    subcommands: [
      ['list', 'List shipped offline agent skills and documentation files'],
      ['install --local', 'Install shipped skills offline into <workspace>/.agents/skills/'],
    ],
    options: [
      ['--local', 'Required for offline installation from shipped repository skills'],
      ['--dir <workspace>', 'Target workspace root (default: current working directory)'],
      [
        '--skill <name>',
        'Install only joy-media-desktop, joy-media-cli, joy-film-craft, or joy-media-assets (default: all)',
      ],
      ['--json', 'Machine-readable receipt with destination paths and SHA-256 hashes'],
    ],
    notes: [
      'Offline only: refuses remote URLs, symlinks/junctions, and path traversal outside the workspace.',
    ],
  },
  mcp: {
    summary: 'Run local JOY Media stdio MCP server with typed safe project tools',
    usage: 'joy-media mcp [--projects-root <dir>] [--output-root <dir>] [--sqlite-path <file>]',
    options: [
      ['--projects-root <dir>', 'Confine MCP project path access to this root directory'],
      ['--output-root <dir>', 'Confine MCP render outputs to this root directory'],
      ['--sqlite-path <file>', 'Profile SQLite catalog/head database path'],
    ],
  },
  stock: {
    summary:
      'Configure stock media keys, search providers, and pull assets into the local library or project',
    usage:
      'joy-media stock <auth list|auth set|auth remove|auth test|providers|search|pull> [options]',
    subcommands: [
      [
        'auth list',
        'List all stock media providers (pexels, pixabay, unsplash, coverr) and status',
      ],
      ['providers', 'Alias for stock auth list'],
      [
        'auth set <provider>',
        'Store a provider API key. For Unsplash, use the Access Key (Client-ID).',
      ],
      ['auth remove <provider>', 'Remove the stored key for a stock provider'],
      [
        'auth test [provider]',
        'Verify one or all configured stock provider keys against the provider API',
      ],
      [
        'search <query>',
        'Search configured stock providers (--kind all|image|video --provider all|pexels|pixabay|unsplash|coverr)',
      ],
      [
        'pull <stockId>',
        'Download <provider>:<image|video>:<id> into the Asset Library and optionally import/place in a project',
      ],
    ],
    options: [
      ['--api-key <KEY>, --key <KEY>', 'API key for stock auth set (or "-" to read stdin)'],
      ['--key-stdin', 'Read the provider API key cleanly from piped stdin'],
      ['--kind <all|image|video>', 'Filter stock search media kind (default: all)'],
      ['--provider <all|pexels|pixabay|unsplash|coverr>', 'Filter stock provider (default: all)'],
      ['--limit <n>', 'Maximum items per search request (default: 12)'],
      ['--page <n>', 'Search result page number (default: 1)'],
      ['--library-dir <dir>', 'Override the target local Asset Library directory'],
      [
        '--project <id-or-path>',
        'Also import the pulled stock asset into a saved project or .joyproj',
      ],
      ['--project-folder <dir>', 'Explicit .joyproj folder path for stock pull'],
      ['--place', 'Also insert the pulled stock asset onto the project timeline'],
      ['--track <track-id>', 'Target visual timeline track ID when --place is set'],
      ['--start <seconds>', 'Clip placement start time in seconds when --place is set'],
      ['--duration <seconds>', 'Clip duration in seconds when --place is set'],
      ['--expected-revision <rev>', 'Require exact project revision before importing/placing'],
      ['--idempotency-key <key>', 'Idempotency key for project commit when pulling into a project'],
      ['--sqlite-path <path>', 'Profile catalog/head SQLite database path'],
      ['--json', 'Emit machine-readable JSON output'],
    ],
  },
  bridges: {
    summary: 'Inspect or configure local open-weight model bridges (Strata LLM + WanGP visuals)',
    usage: 'joy-media bridges <status|set strata|set wangp> [options]',
    subcommands: [
      ['status [--probe]', 'Read ~/.joy-media/local-bridges.json and optionally probe health'],
      [
        'set strata --url <url>',
        'Update Strata endpoint, LAN opt-in, coexistence mode, effort, and timeout',
      ],
      ['set wangp --url <url>', 'Update WanGP MCP v2.1 endpoint, LAN opt-in, and auth mode'],
    ],
    options: [
      ['--probe', 'Probe Strata and WanGP endpoints during status'],
      ['--url <url>', 'Bridge endpoint URL (normalizes /v1 or /mcp)'],
      ['--allow-lan / --no-allow-lan', 'Opt in or disable RFC1918 LAN bridge addresses'],
      [
        '--coexistence <unload-during-visual|elastic-vram|keep-loaded>',
        'Single-GPU Strata/WanGP VRAM handoff mode',
      ],
      ['--effort <off|low|medium|high>', 'Default Strata reasoning effort'],
      ['--timeout-ms <ms>', 'Strata request timeout in milliseconds'],
      ['--auth <none|bearer-token|mcp-oauth>', 'WanGP MCP authentication mode'],
      ['--enable / --disable', 'Enable or disable the selected bridge'],
      ['--json', 'Emit machine-readable JSON output'],
    ],
  },
  generate: {
    summary: 'Generate local 0-credit video or image assets via WanGP MCP v2.1',
    usage: 'joy-media generate --provider wangp --kind <video|image> --prompt "..." [options]',
    options: [
      ['--provider <wangp>', 'Generation bridge provider (default: wangp)'],
      ['--kind <video|image>', 'Media kind to generate (required)'],
      ['--prompt "..."', 'Generation prompt (required)'],
      ['--model <id>', 'WanGP model ID'],
      ['--template <id>', 'WanGP template ID'],
      ['--project <dir>', 'Project directory for default output staging'],
      ['--aspect <ratio>', 'Aspect ratio preset (16:9, 9:16, 1:1, 4:5, 4:3)'],
      ['--resolution <WxH>', 'Explicit pixel resolution'],
      ['--duration <s>', 'Video duration in seconds'],
      ['--fps <n>', 'Video frame rate'],
      ['--seed <n>', 'Deterministic seed integer'],
      ['--steps <n>', 'Diffusion step count'],
      ['--negative-prompt "..."', 'Optional negative prompt'],
      ['--start-image <path>', 'Local image file for I2V / edit conditioning'],
      ['--output <path>', 'Explicit output file path'],
      ['--json', 'Emit machine-readable JSON output'],
    ],
  },
};

const COMMANDS = Object.keys(COMMAND_HELP);

export function printHelp(): void {
  printBanner();
  console.log(`  ${c('Usage:', 'bold')} joy-media <command> [subcommand] [options]\n`);
  console.log(`  ${c('Commands:', 'bold')}`);
  console.log(
    `    ${c('studio', 'cyan')} --project <catalog-id>              Model-free interactive local editor`,
  );
  console.log(
    `    ${c('graph', 'cyan')} inspect --project <catalog-id>       Inspect saved workflow topology`,
  );
  console.log(
    `    ${c('scene', 'cyan')} <inspect|validate|write-html|import-glb|place-preset> Inspect, validate, or place 3D & HTML scenes`,
  );
  console.log(
    `    ${c('workflow', 'cyan')} list | inspect <workflow-id>       Inspect bundled first-party workflows`,
  );
  console.log(
    `    ${c('agent', 'cyan')} [chat|run|probe|config|provider|model]  Full-power Joy Agent AI editing commands`,
  );
  console.log(
    `    ${c('project', 'cyan')} [list|create|show|inspect|open|rename|duplicate|trash|restore|status|export|package|import] Local projects and saved Desktop revisions`,
  );
  console.log(
    `    ${c('assets', 'cyan')} [list|show|path|import|relink|inspect] Read and import local assets (.wav, .png, .mp4, .cube)`,
  );
  console.log(
    `    ${c('stock', 'cyan')} [auth|providers|search|pull]   Search and pull stock photos & videos`,
  );
  console.log(
    `    ${c('operations', 'cyan')} [--json]                          Read editor operation availability`,
  );
  console.log(
    `    ${c('capabilities', 'cyan')} list | show <id>                Discover command scope and availability`,
  );
  console.log(
    `    ${c('schema', 'cyan')} [--format json]                        Print the machine response schema`,
  );
  console.log(
    `    ${c('edit', 'cyan')} [prepare|apply|undo]                 Revision-checked local edit`,
  );
  console.log(
    `    ${c('timeline', 'cyan')} [query|add-clip|split|trim|remove-clip] Inspect or edit timelines`,
  );
  console.log(
    `    ${c('track', 'cyan')} list --project <catalog-id>        Inspect saved timeline rows`,
  );
  console.log(
    `    ${c('speech', 'cyan')} <status|presets|transcribe|synthesize> Local speech readiness, MIT presets, STT & TTS`,
  );
  console.log(
    `    ${c('worker', 'cyan')} [status|speech|upscale|denoise]     Local AI worker & GPU inference`,
  );
  console.log(
    `    ${c('render', 'cyan')} [plan|headless|encode|cover|gif|sequence|storyboard|bus] [options] Render saved-project artifacts, video, cover, stills, storyboard, or bus audio`,
  );
  console.log(
    `    ${c('verify', 'cyan')} export <file.mp4|file.mov> [--json] Fully decode and verify MP4 or ProRes MOV exports`,
  );
  console.log(
    `    ${c('caption', 'cyan')} <cues|import|export|undo>          Inspect, import, export, or undo SRT/VTT/ASS captions`,
  );
  console.log(
    `    ${c('catalog', 'cyan')} [list|show]                        Discover bundled fonts, templates, motion, and Looks`,
  );
  console.log(
    `    ${c('job', 'cyan')} [start|list|show|wait|cancel]          Durable local MP4 delivery`,
  );
  console.log(
    `    ${c('qc', 'cyan')} <file> [--json]                          Technical quality check of one media file`,
  );
  console.log(
    `    ${c('benchmark', 'cyan')} [--system --media-engine --json]                 Diagnostic & benchmark suite`,
  );
  console.log(
    `    ${c('doctor', 'cyan')} [--json]                            System health check & diagnostics`,
  );
  console.log(
    `    ${c('doctor-local', 'cyan')}                      Explicit local checks: models, environments, provider settings`,
  );
  console.log(
    `    ${c('skills', 'cyan')} install --local | list         Install or list offline JOY Media agent skills`,
  );
  console.log(
    `    ${c('mcp', 'cyan')} [--projects-root <dir>]           Run local JOY Media stdio MCP server`,
  );
  console.log(
    `    ${c('help', 'cyan')} [command]                             Show this help guide or a command's help\n`,
  );
  console.log(`  ${c('Global options:', 'bold')}`);
  console.log(`    --json           Machine output: stdout carries only JSON, logs go to stderr`);
  console.log(`    --format json|ndjson    Versioned non-interactive output`);
  console.log(`    --help, -h       Show help (also: joy-media <command> --help)`);
  console.log(`    --version, -v    Print the CLI version\n`);
  console.log(`  ${c('Exit codes:', 'bold')} 0 ok · 1 failure · 2 usage error · 130 interrupted\n`);
  console.log(`  ${c('Examples:', 'bold')}`);
  console.log(
    `    ${c('joy-media agent chat', 'dim')}                          # Launch interactive Joy Agent REPL`,
  );
  console.log(
    `    ${c('joy-media agent run "split intro clip" --apply', 'dim')}# Run one-shot agent command`,
  );
  console.log(
    `    ${c('joy-media project list --native', 'dim')}               # List saved Desktop projects`,
  );
  console.log(
    `    ${c('joy-media assets list --kind image --json', 'dim')}     # Find image assets`,
  );
  console.log(
    `    ${c('joy-media assets import voice.wav --project <catalog-id> --json', 'dim')}  # Add a local WAV asset to a saved project`,
  );
  console.log(
    `    ${c('joy-media worker status', 'dim')}                       # Check RTX GPU and models`,
  );
  console.log(
    `    ${c('joy-media doctor', 'dim')}                              # Verify system environment\n`,
  );
}

/** Help for one command. Returns false if `command` is not a known command. */
export function printCommandHelp(command: string): boolean {
  const help = Object.hasOwn(COMMAND_HELP, command) ? COMMAND_HELP[command] : undefined;
  if (!help) return false;
  const maxInlineWidth = 48;
  const pad = (rows: ReadonlyArray<readonly [string, string]>): number => {
    const inlineMax = rows.reduce(
      (max, [left]) => (left.length + 2 <= maxInlineWidth ? Math.max(max, left.length) : max),
      0,
    );
    return Math.min(maxInlineWidth, Math.max(inlineMax + 2, 16));
  };
  const printRows = (rows: ReadonlyArray<readonly [string, string]>, colorLeft: boolean): void => {
    const width = pad(rows);
    for (const [left, right] of rows) {
      if (left.length + 2 > width) {
        console.log(`  ${colorLeft ? c(left, 'cyan') : left}`);
        console.log(`      ${right}`);
      } else {
        console.log(`  ${colorLeft ? c(left.padEnd(width), 'cyan') : left.padEnd(width)}${right}`);
      }
    }
  };
  console.log(`${c('Usage:', 'bold')} ${help.usage}\n`);
  console.log(`${help.summary}\n`);
  if (help.subcommands?.length) {
    console.log(c('Subcommands:', 'bold'));
    printRows(help.subcommands, true);
    console.log();
  }
  const options: ReadonlyArray<readonly [string, string]> = [
    ...(help.options ?? []),
    ['--help, -h', 'Show this help'],
  ];
  console.log(c('Options:', 'bold'));
  printRows(options, false);
  for (const note of help.notes ?? []) console.log(`\n${note}`);
  console.log();
  return true;
}

function parseFlags(v: Record<string, string | boolean | undefined>): CliFlags {
  const str = (key: string): string | undefined =>
    typeof v[key] === 'string' ? (v[key] as string) : undefined;
  return {
    bundle: str('bundle'),
    desktopData: str('desktop-data'),
    expectedRevision: str('expected-revision'),
    moments: str('moments'),
    expectedFrames: str('expected-frames'),
    expectedPackageDigest: str('expected-package-digest'),
    expectedArchiveDigest: str('expected-archive-digest'),
    encrypt: v.encrypt === true,
    keyFile: str('key-file'),
    remix: v.remix === true,
    report: str('report'),
    expectedGeneration: parseIntFlag('expected-generation', v['expected-generation'], {
      min: 0,
      max: Number.MAX_SAFE_INTEGER,
    }),
    project: str('project'),
    apply: v.apply === true,
    replace: v.replace === true,
    native: v.native === true,
    local: v.local === true,
    idempotencyKey: str('idempotency-key'),
    input: str('input'),
    name: str('name'),
    provider: str('provider'),
    model: str('model'),
    language: str('language'),
    speechModel: str('speech-model'),
    textFile: str('text-file'),
    consent: v.consent === true,
    libraryReference: v['library-reference'] === true,
    purpose: str('purpose'),
    apiKey: str('api-key'),
    key: str('key'),
    keyStdin: v['key-stdin'] === true,
    baseUrl: str('base-url') ?? str('url'),
    output: str('output'),
    width: parseIntFlag('width', v.width, NUMERIC_RANGES.width),
    height: parseIntFlag('height', v.height, NUMERIC_RANGES.height),
    fps: parseIntFlag('fps', v.fps, NUMERIC_RANGES.fps),
    track: str('track'),
    bus: str('bus'),
    clip: str('clip'),
    asset: str('asset'),
    start: parseFloatFlag('start', v.start, NUMERIC_RANGES.start),
    duration: parseFloatFlag('duration', v.duration, NUMERIC_RANGES.duration),
    end: parseFloatFlag('end', v.end, NUMERIC_RANGES.end),
    at: parseFloatFlag('at', v.at, NUMERIC_RANGES.at),
    object: str('object'),
    property: str('property'),
    value: parseFloatFlag('value', v.value),
    scale: parseIntFlag('scale', v.scale, NUMERIC_RANGES.scale),
    pan: parseFloatFlag('pan', v.pan),
    mute: v.mute === true,
    unmute: v.unmute === true,
    fontSize: parseIntFlag('font-size', v['font-size'], { min: 8, max: 512 }),
    fontFamily: str('font-family'),
    fontWeight: parseIntFlag('font-weight', v['font-weight'], { min: 100, max: 900 }),
    textShadow: str('text-shadow'),
    maxWidth: parseFloatFlag('max-width', v['max-width'], { min: 16, max: 8192 }),
    accentWord: str('accent-word'),
    accentColor: str('accent-color'),
    highlightSpans: str('highlight-spans'),
    xPx: parseFloatFlag('x-px', v['x-px'], { min: -100_000, max: 100_000 }),
    yPx: parseFloatFlag('y-px', v['y-px'], { min: -100_000, max: 100_000 }),
    color: str('color'),
    lift: parseFloatFlag('lift', v.lift, { min: -1, max: 1 }),
    gamma: parseFloatFlag('gamma', v.gamma, { min: 0.1, max: 4 }),
    gain: parseFloatFlag('gain', v.gain),
    saturation: parseFloatFlag('saturation', v.saturation, { min: 0, max: 2 }),
    enabled: str('enabled'),
    effect: str('effect'),
    effectInstance: str('effect-instance'),
    index: parseIntFlag('index', v.index, { min: 0, max: 1000000 }),
    amount: parseFloatFlag('amount', v.amount),
    params: str('params'),
    param: str('param'),
    paramValue: str('param-value'),
    adjust: str('adjust'),
    wheels: str('wheels'),
    curves: str('curves'),
    hsl: str('hsl'),
    lut: str('lut'),
    scope: str('scope'),
    sqlitePath: str('sqlite-path'),
    projectsRoot: str('projects-root'),
    outputRoot: str('output-root'),
    projectFolder: str('project-folder'),
    sourceDb: str('source-db'),
    backupDir: str('backup-dir'),
    restoreDb: str('restore-db'),
    expectedBackupDigest: str('expected-backup-digest'),
    desktopProfile: str('desktop-profile'),
    expectedProfileRevision: str('expected-profile-revision'),
    frameExtent: parseFloatFlag('frame-extent', v['frame-extent']),
    preset: str('preset'),
    bitrate: str('bitrate'),
    crf: parseIntFlag('crf', v.crf, { min: 0, max: 51 }),
    points: str('points'),
    targetDuration: str('target-duration'),
    targetTime: str('target-time'),
    keepPitch: str('keep-pitch'),
    edge: str('edge'),
    out: str('out'),
    concurrency: parseIntFlag('concurrency', v.concurrency, {
      min: 1,
      max: 32,
      allowZero: false,
    }),
    json: v.json === true,
    system: v.system === true,
    'media-engine': v['media-engine'] === true,
    ripple: v.ripple === true,
    timelineRelative: v['timeline-relative'] === true,
    allowMissing: v['allow-missing'] === true,
    hostReport: v['host-report'] === true,
    headlessFixture: str('headless-fixture'),
    requireWebgl: v['require-webgl'] === true,
    checksumManifest: str('checksum-manifest'),
    slot: str('slot'),
    acceptPublicEndpoint: v['accept-public-endpoint'] === true,
    oauth: v.oauth === true,
    profile: str('profile'),
    instructions: str('instructions'),
    temperature: str('temperature'),
    maxOutputTokens: str('max-output-tokens'),
    kind: str('kind'),
    search: str('search'),
    library: str('library'),
    libraryDir: str('library-dir'),
    page: parseIntFlag('page', v.page, { min: 1, max: 10_000 }),
    place: v.place === true,
    composition: str('composition'),
    limit: parseIntFlag('limit', v.limit, { min: 1, max: 200 }),
    cursor: str('cursor'),
    dir: str('dir'),
    skill: str('skill'),
    sha256: str('sha256'),
    startUs: str('start-us'),
    durationUs: str('duration-us'),
    camera: str('camera'),
    lighting: str('lighting'),
    take: str('take'),
    loopDurationUs: str('loop-duration-us'),
    sceneId: str('scene-id'),
    withCapabilities: v['with-capabilities'] === true,
    compact: v.compact === true,
    budget: str('budget'),
    noPlace: v['no-place'] === true,
    job: str('job'),
    deliver: v.deliver === true,
    cancel: v.cancel === true,
    quality: str('quality'),
    proofFrame: parseIntFlag('proof-frame', v['proof-frame'], { min: 0, max: 1_000_000 }),
    strictRange: v['strict-range'] === true,
    maxWaitMs: parseIntFlag('max-wait-ms', v['max-wait-ms'], { min: 1, max: 600_000 }),
    budgetMs: parseIntFlag('budget-ms', v['budget-ms'], { min: 1, max: 600_000 }),
    rate: str('rate'),
    spec: str('spec'),
    source: str('source'),
    inlineSource: str('inline-source'),
    presetFallback: str('preset-fallback'),
    scultaBin: str('sculta-bin'),
    scultaSource: str('sculta-source'),
    probe: v.probe === true,
    allowLan: v['allow-lan'] === true,
    noAllowLan: v['no-allow-lan'] === true,
    coexistence: str('coexistence'),
    effort: str('effort'),
    timeoutMs: parseIntFlag('timeout-ms', v['timeout-ms'], { min: 1, max: 1_800_000 }),
    auth: str('auth'),
    enable: v.enable === true,
    disable: v.disable === true,
    prompt: str('prompt'),
    template: str('template'),
    aspect: str('aspect'),
    resolution: str('resolution'),
    seed: parseIntFlag('seed', v.seed, { min: -1, max: 4_294_967_295 }),
    steps: parseIntFlag('steps', v.steps, { min: 1, max: 200 }),
    negativePrompt: str('negative-prompt'),
    startImage: str('start-image'),
  };
}

export function parseStudioEditArguments(
  args: readonly string[],
  optionNames: readonly string[],
  rejectRepeatedOptions = false,
): { readonly positionals: string[]; readonly flags: CliFlags } {
  const options: Record<string, CliOptionSpec> = {};
  for (const name of optionNames) {
    if (Object.hasOwn(CLI_OPTIONS, name)) {
      options[name] = CLI_OPTIONS[name as keyof typeof CLI_OPTIONS];
    }
  }
  const parsed = parseCommandLine(args, options);
  if (parsed.error) throw parsed.error;
  if (rejectRepeatedOptions && (parsed.repeatedOptions?.length ?? 0) > 0)
    throw new UsageError(
      'Transition options must not be repeated: ' +
        parsed.repeatedOptions!.map((name) => '--' + name).join(', '),
    );
  return { positionals: parsed.positionals, flags: parseFlags(parsed.values) };
}

/** `<message>. Run "joy-media <command> --help" for usage.` */
function withUsageHint(message: string, command: string | undefined): string {
  const known = command !== undefined && Object.hasOwn(COMMAND_HELP, command);
  const sentence = /[.?!]$/.test(message) ? message : `${message}.`;
  return `${sentence} Run "joy-media ${known ? `${command} ` : ''}--help" for usage.`;
}

function reportUsageError(command: string | undefined, message: string, json: boolean): void {
  const detail = withUsageHint(message, command);
  if (!json) {
    logError(detail);
    return;
  }
  if (command === 'render' || command === 'benchmark') {
    // `render --json` and `benchmark --json` are NDJSON streams even when
    // validation fails before they start. Keep the terminal failure
    // machine-readable on stdout, as one line.
    const failure = { type: 'error', code: 'usage_error', message: detail };
    if (!emitStructuredCliValue(failure)) console.log(JSON.stringify(failure));
  } else {
    printJson({ code: 'usage_error', error: detail });
  }
}

function unknownCommandMessage(command: string, json = false): string {
  const guess = suggest(command, COMMANDS);
  const hint = guess ? ` Did you mean "${guess}"?` : '';
  const help = json ? 'joy-media help' : c('joy-media help', 'cyan');
  return `Unknown command "${command}".${hint} Run ${help} for usage.`;
}

/** Unknown command: exit 1, a document on stdout under `--json`, text on stderr otherwise. */
function reportUnknownCommand(command: string, json: boolean): number {
  if (json) printJson({ code: 'unknown_command', error: unknownCommandMessage(command, true) });
  else logError(unknownCommandMessage(command));
  return 1;
}

/** `--json --help`: the same facts as the text help, as one document. */
function printHelpJson(command: string | undefined, versioned = false): void {
  const entry = (name: string, help: CommandHelp) => ({
    name,
    summary: help.summary,
    usage: help.usage,
    subcommands: (help.subcommands ?? []).map(([name, summary]) => ({ name, summary })),
    options: (help.options ?? []).map(([flag, summary]) => ({ flag, summary })),
    notes: help.notes ?? [],
  });
  if (command !== undefined && Object.hasOwn(COMMAND_HELP, command)) {
    const help = entry(command, COMMAND_HELP[command] as CommandHelp);
    printJson(
      versioned
        ? {
            ...help,
            machineActions: Object.hasOwn(MACHINE_COMMAND_ROUTES, command)
              ? MACHINE_COMMAND_ROUTES[command]
              : [],
          }
        : help,
    );
    return;
  }
  printJson({
    name: 'joy-media',
    version: CLI_VERSION,
    usage: 'joy-media <command> [subcommand] [options]',
    exitCodes: { '0': 'ok', '1': 'failure', '2': 'usage error', '130': 'interrupted' },
    commands: Object.entries(COMMAND_HELP).map(([name, help]) => entry(name, help)),
    ...(versioned && {
      machine: {
        schemaVersion: 1,
        formats: ['json', 'ndjson'],
        routes: MACHINE_COMMAND_ROUTES,
        exitCodes: {
          '0': 'success',
          '1': 'command failure',
          '2': 'invalid invocation',
          '130': 'SIGINT',
          '143': 'SIGTERM',
        },
        options: [
          '--non-interactive',
          '--request-id',
          '--diagnostics',
          '--timeout-ms',
          '--input',
          '--dry-run',
          '--expected-revision',
          '--expected-generation',
        ],
      },
    }),
  });
}

export async function runCli(argv: string[]): Promise<number> {
  if (argv[0] === 'paired-title') {
    const { runPairedTitleCommand } = await import('./commands/paired-title-command.js');
    return runPairedTitleCommand(argv.slice(1));
  }
  setMachineOutput(false);
  try {
    return await dispatch(argv);
  } finally {
    setMachineOutput(false);
  }
}

async function dispatch(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseCommandLine(argv, CLI_OPTIONS);
  } catch (err) {
    logError(`Failed to parse CLI arguments: ${formatError(err)}`);
    return 2;
  }

  if (usesMachineContract(argv)) {
    return runMachineCommand(parsed, COMMANDS, dispatchParsed);
  }
  return dispatchParsed(parsed);
}

async function dispatchParsed(
  parsed: ParsedCommandLine,
  machine?: CliFlags['machine'],
): Promise<number> {
  const { values, positionals } = parsed;
  setMachineOutput(values.json === true);
  const [command, ...subArgs] = positionals;

  if (parsed.version) {
    if (values.json === true) printJson({ name: 'joy-media', version: CLI_VERSION });
    else console.log(`JOY Media CLI v${CLI_VERSION}`);
    return 0;
  }

  if (parsed.help) {
    // `help project --help` -> project's help; `help --help` -> help's own help.
    const target = command === 'help' ? (subArgs[0] ?? 'help') : command;
    if (values.json === true) printHelpJson(target, machine !== undefined);
    else if (target === undefined || !printCommandHelp(target)) printHelp();
    return 0;
  }

  if (parsed.error) {
    reportUsageError(command, parsed.error.message, values.json === true);
    return 2;
  }

  if (command === undefined) {
    if (values.json === true) printHelpJson(undefined, machine !== undefined);
    else printHelp();
    return 0;
  }

  const speedPrepare =
    command === 'edit' && subArgs[0] === 'prepare' && isSpeedEditKind(subArgs[1]);
  if (speedPrepare) {
    const allowed = [
      'clip',
      'track',
      'preset',
      'project',
      'project-folder',
      'expected-revision',
      'sqlite-path',
      'json',
      ...SPEED_EDIT_OPTIONS,
    ];
    const unsupported = Object.keys(values).find((name) => !allowed.includes(name));
    if (unsupported !== undefined || (parsed.repeatedOptions?.length ?? 0) > 0) {
      reportUsageError(
        command,
        unsupported === undefined
          ? 'Speed edit options must not be repeated.'
          : 'Unsupported speed edit option --' + unsupported + '.',
        values.json === true,
      );
      return 2;
    }
  } else if (SPEED_EDIT_OPTIONS.some((name) => Object.hasOwn(values, name))) {
    reportUsageError(
      command,
      'Speed edit options require edit prepare for a speed operation.',
      values.json === true,
    );
    return 2;
  }

  if (
    command === 'edit' &&
    subArgs[0] === 'prepare' &&
    isTransitionOperationKind(subArgs[1]) &&
    (parsed.repeatedOptions?.length ?? 0) > 0
  ) {
    reportUsageError(
      command,
      'Transition options must not be repeated: ' +
        parsed.repeatedOptions!.map((name) => '--' + name).join(', '),
      values.json === true,
    );
    return 2;
  }

  if (
    ((command === 'render' &&
      (subArgs[0] === 'encode' ||
        subArgs[0] === 'cover' ||
        subArgs[0] === 'gif' ||
        subArgs[0] === 'sequence' ||
        subArgs[0] === 'bus' ||
        subArgs[0] === 'workprint' ||
        subArgs[0] === 'master')) ||
      (command === 'job' && subArgs[0] === 'start')) &&
    parsed.repeatedOptions?.some((name) => name === 'start' || name === 'end')
  ) {
    reportUsageError(
      command,
      'Render range options --start and --end must not be repeated.',
      values.json === true,
    );
    return 2;
  }

  let flags: CliFlags;
  try {
    flags = parseFlags(values);
    if (flags.local && command !== 'skills') {
      reportUsageError(command, '--local is supported only by skills install.', flags.json);
      return 2;
    }
    if ((flags.dir !== undefined || flags.skill !== undefined) && command !== 'skills') {
      reportUsageError(command, '--dir and --skill are supported only by skills.', flags.json);
      return 2;
    }
    if (
      (flags.compact === true || flags.budget !== undefined) &&
      !(command === 'project' && (subArgs[0] === 'inspect' || subArgs[0] === 'show'))
    ) {
      reportUsageError(
        command,
        '--compact and --budget are supported only by project inspect and project show.',
        flags.json,
      );
      return 2;
    }
    if (flags.noPlace === true && !(command === 'scene' && subArgs[0] === 'write-html')) {
      reportUsageError(command, '--no-place is supported only by scene write-html.', flags.json);
      return 2;
    }
    if (
      command === 'edit' &&
      (subArgs[0] === 'apply' || subArgs[0] === 'undo') &&
      parsed.repeatedOptions !== undefined
    )
      flags.repeatedOptions = parsed.repeatedOptions;
    if (machine !== undefined) {
      flags.machine = machine;
      flags.expectedRevision =
        typeof values['expected-revision'] === 'string' ? values['expected-revision'] : undefined;
      flags.expectedGeneration = parseIntFlag(
        'expected-generation',
        values['expected-generation'],
        {
          min: 0,
          max: Number.MAX_SAFE_INTEGER,
        },
      );
      flags.dryRun = values['dry-run'] === true;
    }
  } catch (err) {
    if (err instanceof UsageError) {
      reportUsageError(command, err.message, values.json === true);
      if (machine === undefined && process.env.JOY_CLI_DEBUG) {
        console.error(err.stack);
      }
      return 2;
    }
    throw err;
  }

  if (
    (flags.desktopProfile !== undefined ||
      flags.expectedProfileRevision !== undefined ||
      flags.frameExtent !== undefined) &&
    !['settings', 'guide', 'workspace', 'plugin', 'profile', 'studio'].includes(command)
  ) {
    reportUsageError(
      command,
      'Desktop profile options require a profile command or profile Studio',
      flags.json,
    );
    return 2;
  }
  const interchangeImportSubs = [
    'otio-import',
    'fcpxml-import',
    'xmeml-import',
    'capcut-import',
    'jianying-import',
  ];
  const interchangeExportSubs = [
    'otio-export',
    'fcpxml-export',
    'xmeml-export',
    'capcut-export',
    'jianying-export',
  ];
  if (
    flags.projectsRoot !== undefined &&
    command !== 'mcp' &&
    !(command === 'agent' && subArgs[0] === 'mcp') &&
    !(
      command === 'scene' &&
      (subArgs[0] === 'import-glb' ||
        subArgs[0] === 'place-preset' ||
        subArgs[0] === 'generate-prop' ||
        subArgs[0] === 'write-html')
    ) &&
    !(
      command === 'project' &&
      (subArgs[0] === 'list' ||
        subArgs[0] === 'create' ||
        subArgs[0] === 'duplicate' ||
        subArgs[0] === 'migrate' ||
        subArgs[0] === 'show' ||
        subArgs[0] === 'inspect' ||
        subArgs[0] === 'archive-pack' ||
        subArgs[0] === 'archive-unpack' ||
        (subArgs[0] === 'package' && subArgs[1] === 'unpack') ||
        (subArgs[0] === 'interchange' && interchangeImportSubs.includes(subArgs[1] ?? '')))
    )
  ) {
    reportUsageError(
      command,
      '--projects-root is only valid for project list, create, duplicate, migrate, package unpack, archive-pack, archive-unpack or interchange import.',
      flags.json,
    );
    return 2;
  }
  if (
    flags.report !== undefined &&
    !(
      command === 'project' &&
      subArgs[0] === 'interchange' &&
      interchangeExportSubs.includes(subArgs[1] ?? '')
    )
  ) {
    reportUsageError(
      command,
      '--report is only valid for project interchange export subcommands.',
      flags.json,
    );
    return 2;
  }
  if (
    flags.sourceDb !== undefined &&
    !(command === 'project' && (subArgs[0] === 'migrate' || subArgs[0] === 'migrate-rollback'))
  ) {
    reportUsageError(
      command,
      '--source-db is only valid for project migrate or migrate-rollback.',
      flags.json,
    );
    return 2;
  }
  if (
    flags.backupDir !== undefined &&
    !(command === 'project' && (subArgs[0] === 'migrate' || subArgs[0] === 'migrate-rollback'))
  ) {
    reportUsageError(
      command,
      '--backup-dir is only valid for project migrate or migrate-rollback.',
      flags.json,
    );
    return 2;
  }
  if (
    (flags.restoreDb !== undefined || flags.expectedBackupDigest !== undefined) &&
    !(command === 'project' && subArgs[0] === 'migrate-rollback')
  ) {
    reportUsageError(
      command,
      '--restore-db and --expected-backup-digest are only valid for project migrate-rollback.',
      flags.json,
    );
    return 2;
  }
  if (flags.bus !== undefined && !(command === 'render' && subArgs[0] === 'bus')) {
    reportUsageError(command, '--bus is supported only by render bus.', flags.json);
    return 2;
  }
  if (flags.moments !== undefined && !(command === 'render' && subArgs[0] === 'storyboard')) {
    reportUsageError(command, '--moments is supported only by render storyboard.', flags.json);
    return 2;
  }
  if (
    flags.projectFolder !== undefined &&
    !(
      (command === 'project' &&
        ([
          'open',
          'export',
          'show',
          'inspect',
          'duplicate',
          'status',
          'trash',
          'restore',
          'migrate-rollback',
          'archive-pack',
        ].includes(subArgs[0] ?? '') ||
          (subArgs[0] === 'package' && subArgs[1] === 'pack') ||
          (subArgs[0] === 'interchange' && interchangeExportSubs.includes(subArgs[1] ?? '')))) ||
      (command === 'assets' && subArgs[0] === 'inspect') ||
      (command === 'stock' && subArgs[0] === 'pull') ||
      (command === 'agent' && ['chat', 'run'].includes(subArgs[0] ?? 'chat')) ||
      (command === 'render' &&
        (subArgs[0] === 'headless' ||
          subArgs[0] === 'encode' ||
          subArgs[0] === 'cover' ||
          subArgs[0] === 'gif' ||
          subArgs[0] === 'sequence' ||
          subArgs[0] === 'storyboard' ||
          subArgs[0] === 'bus' ||
          subArgs[0] === 'workprint' ||
          subArgs[0] === 'master')) ||
      (command === 'monitor' && subArgs[0] === 'frame') ||
      command === 'edit' ||
      (command === 'timeline' && subArgs[0] === 'query') ||
      (command === 'track' && (subArgs[0] === 'list' || subArgs[0] === 'create')) ||
      (command === 'scene' &&
        (subArgs[0] === 'inspect-glb' ||
          subArgs[0] === 'check-resources' ||
          subArgs[0] === 'import-glb' ||
          subArgs[0] === 'place-preset' ||
          subArgs[0] === 'generate-prop' ||
          subArgs[0] === 'write-html'))
    )
  ) {
    reportUsageError(command, '--project-folder is not supported for this command.', flags.json);
    return 2;
  }
  try {
    switch (command) {
      case 'agent': {
        const [{ ConfigFileError, migrateLegacyProviders }, { handleAgentCommand }] =
          await Promise.all([import('./utils/config.js'), import('./commands/agent-cmd.js')]);
        try {
          migrateLegacyProviders();
        } catch (err) {
          if (!(err instanceof ConfigFileError)) throw err;
        }
        return await handleAgentCommand(subArgs, flags);
      }
      case 'assets': {
        const { handleAssetsCommand } = await import('./commands/assets-cmd.js');
        return await handleAssetsCommand(subArgs, flags);
      }
      case 'bridges': {
        const { handleBridgesCommand } = await import('./commands/bridges-cmd.js');
        return await handleBridgesCommand(subArgs, flags);
      }
      case 'generate': {
        const { handleGenerateCommand } = await import('./commands/generate-cmd.js');
        return await handleGenerateCommand(subArgs, flags);
      }
      case 'stock': {
        const { handleStockCommand } = await import('./commands/stock-cmd.js');
        return await handleStockCommand(subArgs, flags);
      }
      case 'operations': {
        const { handleOperationsCommand } = await import('./commands/operations-cmd.js');
        return await handleOperationsCommand(subArgs, flags);
      }
      case 'caption': {
        const { handleCaptionCommand } = await import('./commands/caption-cmd.js');
        return await handleCaptionCommand(subArgs, flags);
      }
      case 'catalog': {
        const { handleCatalogCommand } = await import('./commands/catalog.js');
        return handleCatalogCommand(subArgs, flags);
      }
      case 'capabilities': {
        const { handleCapabilityCommand } = await import('./commands/operations-cmd.js');
        return handleCapabilityCommand(subArgs, flags);
      }
      case 'schema': {
        const { handleMachineSchemaCommand } = await import('./commands/operations-cmd.js');
        return handleMachineSchemaCommand(subArgs, flags);
      }
      case 'edit': {
        const { handleFolderAwareEdit } = await import('./commands/edit-cmd.js');
        return await handleFolderAwareEdit(subArgs, flags);
      }
      case 'settings':
      case 'guide':
      case 'workspace':
      case 'plugin':
      case 'profile': {
        const { handleProfileCommand } = await import('./commands/profile-command.js');
        return handleProfileCommand(command, subArgs, flags);
      }
      case 'studio': {
        const { handleStudioCommand } = await import('./commands/studio.js');
        return await handleStudioCommand(subArgs, flags, parseStudioEditArguments);
      }
      case 'project': {
        const { handleProjectCommand } = await import('./commands/project-cmd.js');
        return await handleProjectCommand(subArgs, flags);
      }
      case 'graph': {
        const { handleSavedGraphCommand } = await import('./commands/saved-graph-cmd.js');
        return handleSavedGraphCommand(subArgs, flags);
      }
      case 'scene': {
        const { handleSceneCommand } = await import('./commands/scene-cmd.js');
        return await handleSceneCommand(subArgs, flags);
      }
      case 'workflow': {
        const { handleWorkflowCommand } = await import('./commands/workflow-cmd.js');
        return handleWorkflowCommand(subArgs, flags);
      }
      case 'timeline': {
        if (subArgs[0] === 'query') {
          const { handleFolderAwareTimelineQuery } =
            await import('./commands/saved-timeline-query.js');
          return await handleFolderAwareTimelineQuery('timeline', subArgs.slice(1), flags);
        }
        const { handleTimelineCommand } = await import('./commands/timeline-cmd.js');
        return await handleTimelineCommand(subArgs, flags);
      }
      case 'track': {
        if (subArgs[0] === 'list') {
          const { handleFolderAwareTimelineQuery } =
            await import('./commands/saved-timeline-query.js');
          return await handleFolderAwareTimelineQuery('track', subArgs.slice(1), flags);
        }
        if (subArgs[0] === 'create') {
          const { handleTrackCreateCommand } = await import('./commands/edit-cmd.js');
          return await handleTrackCreateCommand(subArgs.slice(1), flags);
        }
        reportUsageError(
          'track',
          'Use track list --project <catalog-id> or track create <visual|audio> <name> --project <catalog-id> [--track <id>]',
          flags.json,
        );
        return 2;
      }
      case 'speech': {
        const { handleSpeechCommand } = await import('./commands/speech-command.js');
        return await handleSpeechCommand(subArgs, flags);
      }
      case 'worker': {
        const { handleWorkerCommand } = await import('./commands/worker-cmd.js');
        return await handleWorkerCommand(subArgs, flags);
      }
      case 'render': {
        if (subArgs[0] === '_film-worker') {
          const { runFilmWorkerSubcommand } = await import('./commands/film-render.js');
          return await runFilmWorkerSubcommand(subArgs.slice(1), flags);
        }
        if (subArgs[0] === 'workprint') {
          const { handleRenderWorkprintCommand } = await import('./commands/film-render.js');
          return await handleRenderWorkprintCommand(subArgs.slice(1), flags);
        }
        if (subArgs[0] === 'master') {
          const { handleRenderMasterCommand } = await import('./commands/film-render.js');
          return await handleRenderMasterCommand(subArgs.slice(1), flags);
        }
        if (subArgs[0] === 'status') {
          const { handleRenderStatusCommand } = await import('./commands/film-render.js');
          return await handleRenderStatusCommand(subArgs.slice(1), flags);
        }
        if (subArgs[0] === 'headless') {
          return await handleRenderHeadlessProjectCommand(subArgs.slice(1), flags);
        }
        if (subArgs[0] === 'encode') {
          const { handleRenderEncodeCommand } = await import('./commands/render-encode.js');
          return await handleRenderEncodeCommand(subArgs.slice(1), flags);
        }
        if (subArgs[0] === 'cover') {
          const { handleRenderCoverCommand } = await import('./commands/monitor-frame.js');
          return await handleRenderCoverCommand(subArgs.slice(1), flags);
        }
        if (subArgs[0] === 'gif') {
          const { handleRenderGifCommand } = await import('./commands/render-encode.js');
          return await handleRenderGifCommand(subArgs.slice(1), flags);
        }
        if (subArgs[0] === 'sequence') {
          const { handleRenderSequenceCommand } = await import('./commands/render-encode.js');
          return await handleRenderSequenceCommand(subArgs.slice(1), flags);
        }
        if (subArgs[0] === 'bus') {
          const { handleRenderBusCommand } = await import('./commands/render-encode.js');
          return await handleRenderBusCommand(subArgs.slice(1), flags);
        }
        if (subArgs[0] === 'storyboard') {
          const { handleRenderStoryboardCommand } = await import('./commands/storyboard-export.js');
          return await handleRenderStoryboardCommand(subArgs.slice(1), flags);
        }
        return await handleRenderCommand(subArgs[0] === 'plan' ? subArgs.slice(1) : subArgs, flags);
      }
      case 'monitor': {
        const { handleMonitorFrameCommand } = await import('./commands/monitor-frame.js');
        return await handleMonitorFrameCommand(subArgs, flags);
      }
      case 'verify': {
        const { handleVerifyExportCommand } = await import('./commands/verify-export-cmd.js');
        return await handleVerifyExportCommand(subArgs, flags);
      }
      case 'job': {
        const { handleRenderJobCommand } = await import('./commands/render-jobs.js');
        return await handleRenderJobCommand(subArgs, flags);
      }
      case 'qc': {
        const { handleQcCommand } = await import('./commands/qc-cmd.js');
        return await handleQcCommand(subArgs, flags);
      }
      case 'benchmark': {
        const { handleBenchmarkCommand } = await import('./commands/benchmark-cmd.js');
        return await handleBenchmarkCommand(subArgs, flags);
      }
      case 'doctor': {
        const { handleDoctorCommand } = await import('./commands/doctor-cmd.js');
        return await handleDoctorCommand(subArgs, flags);
      }
      case 'doctor-local': {
        const { handleDoctorLocalCommand } = await import('./commands/doctor-local-cmd.js');
        return await handleDoctorLocalCommand(flags);
      }
      case 'skills': {
        const { handleSkillsCommand } = await import('./commands/skills-cmd.js');
        return await handleSkillsCommand(subArgs, {
          local: flags.local === true,
          dir: flags.dir,
          skill: flags.skill,
          json: flags.json,
        });
      }
      case 'mcp': {
        const { resolveMcpHostOptions, serveMcp } = await import('./mcp-stdio.js');
        await serveMcp(
          process.stdin,
          process.stdout,
          resolveMcpHostOptions({
            ...(flags.sqlitePath === undefined ? {} : { sqlitePath: flags.sqlitePath }),
            ...(flags.projectsRoot === undefined ? {} : { projectsRoot: flags.projectsRoot }),
            ...(flags.outputRoot === undefined ? {} : { outputRoot: flags.outputRoot }),
          }),
        );
        return 0;
      }
      case 'help': {
        const target = subArgs[0];
        if (flags.json) {
          if (target !== undefined && !Object.hasOwn(COMMAND_HELP, target)) {
            return reportUnknownCommand(target, true);
          }
          printHelpJson(target, machine !== undefined);
          return 0;
        }
        if (target === undefined) {
          printHelp();
          return 0;
        }
        if (printCommandHelp(target)) return 0;
        return reportUnknownCommand(target, false);
      }
      default:
        return reportUnknownCommand(command, flags.json);
    }
  } catch (err) {
    return handleUnhandledError(err, command);
  }
}

export function formatError(err: unknown): string {
  if (err instanceof Error) {
    if (err.stack && process.env.JOY_CLI_DEBUG) {
      return `${err.message}\n${err.stack}`;
    }
    return err.message || err.name;
  }
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

export function handleUnhandledError(err: unknown, context?: string): number {
  if (err instanceof UsageError) {
    logError(err.message);
    return 2;
  }
  const ctx = context ? ` (during "${context}")` : '';
  // With JOY_CLI_DEBUG, formatError() appends the stack. Diagnostics belong on
  // stderr: stdout may be a JSON stream.
  logError(`Unexpected error${ctx}: ${formatError(err)}`);
  return 1;
}
