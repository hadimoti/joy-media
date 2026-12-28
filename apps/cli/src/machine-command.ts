import { createHash, randomUUID } from 'node:crypto';
import type { CliFlags } from './cli.js';
import type { ParsedCommandLine } from './utils/flags.js';
import { withStructuredCliOutput } from './utils/logger.js';
import {
  FOLDER_DUPLICATE_CLEANUP_WARNING,
  FOLDER_CREATION_CLEANUP_WARNING,
  FOLDER_MIGRATION_CLEANUP_WARNING,
} from './utils/folder-cleanup-warning.js';
import { migrationDiagnostics, type MigrationDiagnostics } from './utils/migration-diagnostics.js';
import { CommandFailure } from './utils/project-loader.js';

const OPTIONS = new Set([
  '--format',
  '--non-interactive',
  '--request-id',
  '--diagnostics',
  '--timeout-ms',
  '--input',
  '--expected-revision',
  '--expected-profile-revision',
  '--expected-generation',
  '--dry-run',
]);
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const REVISION = /^[A-Za-z0-9._:-]{1,256}$/u;
const GENERATED_CREATE_KEY =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const MAX_INPUT_BYTES = 8192 + 2048;
const INPUT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export const MACHINE_COMMAND_ROUTES: Readonly<Record<string, readonly string[]>> = {
  settings: ['show', 'set'],
  guide: ['show', 'add', 'move', 'remove', 'clear'],
  workspace: ['list', 'show', 'restore'],
  plugin: ['list', 'inspect', 'enable', 'disable'],
  profile: ['apply', 'undo'],
  worker: ['speech'],
  studio: ['speech'],
  speech: ['status', 'presets', 'transcribe', 'synthesize', 'captions', 'evaluate'],
  project: [
    'list',
    'create',
    'show',
    'inspect',
    'open',
    'rename',
    'duplicate',
    'trash',
    'restore',
    'status',
    'migrate',
    'migrate-rollback',
    'export',
    'import',
    'package',
    'interchange',
  ],
  assets: ['list', 'show', 'path', 'import', 'inspect', 'relink'],
  graph: ['inspect'],
  scene: ['inspect', 'import-glb', 'place-preset', 'generate-prop', 'validate', 'write-html'],
  workflow: ['list', 'inspect'],
  edit: [
    'looks',
    'effects',
    'keyframes',
    'appearance-keyframes',
    'transitions',
    'transition-keyframes',
    'prepare',
    'apply',
    'undo',
  ],
  operations: [''],
  capabilities: ['list', 'show'],
  catalog: ['list', 'show'],
  caption: ['cues', 'export', 'import', 'undo'],
  monitor: ['frame'],
  schema: [''],
  job: ['start', 'list', 'show', 'wait', 'cancel'],
  render: [
    'plan',
    'encode',
    'cover',
    'gif',
    'sequence',
    'storyboard',
    'bus',
    'workprint',
    'master',
    'status',
  ],
  track: ['list'],
  timeline: ['query'],
  verify: ['export'],
};
const DEFAULT_ACTION: Readonly<Record<string, string>> = {
  settings: 'show',
  guide: 'show',
  workspace: 'list',
  plugin: 'list',
  capabilities: 'list',
  catalog: 'list',
  project: 'list',
  assets: 'list',
  render: 'plan',
  workflow: 'list',
};

type MachineError = MigrationDiagnostics & {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly remediation: string;
  readonly currentRevision?: string | null;
  readonly review?: { readonly command: 'edit prepare' };
  readonly requestKey?: string;
};

class MachineFailure extends Error {
  constructor(
    readonly detail: MachineError,
    readonly exitCode = 2,
  ) {
    super(detail.message);
  }
}

const FAILURE_DETAILS: Readonly<Record<string, MachineError>> = {
  stale_cursor: {
    code: 'STALE_CURSOR',
    message: 'The asset listing changed since this cursor was created.',
    retryable: true,
    remediation: 'Start a new asset listing without the cursor.',
  },
  invalid_cursor: {
    code: 'INVALID_CURSOR',
    message: 'The asset listing cursor is invalid.',
    retryable: false,
    remediation: 'Start a new asset listing without the cursor.',
  },
  usage: {
    code: 'USAGE',
    message: 'The request has invalid or missing arguments.',
    retryable: false,
    remediation: 'Use --help --format json to inspect the command.',
  },
  unsupported: {
    code: 'UNSUPPORTED',
    message: 'This command is unavailable in the machine interface.',
    retryable: false,
    remediation: 'Use operations --format json to discover model-free routes.',
  },
  unknown_command: {
    code: 'UNKNOWN_COMMAND',
    message: 'The command is unknown.',
    retryable: false,
    remediation: 'Use --help --format json to inspect available commands.',
  },
  workflow_not_found: {
    code: 'WORKFLOW_NOT_FOUND',
    message: 'The bundled first-party workflow was not found.',
    retryable: false,
    remediation: 'Use workflow list to inspect the available bundled first-party workflows.',
  },
  approval_required: {
    code: 'APPROVAL_REQUIRED',
    message: 'The edit requires explicit approval.',
    retryable: false,
    remediation: 'Review the prepared edit and pass --apply to approve it.',
    review: { command: 'edit prepare' },
  },
  project_approval_required: {
    code: 'APPROVAL_REQUIRED',
    message: 'Project duplication requires explicit approval.',
    retryable: false,
    remediation: 'Review the source project and pass --apply to create the duplicate.',
  },
  project_lifecycle_approval_required: {
    code: 'APPROVAL_REQUIRED',
    message: 'Project Trash and restore require explicit approval.',
    retryable: false,
    remediation: 'Review the target project and pass --apply for the lifecycle change.',
  },
  project_lifecycle_outcome_unknown: {
    code: 'PROJECT_LIFECYCLE_OUTCOME_UNKNOWN',
    message:
      'The lifecycle change may have completed, but the project folder did not close cleanly.',
    retryable: false,
    remediation:
      'Inspect the project. Retry only the exact original request with its expected revision, expected generation, and idempotency key.',
  },
  project_create_outcome_unknown: {
    code: 'PROJECT_CREATE_OUTCOME_UNKNOWN',
    message: 'Project creation may have completed, but its outcome could not be confirmed.',
    retryable: false,
    remediation:
      'Inspect the project. Retry only the exact original create request with its original settings and recovery key passed as --idempotency-key.',
  },
  project_create_failed: {
    code: 'PROJECT_CREATE_FAILED',
    message: 'Project creation could not start.',
    retryable: false,
    remediation: 'Check the catalog and project folder settings before retrying.',
  },
  project_create_conflict: {
    code: 'PROJECT_CREATE_CONFLICT',
    message: 'The requested project identity conflicts with an existing project or create request.',
    retryable: false,
    remediation: 'Inspect the existing project or create request before choosing how to proceed.',
  },
  project_folder_root_unavailable: {
    code: 'PROJECT_FOLDER_ROOT_UNAVAILABLE',
    message: 'The project folder root is not accessible.',
    retryable: false,
    remediation: 'Check the project folder root and its permissions before retrying.',
  },
  project_create_key_required: {
    code: 'PROJECT_CREATE_KEY_REQUIRED',
    message: 'Versioned project creation requires one valid caller-supplied idempotency key.',
    retryable: false,
    remediation:
      'Choose and preserve a nonempty --idempotency-key of at most 256 characters before starting the create.',
  },
  project_folder_required: {
    code: 'PROJECT_FOLDER_REQUIRED',
    message: 'Track label edits require a catalog-bound project folder.',
    retryable: false,
    remediation: 'Select a catalog-bound project folder with --project.',
  },
  edit_history_conflict: {
    code: 'EDIT_HISTORY_CONFLICT',
    message: 'This edit cannot proceed while saved Undo or Redo history exists.',
    retryable: false,
    remediation: 'Preserve the saved history and use an operation that supports it.',
  },
  setup_required: {
    code: 'SETUP_REQUIRED',
    message: 'The requested local speech model is not configured.',
    retryable: false,
    remediation: 'Run speech status and complete local setup explicitly.',
  },
  consent_denied: {
    code: 'CONSENT_DENIED',
    message: 'Speech generation requires matching explicit consent.',
    retryable: false,
    remediation: 'Provide --consent and the intended purpose (general or personal-noncommercial).',
  },
  source_unavailable: {
    code: 'SOURCE_UNAVAILABLE',
    message: 'The requested speech source is not an eligible available project original.',
    retryable: false,
    remediation:
      'Select a registered project original; place a voice reference on the root timeline or explicitly use --library-reference.',
  },
  source_changed: {
    code: 'SOURCE_CHANGED',
    message: 'The registered speech source changed before publication.',
    retryable: false,
    remediation: 'Inspect the project source and retry with its current revision.',
  },
  output_unverified: {
    code: 'OUTPUT_UNVERIFIED',
    message: 'The output path changed during publication and could not be verified.',
    retryable: false,
    remediation:
      'Inspect the destination before retrying with a new path; do not use an unverified output.',
  },
  renderer_cleanup_unconfirmed: {
    code: 'RENDERER_CLEANUP_UNCONFIRMED',
    message: 'The renderer did not confirm that its local processes stopped.',
    retryable: false,
    remediation: 'Inspect local process and temporary work state before retrying.',
  },
  cleanup_unverified: {
    code: 'CLEANUP_UNVERIFIED',
    message:
      'The local speech process did not confirm termination; its private work was preserved.',
    retryable: false,
    remediation: 'Inspect local process and temporary work state before retrying.',
  },
  speech_failed: {
    code: 'SPEECH_FAILED',
    message: 'Local speech could not finish.',
    retryable: false,
    remediation: 'Inspect local speech setup and the selected source.',
  },
  cancelled: {
    code: 'CANCELLED',
    message: 'The request was interrupted.',
    retryable: true,
    remediation: 'Inspect the project or output before retrying with the same intent.',
  },
  project_rename_outcome_unknown: {
    code: 'PROJECT_RENAME_OUTCOME_UNKNOWN',
    message: 'The rename may have completed, but the project folder did not close cleanly.',
    retryable: false,
    remediation:
      'Inspect the saved project. Retry only the exact original rename request, including its expected revision and idempotency key.',
  },
  project_duplicate_media_limit: {
    code: 'PROJECT_DUPLICATE_MEDIA_LIMIT',
    message: 'A source original exceeds the 5 GiB per-original duplication limit.',
    retryable: false,
    remediation: 'Use a project whose individual originals are within the supported limit.',
  },
  project_head_stale: {
    code: 'STALE_REVISION',
    message: 'The reviewed project revision is stale.',
    retryable: false,
    remediation: 'Open the current saved revision and prepare a new preview.',
  },
  stale_source: {
    code: 'STALE_SOURCE',
    message: 'A required media source has changed.',
    retryable: false,
    remediation: 'Resolve the source in the saved project and retry.',
  },
  asset_media_invalid: {
    code: 'ASSET_MEDIA_INVALID',
    message: 'The selected media failed validation.',
    retryable: false,
    remediation: 'Check that the source is complete and within the import limits.',
  },
  asset_media_unsupported: {
    code: 'ASSET_MEDIA_UNSUPPORTED',
    message: 'This source format is outside the supported import modes.',
    retryable: false,
    remediation:
      'Use PCM WAV, a static non-interlaced 8-bit RGB or RGBA PNG, or H.264 MP4 with the packaged Windows runtime.',
  },
  asset_media_changed: {
    code: 'ASSET_MEDIA_CHANGED',
    message: 'The selected media changed during import.',
    retryable: true,
    remediation: 'Wait for the source to finish changing and retry the import.',
  },
  asset_video_probe_unavailable: {
    code: 'ASSET_VIDEO_PROBE_UNAVAILABLE',
    message: 'The bundled MP4 decoder is unavailable.',
    retryable: false,
    remediation: 'Run the CLI from a supported JOY Media package to import H.264 MP4.',
  },
  asset_video_probe_failed: {
    code: 'ASSET_VIDEO_PROBE_FAILED',
    message: 'The bundled MP4 decoder could not finish validation.',
    retryable: true,
    remediation: 'Check the local runtime, then retry with a bounded H.264 MP4.',
  },
  decode_failed: {
    code: 'DECODE_FAILED',
    message: 'The output failed full media verification.',
    retryable: false,
    remediation: 'Inspect the input media and encoding support before retrying.',
  },
  input_invalid: {
    code: 'INVALID_INPUT',
    message: 'The plan input must be bounded UTF-8 JSON.',
    retryable: false,
    remediation: 'Supply a prepared edit as a regular file or a closed input pipe.',
  },
  cover_input_invalid: {
    code: 'COVER_INPUT_INVALID',
    message: 'The MP4 source could not be inspected as a stable local file.',
    retryable: false,
    remediation: 'Choose an existing H.264/AAC MP4 source and inspect it before retrying.',
  },
  unsupported_mp4: {
    code: 'COVER_INPUT_UNSUPPORTED',
    message: 'The MP4 does not contain one supported H.264 video stream and one AAC audio stream.',
    retryable: false,
    remediation: 'Choose a supported H.264/AAC MP4 source and inspect its streams before retrying.',
  },
  input_timeout: {
    code: 'INPUT_TIMEOUT',
    message: 'The input pipe did not finish in time.',
    retryable: true,
    remediation: 'Close the producer pipe after writing the complete plan.',
  },
  request_timeout: {
    code: 'REQUEST_TIMEOUT',
    message: 'The local request reached its time limit.',
    retryable: true,
    remediation: 'Inspect the project or output before resubmitting the same request.',
  },
  output_limit: {
    code: 'OUTPUT_LIMIT',
    message: 'The result exceeded the machine document size limit.',
    retryable: false,
    remediation: 'Request a smaller result.',
  },
  // OPS-02-T2: typed codes that previously collapsed to COMMAND_FAILED. Messages stay fixed
  // so raw paths and system errors never reach the machine envelope.
  io_error: {
    code: 'IO_ERROR',
    message: 'A local file could not be read or written.',
    retryable: false,
    remediation: 'Check that the local file or folder exists and is writable, then retry.',
  },
  database_error: {
    code: 'DATABASE_ERROR',
    message: 'The local project database could not complete the request.',
    retryable: false,
    remediation: 'Close other JOY Media writers for this project, then inspect it before retrying.',
  },
  job_state_unavailable: {
    code: 'JOB_STATE_UNAVAILABLE',
    message: 'The render job state is unavailable.',
    retryable: false,
    remediation: 'Use job show to inspect the job before starting another render.',
  },
  project_file_invalid: {
    code: 'PROJECT_FILE_INVALID',
    message: 'The saved project is missing required timeline data.',
    retryable: false,
    remediation: 'Open the project in JOY Media Desktop and inspect it before retrying.',
  },
  project_head_save_failed: {
    code: 'PROJECT_HEAD_SAVE_FAILED',
    message: 'The saved project could not be changed.',
    retryable: false,
    remediation: 'Inspect the saved project revision before preparing a fresh edit.',
  },
  project_interchange_output_unsafe: {
    code: 'PROJECT_INTERCHANGE_OUTPUT_UNSAFE',
    message: 'The interchange destination is inside the source project or could not be verified.',
    retryable: false,
    remediation: 'Choose a new destination outside the saved project folder.',
  },
  project_interchange_output_exists: {
    code: 'PROJECT_INTERCHANGE_OUTPUT_EXISTS',
    message: 'The interchange destination already exists.',
    retryable: false,
    remediation: 'Choose a new destination; existing files are not replaced.',
  },
  project_interchange_write_failed: {
    code: 'PROJECT_INTERCHANGE_WRITE_FAILED',
    message: 'The interchange output could not be verified or published.',
    retryable: false,
    remediation: 'Check the destination and verified originals, then choose a new output.',
  },
  project_interchange_folder_required: {
    code: 'PROJECT_INTERCHANGE_FOLDER_REQUIRED',
    message: 'This bundle requires a verified saved project folder.',
    retryable: false,
    remediation: 'Open a supported saved project folder and retry.',
  },
  project_interchange_stale: {
    code: 'PROJECT_INTERCHANGE_STALE',
    message: 'The saved project changed before publication.',
    retryable: true,
    remediation: 'Review the current saved revision and start a new export.',
  },
  project_interchange_media_unavailable: {
    code: 'PROJECT_INTERCHANGE_MEDIA_UNAVAILABLE',
    message: 'A selected original could not be verified.',
    retryable: false,
    remediation: 'Restore or relink the selected project original before exporting.',
  },
  project_interchange_media_type: {
    code: 'PROJECT_INTERCHANGE_MEDIA_TYPE',
    message: 'A selected original is not a supported verified video container.',
    retryable: false,
    remediation: 'Use a supported MP4 or QuickTime video and ensure FFprobe is available.',
  },
  project_interchange_space: {
    code: 'PROJECT_INTERCHANGE_SPACE',
    message: 'The destination volume lacks verified staging space.',
    retryable: false,
    remediation: 'Choose a writable volume with enough free space for staging and the bundle.',
  },
  project_interchange_limit: {
    code: 'PROJECT_INTERCHANGE_LIMIT',
    message: 'The interchange selection exceeds its supported media limits.',
    retryable: false,
    remediation: 'Select fewer or smaller original files.',
  },
  project_interchange_input_invalid: {
    code: 'PROJECT_INTERCHANGE_INPUT_INVALID',
    message: 'The interchange input could not be read or validated.',
    retryable: false,
    remediation: 'Choose a supported, bounded interchange input.',
  },
  project_interchange_unavailable: {
    code: 'PROJECT_INTERCHANGE_UNAVAILABLE',
    message: 'The saved project is not active.',
    retryable: false,
    remediation: 'Open or restore the saved project before exporting.',
  },
  project_interchange_unsupported: {
    code: 'PROJECT_INTERCHANGE_UNSUPPORTED',
    message: 'The selected saved edits cannot be represented by this interchange route.',
    retryable: false,
    remediation: 'Choose a supported cut-only track and review its saved edits.',
  },
};

const SPECIFIC_FAILURES = new Set([
  'EDIT_LOOK_ARGUMENT_INVALID',
  'EDIT_LOOK_AUDIO_CHANGED',
  'EDIT_LOOK_AUDIO_DECODER_UNAVAILABLE',
  'EDIT_LOOK_AUDIO_DECODE_FAILED',
  'EDIT_LOOK_AUDIO_EMPTY',
  'EDIT_LOOK_AUDIO_LIMIT',
  'EDIT_LOOK_AUDIO_UNAVAILABLE',
  'EDIT_LOOK_COMPILE_REJECTED',
  'EDIT_LOOK_DEFINITION_CHANGED',
  'EDIT_LOOK_INSTANCE_CONFLICT',
  'EDIT_LOOK_INSTANCE_MISSING',
  'EDIT_LOOK_SCOPE_MISMATCH',
  'EDIT_LOOK_TARGET_INVALID',
  'ASSET_NOT_FOUND',
  'CAPABILITY_NOT_FOUND',
  'CATALOG_ENTRY_NOT_FOUND',
  'CAPTION_CLIP_NOT_FOUND',
  'CAPTION_DOCUMENT_EMPTY',
  'CAPTION_CLIP_AMBIGUOUS',
  'CAPTION_SCOPE_INVALID',
  'CAPTION_DOCUMENT_AMBIGUOUS',
  'CAPTION_DOCUMENT_NOT_FOUND',
  'CAPTION_CUE_LIMIT',
  'CAPTION_CUE_TIMING_INVALID',
  'CAPTION_EXPORT_ASS_UNREPRESENTABLE',
  'CAPTION_EXPORT_FAILED',
  'CAPTION_EXPORT_LIMIT',
  'CAPTION_EXPORT_TIMELINE_SCOPE',
  'CAPTION_EXPORT_TIMING_INVALID',
  'CAPTION_IMPORT_EMPTY',
  'CAPTION_IMPORT_FILE_INVALID',
  'CAPTION_IMPORT_ENCODING',
  'CAPTION_IMPORT_INVALID',
  'CAPTION_IMPORT_DURATION_LIMIT',
  'CAPTION_IMPORT_TOPOLOGY_UNSUPPORTED',
  'CAPTION_IMPORT_OVERLAP',
  'CAPTION_IMPORT_ID_COLLISION',
  'CAPTION_IMPORT_NOT_FOUND',
  'CAPTION_UNDO_UNAVAILABLE',
  'COMPOSITION_MISSING',
  'FRAME_INVALID',
  'FRAME_TIME_INVALID',
  'FRAME_FAILED',
  'RENDERER_FAILED',
  'ASSET_RELINK_MISMATCH',
  'ASSET_RELINK_RETRY',
  'ASSET_ORIGINAL_UNAVAILABLE',
  'ASSET_ORIGINAL_CORRUPT',
  'GRAPH_DOCUMENT_UNAVAILABLE',
  'SCENE_NOT_FOUND',
  'SCENE_AMBIGUOUS',
  'SCENE_DATA_INVALID',
  'SCENE_CAMERA_UNCHANGED',
  'SCENE_PATH_CONFINEMENT_VIOLATION',
  'SCENE_PATH_UNSAFE',
  'SCENE_GLB_INVALID',
  'SCENE_GLB_TOO_LARGE',
  'SCENE_GLB_DIGEST_INVALID',
  'SCENE_GLB_DIGEST_MISMATCH',
  'SCENE_GLB_NOT_FOUND',
  'SCENE_TIMING_INVALID',
  'SCENE_CAMERA_INVALID',
  'SCENE_LIGHTING_INVALID',
  'SCENE_ANIMATION_NOT_FOUND',
  'SCENE_TRACK_NOT_FOUND',
  'SCENE_TRACK_LOCKED',
  'SCENE_TRACK_WRONG_FAMILY',
  'SCENE_TRACK_COLLISION',
  'SCENE_IDEMPOTENCY_KEY_INVALID',
  'SCENE_IDEMPOTENCY_CONFLICT',
  'SCENE_CAS_CORRUPT',
  'SCENE_ID_REQUIRED',
  'SCENE_PRESET_REQUIRED',
  'REVISION_CONFLICT',
  'IDEMPOTENCY_CONFLICT',
  'PROJECT_HEAD_STALE',
  'GRAPH_EDGE_EXISTS',
  'GRAPH_EDGE_ALREADY_CONNECTED',
  'GRAPH_NODE_MISSING',
  'GRAPH_PORT_MISSING',
  'GRAPH_PORT_OCCUPIED',
  'GRAPH_PORT_TYPE_MISMATCH',
  'GRAPH_COMMAND_RESULT_INVALID',
  'EDIT_REPLACEMENT_TARGET_INVALID',
  'EDIT_REPLACEMENT_INTRINSIC_TEXT',
  'EDIT_REPLACEMENT_UNVERIFIED',
  'EDIT_REPLACEMENT_KIND_CONFLICT',
  'EDIT_REPLACEMENT_UNSUPPORTED_ONLY',
  'EDIT_REPLACEMENT_CHANGED',
  'EDIT_REPLACEMENT_ORIGINAL_UNAVAILABLE',
  'EDIT_REPLACEMENT_ORIGINAL_CHANGED',
  'EDIT_ADJUSTMENT_DOCUMENT_INVALID',
  'EDIT_ADJUSTMENT_ID_COLLISION',
  'EDIT_ADJUSTMENT_ID_INVALID',
  'EDIT_ADJUSTMENT_LAYER_UNSUPPORTED',
  'EDIT_ADJUSTMENT_OPERATION_INVALID',
  'EDIT_ADJUSTMENT_TARGET_UNSUPPORTED',
  'EDIT_APPEARANCE_ANIMATION_AMBIGUOUS',
  'EDIT_APPEARANCE_ANIMATION_INVALID',
  'EDIT_APPEARANCE_ARGUMENT_INVALID',
  'EDIT_APPEARANCE_CHANNEL_UNSUPPORTED',
  'EDIT_APPEARANCE_DOCUMENT_INVALID',
  'EDIT_APPEARANCE_KEYFRAME_NOT_FOUND',
  'EDIT_APPEARANCE_KEYFRAME_TIME_INVALID',
  'EDIT_APPEARANCE_OPERATION_REJECTED',
  'EDIT_APPEARANCE_PARAMETER_INVALID',
  'EDIT_APPEARANCE_SCOPE_MISMATCH',
  'EDIT_APPEARANCE_TARGET_MISSING',
  'EDIT_APPEARANCE_TARGET_UNSUPPORTED',
  'EDIT_COLOR_GRADE_ANIMATED',
  'EDIT_COLOR_GRADE_INVALID',
  'EDIT_COLOR_LUT_CHANGED',
  'EDIT_COLOR_LUT_INVALID',
  'EDIT_COLOR_LUT_UNAVAILABLE',
  'EDIT_EFFECT_ORDER_INVALID',
  'EDIT_EFFECT_PARAMETER_INVALID',
  'EDIT_NOT_APPLIED',
  'EDIT_OPERATION_REJECTED',
  'EDIT_LAYER_AMBIGUOUS',
  'EDIT_LAYER_ORDER_BOUNDARY',
  'EDIT_LAYER_ORDER_MALFORMED',
  'EDIT_LAYER_ORDER_OPAQUE',
  'EDIT_LAYER_ORDER_UNSUPPORTED',
  'EDIT_LAYER_SCOPE_MISMATCH',
  'EDIT_AUDIO_MIX_AMBIGUOUS_CLIP',
  'EDIT_AUDIO_MIX_EMPTY',
  'EDIT_AUDIO_MIX_RANGE_INVALID',
  'EDIT_AUDIO_MIX_SCOPE_MISMATCH',
  'EDIT_AUDIO_MIX_UNSUPPORTED_SCOPE',
  'EDIT_AUDIO_MIX_UNSUPPORTED_TARGET',
  'EDIT_COLOR_GRADE_RANGE_INVALID',
  'EDIT_COLOR_GRADE_SCOPE_MISMATCH',
  'EDIT_COLOR_GRADE_UNSUPPORTED',
  'EDIT_MOTION_RANGE_INVALID',
  'EDIT_MOTION_ALIAS_REACTIVATION',
  'EDIT_MOTION_KEYFRAME_LIMIT',
  'EDIT_MOTION_KEYFRAME_NOT_FOUND',
  'EDIT_MOTION_SCOPE_MISMATCH',
  'EDIT_MOTION_TARGET_MISSING',
  'EDIT_MOTION_UNSUPPORTED',
  'EDIT_CAPTION_SCOPE_MISMATCH',
  'EDIT_CAPTION_TARGET_MISSING',
  'EDIT_CAPTION_RANGE_INVALID',
  'EDIT_CAPTION_CUE_INVALID',
  'EDIT_EFFECT_SCOPE_MISMATCH',
  'EDIT_EFFECT_UNSUPPORTED',
  'EDIT_EFFECT_ID_COLLISION',
  'EDIT_EFFECT_NOT_FOUND',
  'EDIT_EFFECT_STACK_INVALID',
  'EDIT_EFFECT_ANIMATED',
  'EDIT_EFFECT_ANIMATION_AMBIGUOUS',
  'EDIT_EFFECT_INDEX_OUT_OF_RANGE',
  'EDIT_EFFECT_ORDER_UNCHANGED',
  'EDIT_EFFECT_ENABLED_UNCHANGED',
  'EDIT_RATE_SCOPE_MISMATCH',
  'EDIT_RATE_DEPENDENCY_UNSUPPORTED',
  'EDIT_RATE_UNCHANGED',
  'EDIT_RATE_SOURCE_RANGE',
  'EDIT_REVERSE_SCOPE_MISMATCH',
  'EDIT_REVERSE_DEPENDENCY_UNSUPPORTED',
  'EDIT_REVERSE_SOURCE_RANGE',
  'EDIT_FREEZE_SCOPE_MISMATCH',
  'EDIT_FREEZE_DEPENDENCY_UNSUPPORTED',
  'EDIT_FREEZE_ID_COLLISION',
  'EDIT_FREEZE_SOURCE_RANGE',
  'EDIT_FREEZE_RANGE_INVALID',
  'EDIT_HISTORY_CONFLICT',
  'EDIT_DUPLICATE_SCOPE_MISMATCH',
  'EDIT_DUPLICATE_DEPENDENCY_UNSUPPORTED',
  'EDIT_DUPLICATE_ID_COLLISION',
  'EDIT_DUPLICATE_RANGE_INVALID',
  'EDIT_DUPLICATE_SOURCE_RANGE',
  'EDIT_DUPLICATE_COLLISION',
  'EDIT_CONTROLLER_BINDING_MALFORMED',
  'EDIT_CONTROLLER_COLLISION',
  'EDIT_ASSET_UNAVAILABLE',
  'EDIT_MEDIA_TRACK_MISMATCH',
  'EDIT_PLAN_INVALID',
  'EDIT_RANGE_INVALID',
  'EDIT_RIPPLE_UNSAFE',
  'EDIT_TARGET_MISSING',
  'EDIT_REMOVE_COMMAND_MISMATCH',
  'EDIT_REMOVE_DEPENDENCY_UNSUPPORTED',
  'EDIT_REMOVE_MEDIA_MISMATCH',
  'EDIT_REMOVE_SCOPE_MISMATCH',
  'EDIT_REMOVE_UNSUPPORTED',
  'EDIT_SPLIT_COMMAND_MISMATCH',
  'EDIT_SPLIT_DEPENDENCY_UNSUPPORTED',
  'EDIT_SPLIT_ID_COLLISION',
  'EDIT_SPLIT_MEDIA_MISMATCH',
  'EDIT_SPLIT_SCOPE_MISMATCH',
  'EDIT_SPLIT_UNSUPPORTED',
  'EDIT_TRACK_DECK_MISMATCH',
  'EDIT_TRACK_FAMILY_MISMATCH',
  'EDIT_TRACK_DISABLED',
  'EDIT_TRACK_ID_COLLISION',
  'EDIT_TRACK_LOCKED',
  'EDIT_TRANSITION_COMPILE_FAILED',
  'EDIT_TRANSITION_DURATION_INVALID',
  'EDIT_TRANSITION_EXISTS',
  'EDIT_TRANSITION_FRAME_ALIGNMENT_INVALID',
  'EDIT_TRANSITION_JUNCTION_INVALID',
  'EDIT_TRANSITION_MEDIA_MISMATCH',
  'EDIT_TRANSITION_PARAMETER_INVALID',
  'EDIT_TRANSITION_BACKEND_UNSUPPORTED',
  'EDIT_TRANSITION_SCOPE_MISMATCH',
  'EDIT_UNDO_UNAVAILABLE',
  'TRACK_NOT_FOUND',
  'CLIP_NOT_FOUND',
  'COMPOSITION_NOT_FOUND',
  'MISSING_MEDIA',
  'PROJECT_HEAD_NOT_FOUND',
  'PROJECT_FOLDER_INVALID_INPUT',
  'PROJECT_FOLDER_REQUIRED',
  'PROJECT_FOLDER_EXISTS',
  'PROJECT_FOLDER_MISSING',
  'PROJECT_FOLDER_WRONG_PROJECT',
  'PROJECT_FOLDER_DAMAGED',
  'PROJECT_FOLDER_BUSY',
  'PROJECT_FOLDER_CHANGED',
  'PROJECT_FOLDER_UNSAFE_PATH',
  'PROJECT_FOLDER_READ_ONLY',
  'PROJECT_FOLDER_CLOSED',
  'PROJECT_FOLDER_UNSUPPORTED',
  'PROJECT_FOLDER_RECOVERY',
  'PROJECT_FOLDER_IO',
  'PROJECT_FOLDER_CATALOG_UNREADABLE',
  'PROJECT_FOLDER_BINDING_UNVERIFIED',
  'PROJECT_MIGRATION_BACKUP_FAILED',
  'PROJECT_MIGRATION_CATALOG_CONFLICT',
  'PROJECT_FOLDER_WRITER_EXCLUSION_UNAVAILABLE',
  'PROJECT_HEAD_REQUEST_CONFLICT',
  'PROJECT_PACKAGE_IMPORT_PROJECT_CONFLICT',
  'PROJECT_PACKAGE_IMPORT_REQUEST_RETIRED',
  'PROJECT_PACKAGE_IMPORT_STORAGE_FAILED',
  'PROJECT_PACKAGE_IMPORT_ASSET_CONFLICT',
  'PROJECT_PACKAGE_IMPORT_ID_INVALID',
  'PROJECT_PACKAGE_IMPORT_REQUEST_INVALID',
  'PROJECT_PACKAGE_DIGEST_REQUIRED',
  'PROJECT_PACKAGE_DIGEST_INVALID',
  'PROJECT_PACKAGE_DIGEST_MISMATCH',
  'PROJECT_HEAD_REQUEST_RETIRED',
  'PROJECT_HEAD_UNREADABLE',
  'PROJECT_HEAD_BUSY',
  'PROJECT_DUPLICATE_ID_CONFLICT',
  'PROJECT_DUPLICATE_INVALID_SOURCE',
  'PROJECT_DUPLICATE_LEGACY_UNSUPPORTED',
  'PROJECT_TRASHED',
  'PROJECT_LIFECYCLE_CONFLICT',
  'PROJECT_LIFECYCLE_UNSUPPORTED',
  'PROJECT_MISSING',
  'PROJECT_NOT_FOUND',
  'PROJECT_PACKAGE_PROJECT_NOT_FOUND',
  'PROJECT_PACKAGE_SCOPE_INVALID',
  'PROJECT_PACKAGE_SCOPE_MISMATCH',
  'PROJECT_PACKAGE_STALE',
  'PROJECT_PACKAGE_OUTPUT_INVALID',
  'PROJECT_PACKAGE_OUTPUT_EXISTS',
  'PROJECT_PACKAGE_WRITE_FAILED',
  'PROJECT_PACKAGE_FILE_NOT_FOUND',
  'PROJECT_PACKAGE_FILE_LIMIT',
  'PROJECT_PACKAGE_FILE_CHANGED',
  'PROJECT_PACKAGE_INVALID',
  'PROJECT_PACKAGE_MEDIA_LIMIT',
  'PROJECT_PACKAGE_MEDIA_INTEGRITY',
  'PROJECT_PACKAGE_ORIGINAL_CHANGED',
  'PROJECT_PACKAGE_ORIGINAL_DIRECTORY_INVALID',
  'PROJECT_PACKAGE_ORIGINAL_PUBLISH_FAILED',
  'PROJECT_PACKAGE_MEDIA_INPUT_INVALID',
  'ARTIFACT_CHANGED',
  'ARTIFACT_MISSING',
  'ENCODER_UNAVAILABLE',
  'INVALID_OUTPUT',
  'OUTPUT_EXISTS',
  'REQUEST_CONFLICT',
  'JOB_NOT_FOUND',
  'JOB_START_FAILED',
  'JOB_WAIT_TIMEOUT',
  'INPUT_CHANGED',
  'INPUT_MISSING',
  'INPUT_UNREADABLE',
  'INVALID_SIGNATURE',
  'INVALID_REPORT',
  'RENDERER_UNAVAILABLE',
  'SNAPSHOT_FAILED',
  'MEDIA_CHANGED',
  'MEDIA_MISSING',
  'WORKPRINT_RANGE_EXCEEDED',
  'BUDGET_EXHAUSTED',
  'TOOL_CALL_LIMIT_EXCEEDED',
  'RENDER_TIMEOUT',
  'JOB_CANCELED',
  'SIDECAR_UNAVAILABLE',
  'SIDECAR_UNTRUSTED_PATH',
  'SIDECAR_PROBE_FAILED',
  'SIDECAR_TIMEOUT',
  'SIDECAR_NON_STRICT',
  'SIDECAR_INVALID_OUTPUT',
  'SIDECAR_PREFLIGHT_FAILED',
  'SIDECAR_EXEC_FAILED',
  'SCENE_PRESET_INVALID',
  'SCENE_SCULTA_SOURCE_NOT_FOUND',
  'SCENE_SCULTA_CONFLICT',
  'SCENE_SOURCE_CONFLICT',
  'SCENE_VALIDATION_FAILED',
  'SCENE_HTML_INVALID',
  'SCENE_PATH_UNSAFE',
  'SCENE_PATH_CONFINEMENT_VIOLATION',
]);

const PROFILE_FAILURE_CODES: readonly string[] = [
  'PROFILE_INVALID',
  'PROFILE_PATH_INVALID',
  'PROFILE_NOT_INITIALIZED',
  'PROFILE_STALE_REVISION',
  'PROFILE_PLUGIN_DENIED',
  'PROFILE_PLAN_INVALID',
  'PROFILE_REQUEST_CONFLICT',
  'PROFILE_REQUEST_RETIRED',
  'PROFILE_RECEIPT_MISSING',
  'PROFILE_SCOPE_REQUIRED',
  'PROFILE_USAGE',
  'PROFILE_REVIEW_REQUIRED',
  'PROFILE_APPROVAL_REQUIRED',
  'PROFILE_FAILED',
];

function failure(key: keyof typeof FAILURE_DETAILS, exitCode = 2): MachineFailure {
  return new MachineFailure(FAILURE_DETAILS[key]!, exitCode);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function createRecovery(
  command: string,
  failed: Record<string, unknown> | undefined,
  suppliedKey: string | boolean | undefined,
  native: boolean,
): { requestKey: string; projectId: string } | undefined {
  // Only forward the operation's generated or exact caller-supplied key, with
  // the project identity derived by the selected create path.
  const key = failed?.requestKey;
  if (
    command !== 'project create' ||
    failed?.type !== 'error' ||
    failed.code !== 'PROJECT_CREATE_OUTCOME_UNKNOWN' ||
    typeof key !== 'string' ||
    !key.trim() ||
    key.length > 256 ||
    (suppliedKey === undefined ? !GENERATED_CREATE_KEY.test(key) : key !== suppliedKey)
  )
    return undefined;
  const expectedProjectId =
    'project-' +
    createHash('sha256')
      .update(native ? 'joy-cli-native-create-v1\0' : 'joy-cli-folder-create-v1\0')
      .update(key)
      .digest('hex')
      .slice(0, 32);
  return failed.projectId === expectedProjectId
    ? { requestKey: key, projectId: expectedProjectId }
    : undefined;
}

function errorDetail(value: unknown, code: number): MachineError {
  const outer = record(value);
  const details =
    outer?.kind === 'speech-job-error' ||
    outer?.kind === 'speech-capability-status-error' ||
    outer?.kind === 'speech-presets-list-error'
      ? record(outer.error)
      : outer;
  const raw =
    typeof details?.code === 'string' ? details.code.toLowerCase().replace(/-/gu, '_') : '';
  const key = raw === 'usage_error' ? 'usage' : raw;
  const known = Object.hasOwn(FAILURE_DETAILS, key) ? FAILURE_DETAILS[key] : undefined;
  if (known !== undefined) {
    const revision = details?.currentRevision;
    return known.code === 'STALE_REVISION' &&
      (revision === null || (typeof revision === 'string' && REVISION.test(revision)))
      ? { ...known, currentRevision: revision }
      : known;
  }
  if (key.startsWith('profile_') && PROFILE_FAILURE_CODES.includes(key.toUpperCase())) {
    return {
      code: key.toUpperCase(),
      message:
        typeof details?.message === 'string'
          ? details.message
          : 'The Desktop profile request was refused.',
      retryable: key === 'profile_stale_revision',
      remediation: 'Inspect the explicit Desktop profile and prepare a fresh profile review.',
      ...(typeof details?.currentRevision === 'string' && REVISION.test(details.currentRevision)
        ? { currentRevision: details.currentRevision }
        : {}),
    };
  }
  if (key.toUpperCase() === 'NATIVE_AAC_UNAVAILABLE') {
    return {
      code: 'NATIVE_AAC_UNAVAILABLE',
      message: 'FFmpeg is required for Linux AAC export.',
      retryable: false,
      remediation: 'Install FFmpeg and ffprobe and make both available on PATH.',
    };
  }
  if (SPECIFIC_FAILURES.has(key.toUpperCase())) {
    return {
      code: key.toUpperCase(),
      message: 'The saved project, plan, or media failed validation.',
      retryable: false,
      remediation: 'Check the supplied project, reviewed plan and available files.',
      ...migrationDiagnostics(details),
    };
  }
  return code === 2
    ? FAILURE_DETAILS.usage!
    : {
        code: 'COMMAND_FAILED',
        message: 'The command could not finish.',
        retryable: false,
        remediation: 'Inspect the local project and retry after resolving the problem.',
      };
}

/** OPS-02-T2: the single non-zero exit table for machine failures. */
export function machineExitCode(code: string, dispatcherExit: number): 1 | 2 | 130 | 143 {
  if (code === 'USAGE' || code === 'UNKNOWN_COMMAND') return 2;
  return dispatcherExit === 2 || dispatcherExit === 130 || dispatcherExit === 143
    ? dispatcherExit
    : 1;
}

/** OPS-02-T2: every typed error code the v1 machine envelope can emit. */
export function listMachineErrorCodes(): readonly string[] {
  return [
    ...new Set([
      ...Object.values(FAILURE_DETAILS).map(({ code }) => code),
      ...SPECIFIC_FAILURES,
      ...PROFILE_FAILURE_CODES,
      'NATIVE_AAC_UNAVAILABLE',
      'COMMAND_FAILED',
    ]),
  ].sort();
}

export function usesMachineContract(argv: readonly string[]): boolean {
  for (const argument of argv) {
    if (argument === '--') break;
    if (OPTIONS.has(argument.split('=', 1)[0]!)) return true;
  }
  return false;
}

// The process entry point gives an active machine request first opportunity to cancel.
let cancelActiveRequest: ((signal: NodeJS.Signals) => void) | undefined;
export function signalMachineCommand(signal: NodeJS.Signals): boolean {
  if (cancelActiveRequest === undefined) return false;
  cancelActiveRequest(signal);
  return true;
}

export async function runMachineCommand(
  parsed: ParsedCommandLine,
  commands: readonly string[],
  dispatch: (
    parsed: ParsedCommandLine,
    machine: NonNullable<CliFlags['machine']>,
  ) => Promise<number>,
): Promise<number> {
  const { values, positionals } = parsed;
  const [entry, requestedAction] = positionals;
  const action =
    requestedAction ??
    (entry !== undefined && Object.hasOwn(DEFAULT_ACTION, entry) ? DEFAULT_ACTION[entry]! : '');
  const route =
    entry !== undefined && Object.hasOwn(MACHINE_COMMAND_ROUTES, entry)
      ? MACHINE_COMMAND_ROUTES[entry]
      : undefined;
  const knownAction = route?.includes(action) === true;
  const command = parsed.version
    ? 'version'
    : parsed.help || entry === undefined || entry === 'help'
      ? 'help'
      : route === undefined
        ? 'unknown'
        : knownAction && action !== ''
          ? `${entry} ${action}`
          : entry!;
  const requestId =
    typeof values['request-id'] === 'string' && REQUEST_ID.test(values['request-id'])
      ? values['request-id']
      : randomUUID();
  const isSpeechRoute =
    entry === 'speech' || ((entry === 'worker' || entry === 'studio') && action === 'speech');
  const speechSub = entry === 'speech' ? action : positionals[2];
  const isSpeechReadOnlyRoute =
    isSpeechRoute && (speechSub === 'status' || speechSub === 'presets');
  const isSpeechDispatchRoute =
    isSpeechRoute && (speechSub === 'transcribe' || speechSub === 'synthesize');
  const projectId =
    !isSpeechReadOnlyRoute && typeof values.project === 'string' && ID.test(values.project)
      ? values.project
      : undefined;
  const streaming = values.format === 'ndjson';
  const controller = new AbortController();
  const targetJobId =
    entry === 'job' &&
    ['show', 'wait', 'cancel'].includes(action) &&
    typeof positionals[2] === 'string' &&
    ID.test(positionals[2])
      ? positionals[2]
      : undefined;
  const frame = { schemaVersion: 1, requestId, command, jobId: targetJobId };
  let sequence = 0;
  const stream = (type: string, detail: Record<string, unknown> = {}) => {
    if (!process.stdout.destroyed) {
      process.stdout.write(
        JSON.stringify({ ...frame, sequence: ++sequence, type, ...detail }) + '\n',
      );
    }
  };
  const writeTerminal = (payload: Record<string, unknown>) => {
    if (streaming) {
      stream(
        payload.ok
          ? 'completed'
          : payload.exitCode === 130 || payload.exitCode === 143
            ? 'cancelled'
            : 'failed',
        payload,
      );
    } else if (!process.stdout.destroyed) {
      process.stdout.write(JSON.stringify({ ...frame, ...payload }) + '\n');
    }
  };
  const cleanupWarnings = (value: Record<string, unknown> | undefined): string[] =>
    value?.cleanupWarning !== true
      ? []
      : command === 'project migrate'
        ? [FOLDER_MIGRATION_CLEANUP_WARNING]
        : command === 'project duplicate'
          ? [FOLDER_DUPLICATE_CLEANUP_WARNING]
          : command === 'project create' ||
              (command === 'project package' && positionals[2] === 'unpack')
            ? [FOLDER_CREATION_CLEANUP_WARNING]
            : [];
  const fail = (
    { detail, exitCode }: MachineFailure,
    warnings: readonly string[] = [],
    failureProjectId = projectId,
  ): number => {
    if (streaming && detail.code === 'APPROVAL_REQUIRED' && detail.review !== undefined) {
      stream('approval_required', { review: detail.review });
    }
    writeTerminal({ ok: false, exitCode, projectId: failureProjectId, error: detail, warnings });
    if (values.diagnostics === true) process.stderr.write(`JOY ${requestId}: ${detail.code}\n`);
    return exitCode;
  };
  if (streaming) stream('started', { projectId });
  const cancel = (signal: NodeJS.Signals) => {
    controller.abort(failure('cancelled', signal === 'SIGTERM' ? 143 : 130));
  };
  cancelActiveRequest = cancel;
  let deadline: NodeJS.Timeout | undefined;
  try {
    const help = command === 'help' || command === 'version';
    if (
      (parsed.error && !parsed.help && !parsed.version) ||
      (values.format !== undefined && values.format !== 'json' && !streaming) ||
      (values['request-id'] !== undefined && values['request-id'] !== requestId)
    ) {
      throw failure('usage');
    }
    // Help and version can be queried for provider routes without dispatching them.
    if (!help && entry !== undefined && !commands.includes(entry)) throw failure('unknown_command');
    if (!help && !knownAction) throw failure('unsupported');
    if (command === 'project create' && parsed.repeatedOptions?.includes('idempotency-key'))
      throw failure('project_create_key_required');
    if (
      ['api-key', 'provider', 'model', 'base-url', 'url', 'oauth', 'accept-public-endpoint'].some(
        (name) => values[name] !== undefined,
      )
    ) {
      throw failure('unsupported');
    }
    const profileRoute =
      entry !== undefined &&
      ['settings', 'guide', 'workspace', 'plugin', 'profile'].includes(entry);
    if (
      profileRoute &&
      ['params', 'param', 'param-value', 'adjust', 'wheels', 'curves', 'hsl', 'lut', 'scope'].some(
        (name) => values[name] !== undefined,
      )
    ) {
      throw failure('usage');
    }
    if (
      (values['desktop-profile'] !== undefined ||
        values['expected-profile-revision'] !== undefined ||
        values['frame-extent'] !== undefined) &&
      !profileRoute
    ) {
      throw failure('usage');
    }
    const editCommit = command === 'edit apply' || command === 'edit undo';
    const commitRoute =
      editCommit ||
      command === 'caption import' ||
      command === 'caption undo' ||
      command === 'project rename' ||
      command === 'project duplicate' ||
      command === 'project trash' ||
      command === 'project restore' ||
      command === 'project migrate' ||
      command === 'project migrate-rollback';
    if (
      (values['expected-generation'] !== undefined &&
        command !== 'project trash' &&
        command !== 'project restore') ||
      ((command === 'project trash' || command === 'project restore') &&
        (typeof values['expected-generation'] !== 'string' ||
          !/^(0|[1-9][0-9]*)$/u.test(values['expected-generation']) ||
          !Number.isSafeInteger(Number(values['expected-generation']))))
    ) {
      throw failure('usage');
    }
    const timelineRead = command === 'timeline query' || command === 'track list';
    const graphRead = command === 'graph inspect';
    const sceneRead = command === 'scene inspect';
    const scenePlacement =
      command === 'scene import-glb' ||
      command === 'scene place-preset' ||
      command === 'scene write-html';
    const pagedRead =
      timelineRead ||
      graphRead ||
      command === 'assets list' ||
      (command === 'project list' && values.native === true) ||
      command === 'job list';
    const assetInspect = command === 'assets inspect';
    const assetRevision =
      assetInspect || command === 'assets relink' || command === 'assets import';
    if (
      (values.composition !== undefined &&
        !timelineRead &&
        command !== 'edit prepare' &&
        command !== 'edit effects' &&
        command !== 'edit appearance-keyframes') ||
      ((values.limit !== undefined || values.cursor !== undefined) && !pagedRead)
    ) {
      throw failure('usage');
    }
    if (
      values.input !== undefined &&
      !(
        (editCommit && positionals.length === 2) ||
        (command === 'render cover' && positionals.length === 2)
      )
    ) {
      throw failure('usage');
    }
    if (
      values['expected-revision'] !== undefined &&
      ((entry !== 'edit' &&
        !timelineRead &&
        !graphRead &&
        !sceneRead &&
        !scenePlacement &&
        !assetRevision &&
        !isSpeechDispatchRoute &&
        entry !== 'caption' &&
        command !== 'project rename' &&
        command !== 'project duplicate' &&
        command !== 'project package' &&
        !(
          command === 'project interchange' &&
          (positionals[2] === 'otio-export' || positionals[2] === 'fcpxml-export')
        ) &&
        command !== 'project trash' &&
        command !== 'project restore' &&
        command !== 'monitor frame' &&
        command !== 'render encode' &&
        command !== 'render cover' &&
        command !== 'render gif' &&
        command !== 'render sequence' &&
        command !== 'render storyboard' &&
        command !== 'render bus' &&
        command !== 'render workprint' &&
        command !== 'render master' &&
        command !== 'render status' &&
        command !== 'job start') ||
        typeof values['expected-revision'] !== 'string' ||
        !REVISION.test(values['expected-revision']))
    ) {
      throw failure('usage');
    }
    if (
      values['dry-run'] === true &&
      ((!profileRoute && command !== 'edit apply') || values.apply === true)
    ) {
      throw failure('usage');
    }
    if (commitRoute && values.apply !== true && values['dry-run'] !== true) {
      throw failure(
        command === 'project duplicate'
          ? 'project_approval_required'
          : command === 'project trash' || command === 'project restore'
            ? 'project_lifecycle_approval_required'
            : 'approval_required',
        1,
      );
    }
    const limit = values['timeout-ms'];
    let deadlineAt: number | undefined;
    if (limit !== undefined) {
      const abortable =
        entry === 'render' ||
        command === 'verify export' ||
        command === 'monitor frame' ||
        command === 'job wait' ||
        command === 'edit prepare' ||
        command === 'edit apply' ||
        command === 'edit undo' ||
        scenePlacement ||
        command === 'scene generate-prop' ||
        assetInspect ||
        isSpeechDispatchRoute ||
        values.input === '-';
      if (
        !abortable ||
        typeof limit !== 'string' ||
        !/^[1-9][0-9]{0,5}$/u.test(limit) ||
        Number(limit) > 300_000
      ) {
        throw failure('usage');
      }
      deadlineAt = performance.now() + Number(limit);
      deadline = setTimeout(() => controller.abort(failure('request_timeout', 1)), Number(limit));
    }
    const assertActive = () => {
      if (deadlineAt !== undefined && performance.now() >= deadlineAt && !controller.signal.aborted)
        controller.abort(failure('request_timeout', 1));
      controller.signal.throwIfAborted();
    };
    let editPlan: unknown;
    if (editCommit && typeof values.input === 'string') {
      editPlan = await readPlanInput(values.input, controller.signal);
    }
    controller.signal.throwIfAborted();
    let result: unknown;
    let lastProgress = 0;
    const exitCode = await withStructuredCliOutput(
      {
        diagnostics: false,
        emit(value) {
          const event = record(value);
          if (
            (entry === 'render' || entry === 'verify') &&
            ['start', 'track', 'clip', 'encoding', 'verifying'].includes(String(event?.type))
          ) {
            const now = Date.now();
            if (streaming && now - lastProgress >= 100 && !process.stdout.writableNeedDrain) {
              stream('progress', { stage: event?.type });
              lastProgress = now;
            }
          } else {
            result = value;
          }
        },
      },
      () =>
        dispatch(
          { ...parsed, values: { ...values, json: true } },
          { editPlan, signal: controller.signal, assertActive },
        ),
    );
    // Project show emits a fixed summary; unlike assets show it does not return arbitrary domain fields.
    const showFailure = command === 'project show' && record(result)?.type === 'error';
    if (exitCode !== 0 || showFailure) {
      const failed = record(result);
      const warnings = cleanupWarnings(failed);
      const recovery = createRecovery(
        command,
        failed,
        values['idempotency-key'],
        values.native === true,
      );
      if (
        controller.signal.aborted &&
        !(failed?.kind === 'error' && failed.code === 'renderer_cleanup_unconfirmed')
      ) {
        if (recovery !== undefined && controller.signal.reason instanceof MachineFailure) {
          const reason = controller.signal.reason;
          return fail(
            new MachineFailure(
              {
                ...reason.detail,
                retryable: false,
                remediation: FAILURE_DETAILS.project_create_outcome_unknown!.remediation,
                requestKey: recovery.requestKey,
              },
              reason.exitCode,
            ),
            warnings,
            recovery.projectId,
          );
        }
        if (warnings.length > 0 && controller.signal.reason instanceof MachineFailure)
          return fail(controller.signal.reason, warnings);
        throw controller.signal.reason;
      }
      const detail = {
        ...errorDetail(result, exitCode),
        ...(recovery === undefined ? {} : { requestKey: recovery.requestKey }),
      };
      return fail(
        new MachineFailure(detail, machineExitCode(detail.code, exitCode)),
        warnings,
        recovery?.projectId ?? projectId,
      );
    }
    if (result === undefined) {
      return fail(new MachineFailure(errorDetail(undefined, 1), 1));
    }
    const resultInfo = record(result);
    const receipt = record(resultInfo?.receipt);
    const base = resultInfo?.baseRevision ?? receipt?.baseRevision;
    const baseRevision = typeof base === 'string' && REVISION.test(base) ? base : undefined;
    const resultProject = projectId ?? resultInfo?.projectId ?? receipt?.projectId;
    const payload = {
      ok: true,
      exitCode: 0,
      projectId:
        typeof resultProject === 'string' && ID.test(resultProject) ? resultProject : undefined,
      baseRevision,
      jobId:
        typeof resultInfo?.jobId === 'string' && ID.test(resultInfo.jobId)
          ? resultInfo.jobId
          : targetJobId,
      result,
      warnings: cleanupWarnings(resultInfo),
    };
    if (Buffer.byteLength(JSON.stringify(payload)) > MAX_OUTPUT_BYTES)
      throw failure('output_limit', 1);
    writeTerminal(payload);
    return 0;
  } catch (error) {
    return fail(
      error instanceof MachineFailure
        ? error
        : error instanceof CommandFailure
          ? new MachineFailure(
              errorDetail({ ...error.diagnostics, code: error.code }, error.exitCode),
              error.exitCode,
            )
          : new MachineFailure(errorDetail(undefined, 1), 1),
    );
  } finally {
    clearTimeout(deadline);
    if (cancelActiveRequest === cancel) cancelActiveRequest = undefined;
  }
}

async function readPlanInput(input: string, signal: AbortSignal): Promise<unknown> {
  try {
    const bytes =
      input === '-'
        ? await readStdin(signal)
        : (await import('./commands/edit-cmd.js')).readBoundedEditPlanFile(input, MAX_INPUT_BYTES);
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const envelope = record(value);
    // The nested edit is checked by the same digest and project validation as a legacy plan.
    if (
      envelope?.schemaVersion === 1 &&
      envelope.ok === true &&
      envelope.command === 'edit prepare' &&
      record(envelope.result) !== undefined
    ) {
      return envelope.result;
    }
    if (record(value) === undefined) throw failure('input_invalid');
    return value;
  } catch (error) {
    throw error instanceof MachineFailure ? error : failure('input_invalid');
  }
}

function readStdin(signal: AbortSignal): Promise<Buffer> {
  const stdin = process.stdin;
  if (stdin.isTTY) return Promise.reject(failure('input_invalid'));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      stdin.off('data', onData).off('end', onEnd).off('error', finish);
      signal.removeEventListener('abort', onAbort);
      stdin.pause();
      if (error !== undefined) reject(error);
      else resolve(Buffer.concat(chunks, length));
    };
    const onData = (chunk: Buffer) => {
      length += chunk.length;
      if (length > MAX_INPUT_BYTES) finish(failure('input_invalid'));
      else chunks.push(chunk);
    };
    const onEnd = () => finish();
    const onAbort = () => finish(signal.reason);
    const timer = setTimeout(() => finish(failure('input_timeout', 1)), INPUT_TIMEOUT_MS);
    stdin.on('data', onData).once('end', onEnd).once('error', finish);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}
