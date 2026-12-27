/**
 * @joy-media/html-scene-runtime — deterministic HTML/React scene package system.
 *
 * WP-00.4 provided the sandboxed reference execution (`runtime.ts`). WP-04.3
 * builds the production package layer on top: manifest, permissions→CSP, typed
 * variables, asset/font resolution, a compiler, a React starter, and a CLI.
 */
export const PACKAGE_NAME = '@joy-media/html-scene-runtime' as const;

export type { SceneDiagnostic } from './diagnostics.js';

export type {
  SceneManifest,
  JoySceneContext,
  SceneRenderRequest,
  CapturedSceneFrame,
  SandboxedReactScene,
} from './runtime.js';
export { SceneSandboxError, createSandboxedReactScene, captureSceneFrames } from './runtime.js';

export type {
  SceneManifestV1,
  AnySceneManifestV1,
  OpenFilmSceneManifestV1,
  ScenePermissionsV1,
  SceneDeterminismV1,
  SceneStoragePermission,
  SceneRuntimeVersion,
  SceneInputKind,
  SceneInputDefV1,
  SceneInputSchemaV1,
} from './manifest.js';
export {
  SCENE_RUNTIME_VERSIONS,
  isSceneRuntimeVersion,
  isScenePackagePath,
  validateSceneManifest,
} from './manifest.js';

export {
  generateSceneCsp,
  generateOpenFilmOfflineCsp,
  isAllowedOfflineSceneUrl,
  OPENFILM_OFFLINE_LOOPBACK_CSP,
  OPENFILM_SANDBOX_PREVIEW_CSP,
  OPENFILM_CHROMIUM_OFFLINE_ARGS,
} from './csp.js';

export type {
  SceneVariableDef,
  SceneVariableSchema,
  SceneVariableType,
  SceneVariableValue,
  ResolvedVariables,
} from './variables.js';
export { resolveSceneVariables, validateVariableSchema } from './variables.js';
export type { SceneInputValue, ResolvedSceneInputs } from './scene-inputs.js';
export { resolveSceneInputs, validateSceneInputAccess } from './scene-inputs.js';

export type { JoySceneAssetResolver, JoySceneFontResolver, SceneResolvers } from './resolver.js';
export { createManifestResolver, findUnresolved, SceneAssetError } from './resolver.js';

export type { CompiledScene, ScenePackageInput } from './compile.js';
export { compileScenePackage } from './compile.js';

export type {
  ScenePreviewMessage,
  ScenePreviewEvent,
  ScenePreviewUpdate,
  ScenePreviewLifecycle,
  ScenePreviewCapture,
  ScenePreviewReady,
  ScenePreviewFailure,
  ScenePreviewSurface,
  ScenePreviewOrphans,
  ScenePreviewEndpoint,
  SandboxedIframeDescriptor,
} from './preview-protocol.js';
export {
  createOpenFilmIframeDescriptor,
  createSandboxedIframeDescriptor,
  invalidPreviewMessageDiagnostic,
  ScenePreviewSession,
  validateScenePreviewEvent,
  validateScenePreviewMessage,
} from './preview-protocol.js';

export type {
  HeadlessCaptureRequest,
  HeadlessSceneDriver,
  HeadlessSurface,
  ParallelSceneRenderRequest,
  RenderedSceneSurface,
  ParallelScenePoolMetrics,
  AsyncHeadlessSceneDriver,
  SceneCaptureRequest,
  CapturedSceneSurface,
  CapturedSceneRegion,
  SceneVisualTolerance,
  SceneSurfaceComparison,
} from './headless.js';
export {
  captureSceneRegion,
  captureSceneSurface,
  compareSceneSurfaces,
  SceneCaptureCache,
} from './headless.js';

export type { ChromiumSceneDriverOptions } from './chromium-driver.js';
export {
  createChromiumSceneDriver,
  findChromiumExecutable,
  readChromiumVersion,
} from './chromium-driver.js';

export type { SceneDiagnosticPlaceholder } from './placeholder.js';
export { createSceneDiagnosticPlaceholder } from './placeholder.js';

export type {
  FirstPartySceneId,
  FirstPartyScenePackage,
  ScenePreviewFocus,
  ResolvedSceneInstance,
} from './first-party.js';
export {
  findFirstPartyScene,
  FIRST_PARTY_SCENES,
  resolveFirstPartySceneInstance,
} from './first-party.js';

export type { ScenePackageFiles, ScenePackageReport } from './cli.js';
export { validateScenePackage } from './cli.js';

export {
  createStarterScenePackage,
  REACT_STARTER_SCENE_SOURCE,
  REACT_STARTER_VARIABLE_SCHEMA,
  starterManifest,
} from './template.js';

export type {
  JoyVirtualMountOptions,
  ResolvedVirtualAsset,
  OpenFilmSceneServerOptions,
  OpenFilmSceneServerHandle,
  OpenFilmFrameRenderRequest,
  OpenFilmFrameRenderResult,
  OpenFilmSceneAdapterOptions,
} from './openfilm-scene-adapter.js';
export {
  resolveJoyVirtualAsset,
  createOpenFilmSceneServer,
  OpenFilmSceneAdapter,
} from './openfilm-scene-adapter.js';

export type {
  BeatOnsetInputLike,
  BeatEnvelopeInputLike,
  ExtractCueSecondsOptions,
  ExtractedBeatCues,
  BeatGridOptions,
  BeatGridPosition,
  BeatSnapOptions,
  BeatSnapResult,
  LayerEnvelopeOptions,
  LayerEnvelopeSample,
  BeatReactionOptions,
  BeatRippleSample,
  BeatReactionSample,
} from './beat-reactive.js';
export {
  beatTimesUsToSeconds,
  extractCueSecondsFromEnvelope,
  computeBeatGridPosition,
  snapTimeSecToBeatGrid,
  activeCueIndicesAtTime,
  evaluateLayerEnvelope,
  sampleBeatReaction,
  BEAT_REACTIVE_BROWSER_MODULE,
} from './beat-reactive.js';

export type { ParallelChromiumDriverOptions } from './parallel-chromium-driver.js';
export {
  findParallelChromiumExecutable,
  defaultParallelWorkerCount,
  computeTargetWorkerCount,
  decodePngBufferToRgba,
  ParallelChromiumSceneDriver,
  createParallelChromiumSceneDriver,
  BrowserMemoryError,
} from './parallel-chromium-driver.js';

export { listenLocal, BAD_PORTS } from './vendor/openfilm/listen-local.js';
export type {
  FolderServing,
  FolderServerHandler,
  OwnAsked,
  PageAsked,
} from './vendor/openfilm/folder-server.js';
export { folderServer, TYPES, within } from './vendor/openfilm/folder-server.js';
export {
  readableFile,
  readableMedia,
  readableLink,
  linkAllowed,
  linkedPlaces,
  addLinkedPlaces,
  fileOf,
} from './vendor/openfilm/media-links.js';
export type {
  FilmOverride,
  FilmTextRun,
  FilmSplitConfig,
  OverrideState,
  DomWindowLike,
  DomDocumentLike,
  DomElementLike,
  DomNodeLike,
  DomStyleLike,
} from './vendor/openfilm/overrides.js';
export {
  override,
  restore,
  wordsNodes,
  linesOf,
  createOverrideState,
  collectOrphanedOverrideSelectors,
  OVERRIDES_PAGE_SCRIPT,
} from './vendor/openfilm/overrides.js';
export type { OverrideGeometry, OverrideTarget } from './vendor/openfilm/film-overrides.js';
export {
  tidy,
  mergeStyle,
  overrideOf,
  nextOverrides,
  fromHtmlSceneDomOverride,
  fromHtmlSceneDomOverrides,
} from './vendor/openfilm/film-overrides.js';
export type { RenderAheadHandle } from './vendor/openfilm/render-ahead.js';
export { prepareInOrder } from './vendor/openfilm/render-ahead.js';
export type {
  WindowsMemoryRuntime,
  WindowsMemorySnapshot,
  WindowsMemoryStats,
  WindowsMemoryWatcher,
} from './vendor/openfilm/windows-memory.js';
export {
  WINDOWS_COMMIT_SHORT_BYTES,
  windowsCommitAvailable,
  tellCommitAvailable,
  watchWindowsMemory,
} from './vendor/openfilm/windows-memory.js';
export type {
  GuardBrowserLike,
  BrowserMemoryGuardOptions,
  BrowserMemoryGuardHandle,
} from './vendor/openfilm/browser-memory.js';
export {
  MEMORY_MAX_MB,
  memoryExceeded,
  memoryError,
  processesOf,
  footprints,
  guard as guardBrowserMemory,
} from './vendor/openfilm/browser-memory.js';
export type {
  FilmPageProblem,
  FilmPageOpenOptions,
  FilmPageMeta,
  FilmPageSeekOptions,
  FilmPageSeekResult,
} from './vendor/openfilm/host.js';
export {
  SEEK_NUDGE_SECONDS,
  SEEK_INSIDE_FRAME,
  FILM_CLOCK,
  FONT_GRID,
  GL_COUNT,
  HOST_FLAG,
  createHostFlag,
  injectFirst,
  holdPages,
  isAllowedOfflineLoopbackUrl,
  FrameError,
  PageFrameError,
  PagePlanningTimeout,
  whileMoving,
  FilmPage,
} from './vendor/openfilm/host.js';
