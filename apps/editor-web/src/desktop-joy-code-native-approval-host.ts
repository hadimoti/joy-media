import { canonicalJson } from '@joy-media/workflow-engine';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import type { ProjectCatalogEntry } from './project-catalog.js';
import type { EditorSession } from './editor-session.js';
import { readCompleteEditorSessionBundle } from './editor-session-hydration.js';
import type {
  ProjectHeadReadResult,
  ProjectHeadReceipt,
  ProjectHeadSaveResult,
  ProjectHeadWriteRequest,
} from './project-head-client.js';
import { isProjectHeadBundle, isProjectHeadProjectId } from './project-head-client.js';
import type { ProjectWriterHandle } from './project-writer.js';

export type NativeApprovedProjectHeadReconcileResult =
  | { readonly kind: 'none' | 'needs-approval' | 'retired' | 'unresolved' | 'request-conflict' }
  | { readonly kind: 'committed'; readonly receipt: ProjectHeadReceipt };

/** Narrow adapter so host policy remains testable without binding to IPC implementation. */
export interface NativeApprovedProjectHeadPort {
  get(catalogProjectId: string): Promise<ProjectHeadReadResult>;
  submit(
    request: ProjectHeadWriteRequest,
    canDispatch: () => boolean,
  ): Promise<ProjectHeadSaveResult>;
  reconcile(
    catalogProjectId: string,
    isCurrent: () => boolean,
  ): Promise<NativeApprovedProjectHeadReconcileResult>;
}

export interface DesktopJoyCodeNativeApprovalCapture {
  readonly captureId: number;
  /** Native catalog row key. */
  readonly catalogProjectId: string;
  /** Project identity embedded in the Browser/Native editable bundle. */
  readonly sourceProjectId: string;
  readonly timelineProjectId: string;
  readonly visualProjectId: string;
  readonly browserRevision: string;
  readonly nativeRevision: string;
  readonly bundle: ProjectDocumentBundle;
}

export type DesktopJoyCodeNativeApprovalCaptureResult =
  | { readonly kind: 'captured'; readonly capture: DesktopJoyCodeNativeApprovalCapture }
  | {
      readonly kind:
        | 'invalid-scope'
        | 'stale-browser'
        | 'bundle-incomplete'
        | 'native-missing'
        | 'native-unavailable'
        | 'native-bundle-mismatch';
    };

export type DesktopJoyCodeNativeApprovalReconcileResult =
  NativeApprovedProjectHeadReconcileResult | { readonly kind: 'stale-context' };

export interface CreateDesktopJoyCodeNativeApprovalHostOptions {
  readonly native: NativeApprovedProjectHeadPort;
  readonly entry: ProjectCatalogEntry;
  readonly session: EditorSession;
  readonly writer: ProjectWriterHandle;
}

/**
 * Captures a synchronized native base and fences every later native operation
 * to the same catalog mapping, Browser revision/bundle, editor session and writer.
 */
export function createDesktopJoyCodeNativeApprovalHost({
  native,
  entry,
  session,
  writer,
}: CreateDesktopJoyCodeNativeApprovalHostOptions) {
  let generation = 0;
  let active:
    | { readonly capture: DesktopJoyCodeNativeApprovalCapture; readonly isCurrent: () => boolean }
    | undefined;

  const mapping = () => ({
    catalogProjectId: entry.id,
    timelineProjectId: entry.timelineProjectId,
    visualProjectId: entry.visualProjectId,
  });

  const currentLiveBundle = (): ProjectDocumentBundle | undefined => {
    if (
      session.timelineProject.id !== entry.timelineProjectId ||
      session.visualProject.id !== entry.visualProjectId ||
      session.lookInstances.id !== entry.timelineProjectId
    )
      return undefined;
    return readCompleteEditorSessionBundle(session);
  };

  const isCaptureCurrent = (
    capture: DesktopJoyCodeNativeApprovalCapture,
    isCurrent: () => boolean,
  ): boolean => {
    try {
      writer.assertActive();
      if (!isCurrent()) return false;
      if (
        active?.capture.captureId !== capture.captureId ||
        entry.id !== capture.catalogProjectId ||
        entry.timelineProjectId !== capture.timelineProjectId ||
        entry.visualProjectId !== capture.visualProjectId ||
        session.timelineProject.id !== capture.timelineProjectId ||
        session.visualProject.id !== capture.visualProjectId ||
        session.projectRevisionId !== capture.browserRevision
      )
        return false;
      const live = currentLiveBundle();
      return live !== undefined && canonicalJson(live) === canonicalJson(capture.bundle);
    } catch {
      return false;
    }
  };

  const captureBase = async (
    browserRevision: string,
    isCurrent: () => boolean,
  ): Promise<DesktopJoyCodeNativeApprovalCaptureResult> => {
    const requestGeneration = ++generation;
    active = undefined;
    const initialMapping = mapping();
    if (
      !isProjectHeadProjectId(initialMapping.catalogProjectId) ||
      !isOpaqueRevision(browserRevision) ||
      session.projectRevisionId !== browserRevision ||
      session.timelineProject.id !== initialMapping.timelineProjectId ||
      session.visualProject.id !== initialMapping.visualProjectId ||
      session.lookInstances.id !== initialMapping.timelineProjectId
    )
      return { kind: 'invalid-scope' };
    let browserBundle: ProjectDocumentBundle | undefined;
    try {
      writer.assertActive();
      if (!isCurrent()) return { kind: 'stale-browser' };
      browserBundle = readCompleteEditorSessionBundle(session);
    } catch {
      return { kind: 'stale-browser' };
    }
    if (browserBundle === undefined) return { kind: 'bundle-incomplete' };
    const before = canonicalJson(browserBundle);

    let nativeHead: ProjectHeadReadResult | undefined;
    let nativeReadFailed = false;
    try {
      nativeHead = await native.get(initialMapping.catalogProjectId);
    } catch {
      nativeReadFailed = true;
    }
    if (
      requestGeneration !== generation ||
      !isCurrentMappingAndBundle(
        initialMapping,
        browserRevision,
        before,
        isCurrent,
        requestGeneration,
      )
    )
      return { kind: 'stale-browser' };
    if (nativeReadFailed || nativeHead === undefined) return { kind: 'native-unavailable' };
    if (!isRecord(nativeHead)) return { kind: 'native-unavailable' };
    if (nativeHead.kind === 'missing') return { kind: 'native-missing' };
    if (nativeHead.kind !== 'found') return { kind: 'native-unavailable' };
    if (
      nativeHead.projectId !== initialMapping.catalogProjectId ||
      !isOpaqueRevision(nativeHead.revision) ||
      !isProjectHeadBundle(nativeHead.bundle)
    )
      return { kind: 'native-unavailable' };
    if (canonicalJson(nativeHead.bundle) !== before) return { kind: 'native-bundle-mismatch' };

    const capture: DesktopJoyCodeNativeApprovalCapture = deepFreeze({
      captureId: requestGeneration,
      catalogProjectId: initialMapping.catalogProjectId,
      sourceProjectId: browserBundle.timeline.id,
      timelineProjectId: initialMapping.timelineProjectId,
      visualProjectId: initialMapping.visualProjectId,
      browserRevision,
      nativeRevision: nativeHead.revision,
      bundle: cloneBundle(browserBundle),
    });
    active = { capture, isCurrent };
    if (!isCaptureCurrent(capture, isCurrent)) {
      active = undefined;
      return { kind: 'stale-browser' };
    }
    return { kind: 'captured', capture };
  };

  const activeCapture = () => active;

  const assertNativeBinding = (
    sourceProjectId: string,
    nativeProjectId: string,
    bundle: ProjectDocumentBundle,
  ): void => {
    const selected = activeCapture();
    if (selected === undefined || !isCaptureCurrent(selected.capture, selected.isCurrent))
      throw new Error('JOY_CODE_NATIVE_CAPTURE_STALE');
    const capture = selected.capture;
    if (
      sourceProjectId !== capture.sourceProjectId ||
      nativeProjectId !== capture.catalogProjectId ||
      !isProjectHeadBundle(bundle) ||
      bundle.timeline.id !== capture.timelineProjectId ||
      bundle.visual.id !== capture.visualProjectId ||
      bundle.lookInstances.id !== capture.timelineProjectId
    )
      throw new Error('JOY_CODE_NATIVE_BINDING_MISMATCH');
  };

  const submit = async (
    request: ProjectHeadWriteRequest,
    canDispatch: () => boolean = () => true,
  ): Promise<ProjectHeadSaveResult> => {
    const selected = activeCapture();
    if (selected === undefined) return { kind: 'local-error' };
    const { capture, isCurrent } = selected;
    if (!isCaptureCurrent(capture, isCurrent)) return { kind: 'cancelled' };
    deepFreeze(request);
    try {
      assertNativeBinding(capture.sourceProjectId, request.projectId, request.bundle);
    } catch {
      return { kind: 'local-error' };
    }
    if (
      request.version !== 1 ||
      request.expectedRevision !== capture.nativeRevision ||
      !isOpaqueRevision(request.requestKey) ||
      !isOpaqueRevision(request.policyDigest) ||
      !isOpaqueRevision(request.operationDigest)
    )
      return { kind: 'local-error' };
    const dispatchGuard = () =>
      safePredicate(canDispatch) &&
      isCaptureCurrent(capture, isCurrent) &&
      request.expectedRevision === capture.nativeRevision &&
      request.projectId === capture.catalogProjectId;
    if (!dispatchGuard()) return { kind: 'cancelled' };
    let result: ProjectHeadSaveResult;
    try {
      result = await native.submit(request, dispatchGuard);
    } catch {
      const contextCurrent = isCaptureCurrent(capture, isCurrent);
      if (!contextCurrent) return { kind: 'cancelled' };
      return { kind: 'pending', reason: 'transport' };
    }
    const contextCurrent = isCaptureCurrent(capture, isCurrent);
    if (!isNativeSaveResult(result)) return { kind: 'pending', reason: 'invalid-response' };
    // A saved result is returned intact so the coordinator can report its exact
    // receipt if this post-await fence has gone stale.
    if (!contextCurrent && result.kind !== 'saved') return { kind: 'cancelled' };
    return result;
  };

  const confirmCurrentNativeHead = async (receipt: ProjectHeadReceipt): Promise<boolean> => {
    const selected = activeCapture();
    if (selected === undefined) return false;
    const { capture, isCurrent } = selected;
    if (!isCaptureCurrent(capture, isCurrent) || !receiptMatchesCapture(receipt, capture))
      return false;
    let head: ProjectHeadReadResult | undefined;
    let readFailed = false;
    try {
      head = await native.get(capture.catalogProjectId);
    } catch {
      readFailed = true;
    }
    if (!isCaptureCurrent(capture, isCurrent)) return false;
    if (readFailed || head === undefined || !isRecord(head)) return false;
    return (
      head.kind === 'found' &&
      head.projectId === capture.catalogProjectId &&
      head.revision === receipt.resultingRevision &&
      isProjectHeadBundle(head.bundle) &&
      head.bundle.timeline.id === capture.timelineProjectId &&
      head.bundle.visual.id === capture.visualProjectId &&
      head.bundle.lookInstances.id === capture.timelineProjectId
    );
  };

  const reconcile = async (): Promise<DesktopJoyCodeNativeApprovalReconcileResult> => {
    const selected = activeCapture();
    if (selected === undefined) return { kind: 'stale-context' };
    const { capture, isCurrent } = selected;
    if (!isCaptureCurrent(capture, isCurrent)) return { kind: 'stale-context' };
    let result: NativeApprovedProjectHeadReconcileResult;
    try {
      result = await native.reconcile(capture.catalogProjectId, () =>
        isCaptureCurrent(capture, isCurrent),
      );
    } catch {
      if (!isCaptureCurrent(capture, isCurrent)) return { kind: 'stale-context' };
      return { kind: 'unresolved' };
    }
    if (!isCaptureCurrent(capture, isCurrent)) return { kind: 'stale-context' };
    if (!isNativeReconcileResult(result)) return { kind: 'unresolved' };
    if (result.kind === 'committed' && !receiptMatchesCapture(result.receipt, capture))
      return { kind: 'unresolved' };
    return result;
  };

  const isCurrentMappingAndBundle = (
    expected: ReturnType<typeof mapping>,
    browserRevision: string,
    browserBundleJson: string,
    isCurrent: () => boolean,
    requestGeneration: number,
  ): boolean => {
    try {
      writer.assertActive();
      const live = currentLiveBundle();
      return (
        safePredicate(isCurrent) &&
        entry.id === expected.catalogProjectId &&
        entry.timelineProjectId === expected.timelineProjectId &&
        entry.visualProjectId === expected.visualProjectId &&
        session.projectRevisionId === browserRevision &&
        requestGeneration === generation &&
        live !== undefined &&
        canonicalJson(live) === browserBundleJson
      );
    } catch {
      return false;
    }
  };

  return { captureBase, assertNativeBinding, submit, confirmCurrentNativeHead, reconcile };
}

function receiptMatchesCapture(
  receipt: unknown,
  capture: DesktopJoyCodeNativeApprovalCapture,
): boolean {
  if (!isRecord(receipt)) return false;
  return (
    receipt.projectId === capture.catalogProjectId &&
    receipt.baseRevision === capture.nativeRevision &&
    isOpaqueRevision(receipt.resultingRevision) &&
    receipt.resultingRevision !== capture.nativeRevision
  );
}

function isOpaqueRevision(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

function safePredicate(predicate: () => boolean): boolean {
  try {
    return predicate();
  } catch {
    return false;
  }
}

function cloneBundle(bundle: ProjectDocumentBundle): ProjectDocumentBundle {
  return JSON.parse(canonicalJson(bundle)) as ProjectDocumentBundle;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}

function isNativeSaveResult(value: unknown): value is ProjectHeadSaveResult {
  if (!isRecord(value)) return false;
  if (value.kind === 'saved') return isRecord(value.receipt);
  return [
    'stale',
    'request-conflict',
    'pending',
    'local-error',
    'nothing-pending',
    'cancelled',
  ].includes(String(value.kind));
}

function isNativeReconcileResult(
  value: unknown,
): value is NativeApprovedProjectHeadReconcileResult {
  if (!isRecord(value)) return false;
  if (value.kind === 'committed') return isRecord(value.receipt);
  return ['none', 'needs-approval', 'retired', 'unresolved', 'request-conflict'].includes(
    String(value.kind),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
