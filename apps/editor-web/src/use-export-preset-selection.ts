import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { ExportPresetId } from '@joy-media/project-schema';
import type { EditorSession } from './editor-session.js';
import {
  exportPresetMismatchMessage,
  reconcileExportPresetOnLoad,
  type ExportPresetMismatch,
  type CanvasSize,
} from './export-presets.js';

export interface ExportPresetSelection {
  readonly exportPreset: ExportPresetId;
  readonly exportCanvas: CanvasSize;
  readonly exportPresetMismatch: ExportPresetMismatch | undefined;
  readonly setExportPresetMismatch: Dispatch<SetStateAction<ExportPresetMismatch | undefined>>;
}

/** Select export controls for a loaded canvas; explicit format actions own document edits. */
export function useExportPresetSelection(
  session: Pick<EditorSession, 'visualProject'>,
  showToast: (message: string) => void,
): ExportPresetSelection {
  const [exportPresetMismatch, setExportPresetMismatch] = useState<ExportPresetMismatch>();
  const exportPresetLoadReconciledRef = useRef<string | undefined>(undefined);
  const rootComposition =
    session.visualProject.compositions[session.visualProject.rootCompositionId];
  const exportCanvas = {
    width: rootComposition?.width ?? 1080,
    height: rootComposition?.height ?? 1920,
  };
  const exportPresetResolution = reconcileExportPresetOnLoad(
    session.visualProject.exportPreset,
    exportCanvas,
  );
  const exportPreset = exportPresetResolution.presetId;
  const exportPresetLoadKey = `${session.visualProject.id}:${session.visualProject.exportPreset ?? 'unset'}:${exportCanvas.width}x${exportCanvas.height}`;
  useEffect(() => {
    if (exportPresetLoadReconciledRef.current === exportPresetLoadKey) return;
    exportPresetLoadReconciledRef.current = exportPresetLoadKey;
    setExportPresetMismatch(exportPresetResolution.mismatch);
    if (exportPresetResolution.mismatch !== undefined) {
      showToast(exportPresetMismatchMessage(exportPresetResolution.mismatch));
    }
  }, [exportPresetLoadKey, exportPresetResolution, showToast]);
  return { exportPreset, exportCanvas, exportPresetMismatch, setExportPresetMismatch };
}
