/**
 * Caption burn-in preference + Render IR helpers (P14.6).
 *
 * When enabled, caption template layout nodes are merged into the preview/export
 * frame so burned-in captions match the Captions panel preview.
 */

import {
  CAPTION_BURN_IN_KEY,
  captionCuesAt,
  layoutTemplatedCaptionNodes,
  setCaptionBurnInPreference,
} from '@joy-media/captions-core';
import type { JoyProjectV1 } from '@joy-media/project-schema';
import type { RenderFrameIR, RenderNode, TextNode } from '@joy-media/render-ir';

export { CAPTION_BURN_IN_KEY } from '@joy-media/captions-core';

export function readCaptionBurnIn(project: JoyProjectV1): boolean {
  return project.pluginData[CAPTION_BURN_IN_KEY] === true;
}

export function withCaptionBurnIn(project: JoyProjectV1, enabled: boolean): JoyProjectV1 {
  return {
    ...setCaptionBurnInPreference(project, enabled),
    updatedAt: new Date().toISOString(),
  };
}

export function captionBurnInNodes(
  project: JoyProjectV1,
  timeUs: number,
  hiddenClipIds?: ReadonlySet<string>,
): readonly TextNode[] {
  if (!readCaptionBurnIn(project)) return [];
  const composition = project.compositions[project.rootCompositionId];
  if (composition === undefined) return [];
  const cues = captionCuesAt(
    composition,
    project.captionDocuments,
    timeUs,
    project.propertyAnimations,
  );
  const visible =
    hiddenClipIds === undefined ? cues : cues.filter((cue) => !hiddenClipIds.has(cue.clipId));
  return layoutTemplatedCaptionNodes(visible, {
    viewportWidth: composition.width,
    viewportHeight: composition.height,
  }) as readonly TextNode[];
}

/** Append burn-in caption nodes onto a frame (zIndex above content). */
export function withCaptionBurnInNodes(
  frame: RenderFrameIR,
  project: JoyProjectV1,
  hiddenClipIds?: ReadonlySet<string>,
): RenderFrameIR {
  const captions = captionBurnInNodes(project, frame.timeUs, hiddenClipIds);
  if (captions.length === 0) return frame;
  const nodes: RenderNode[] = [
    ...frame.nodes,
    ...captions.map((node, index) => ({
      ...node,
      zIndex: Math.max(node.zIndex, 900 + index),
    })),
  ];
  return { ...frame, nodes };
}
