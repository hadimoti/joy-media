import { flattenRenderNodes, type ColorGradeIR, type RenderFrameIR } from '@joy-media/render-ir';
import type { ParsedCubeLut } from '@joy-media/renderer-pixi';
import type {
  BrowserPixiRenderer,
  BrowserVideoFrameBitmap,
} from '@joy-media/renderer-pixi/browser';

export type PreviewView = Parameters<BrowserPixiRenderer['setView']>;
export type PreviewRead = Parameters<BrowserPixiRenderer['readPixels']>;
export type PreviewPixels = ReturnType<BrowserPixiRenderer['readPixels']>;
type Bounds = NonNullable<ReturnType<BrowserPixiRenderer['nodeBounds']>>;
export type PreviewBounds = [string, Bounds][];

export interface PreviewFrame {
  readonly frame: RenderFrameIR;
  readonly bitmaps: ReadonlyMap<string, BrowserVideoFrameBitmap>;
}

export interface MonitorFont {
  readonly family: string;
  readonly source: string;
  readonly descriptors: FontFaceDescriptors;
}

export interface PreviewMedia {
  readonly frame: RenderFrameIR;
  readonly bitmapIds: readonly string[];
  readonly changed: ReadonlyMap<string, BrowserVideoFrameBitmap>;
  readonly luts: ReadonlyMap<string, ParsedCubeLut>;
  readonly fontFamilies: readonly string[];
  readonly fonts: ReadonlyMap<string, ArrayBuffer>;
}

export type PreviewOperation =
  | {
      readonly kind: 'init';
      readonly canvas: OffscreenCanvas;
      readonly resolution: number | undefined;
      readonly fonts: readonly MonitorFont[];
    }
  | { readonly kind: 'view'; readonly view: PreviewView }
  | { readonly kind: 'frame'; readonly media: PreviewMedia; readonly view: PreviewView | undefined }
  | { readonly kind: 'read'; readonly read: PreviewRead; readonly alternate?: PreviewMedia };

export type PreviewRequest = PreviewOperation & { readonly id: number };
export type PreviewResponse =
  | {
      readonly id: number;
      readonly resolution: number;
      readonly bounds?: PreviewBounds;
      readonly pixels?: PreviewPixels;
    }
  | { readonly error: string };

export function usedPreviewMedia(frame: RenderFrameIR): {
  readonly bitmapIds: ReadonlySet<string>;
  readonly grades: readonly ColorGradeIR[];
  readonly fontFamilies: ReadonlySet<string>;
} {
  const bitmapIds = new Set<string>();
  const grades = frame.colorGrade === undefined ? [] : [frame.colorGrade];
  const fontFamilies = new Set<string>();
  for (const node of flattenRenderNodes(frame.nodes)) {
    if (node.kind === 'video-frame') {
      bitmapIds.add(node.id);
      if (node.colorGrade !== undefined) grades.push(node.colorGrade);
    } else if (node.kind === 'transition') {
      bitmapIds.add(node.leftClipId);
      bitmapIds.add(node.rightClipId);
    } else if (node.kind === 'text') {
      if (node.fontFamily !== undefined) fontFamilies.add(node.fontFamily);
      for (const span of node.spans ?? []) {
        if (span.fontFamily !== undefined) fontFamilies.add(span.fontFamily);
      }
    }
  }
  return { bitmapIds, grades, fontFamilies };
}

export function previewLutKey(grade: ColorGradeIR): string {
  return JSON.stringify([grade.lut?.assetId ?? '', grade.lut?.sha256 ?? '']);
}
