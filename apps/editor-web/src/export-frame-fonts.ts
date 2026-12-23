import type { JoyProjectV1 } from '@joy-media/project-schema';
import {
  DEFAULT_TEXT_STYLE_V1,
  declaredProjectFontFamilies,
  resolveContentFontFamily,
  textDocumentToString,
} from '@joy-media/project-schema';
import type { RenderFrameIR, TextNode } from '@joy-media/render-ir';
import type {
  BrowserPixiRenderStats,
  BrowserPixiRenderer,
  BrowserVideoFrameBitmap,
} from '@joy-media/renderer-pixi/browser';

export type FrameTextFontWaiter = (
  frame: RenderFrameIR,
  signal: AbortSignal,
  timeoutMs?: number,
) => Promise<void>;

const WHITE_RGBA = Object.freeze({ r: 255, g: 255, b: 255, a: 255 });
const BLACK_RGBA = Object.freeze({ r: 0, g: 0, b: 0, a: 255 });

function resolveExportFontFamily(
  family: string | undefined,
  declaredProjectFonts: ReadonlySet<string>,
): string | undefined {
  if (family === undefined || family.trim().length === 0) return undefined;
  if (family.startsWith('joy-project-')) {
    return declaredProjectFonts.has(family) ? family : undefined;
  }
  return resolveContentFontFamily(family);
}

/**
 * Builds a synthetic frame carrying every project text object (including styled spans and
 * caption cue text) so both offline WebCodecs and realtime MediaRecorder exports can preload
 * exact script/fallback/weight/italic font subsets before the first frame is captured.
 */
export function buildProjectTextFontPreloadFrame(project: JoyProjectV1): RenderFrameIR | undefined {
  const root = project.compositions[project.rootCompositionId];
  const declaredProjectFonts = declaredProjectFontFamilies(project);
  const nodes: TextNode[] = [];

  for (const object of Object.values(project.visualObjects)) {
    if (object.kind !== 'text') continue;
    const style = { ...DEFAULT_TEXT_STYLE_V1, ...object.textStyle };
    const fontFamily = resolveExportFontFamily(style.fontFamily, declaredProjectFonts);
    const blocks = object.textDocument?.blocks ?? [];
    const spans = blocks.flatMap((block) =>
      block.runs
        .filter((run) => run.text.length > 0)
        .map((run) => {
          const spanFontFamily = resolveExportFontFamily(
            run.style?.fontFamily ?? style.fontFamily,
            declaredProjectFonts,
          );
          return {
            text: run.text,
            color: WHITE_RGBA,
            ...(spanFontFamily === undefined ? {} : { fontFamily: spanFontFamily }),
            ...(run.style?.fontSizePx === undefined ? {} : { fontSizePx: run.style.fontSizePx }),
            ...(run.style?.fontWeight === undefined ? {} : { fontWeight: run.style.fontWeight }),
            ...(run.style?.italic === undefined ? {} : { italic: run.style.italic }),
          };
        }),
    );
    const text =
      object.textDocument !== undefined
        ? textDocumentToString(object.textDocument)
        : (object.text ?? '');
    if (text.length === 0 && spans.length === 0) continue;
    nodes.push({
      kind: 'text',
      id: `preload:${object.id}`,
      zIndex: nodes.length,
      opacity: 1,
      transform: { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
      text,
      color: WHITE_RGBA,
      direction: style.direction,
      align: style.align,
      ...(fontFamily === undefined ? {} : { fontFamily }),
      fontSizePx: style.fontSizePx,
      fontWeight: style.fontWeight,
      italic: style.italic,
      ...(spans.length > 0 ? { spans } : {}),
    });
  }

  for (const document of Object.values(project.captionDocuments ?? {})) {
    const captionText = document.segments
      .map(
        (segment) =>
          segment.textOverride ??
          segment.wordIds
            .map((wordId) => document.words[wordId]?.text ?? '')
            .filter((value) => value.length > 0)
            .join(' '),
      )
      .filter((value) => value.length > 0)
      .join(' ');
    if (captionText.length === 0) continue;
    nodes.push({
      kind: 'text',
      id: `preload:caption:${document.id}`,
      zIndex: nodes.length,
      opacity: 1,
      transform: { translateX: 0, translateY: 0, scaleX: 1, scaleY: 1 },
      text: captionText,
      color: WHITE_RGBA,
      direction: document.direction,
      fontSizePx: 36,
      fontWeight: 700,
      italic: false,
    });
  }

  if (nodes.length === 0) return undefined;
  return {
    version: 1,
    compositionId: project.rootCompositionId,
    timeUs: 0,
    viewport: {
      width: root?.width ?? 1920,
      height: root?.height ?? 1080,
      dpr: 1,
    },
    background: BLACK_RGBA,
    nodes,
  };
}

/**
 * Waits for every exact text/span/fallback font required by `frame` before painting it to
 * the export canvas, so the very first frame a title appears is never hidden behind a lazy load.
 */
export async function renderExportFrameWithFonts(input: {
  readonly renderer: Pick<BrowserPixiRenderer, 'render'>;
  readonly frame: RenderFrameIR;
  readonly bitmaps: ReadonlyMap<string, BrowserVideoFrameBitmap>;
  readonly signal: AbortSignal;
  readonly waitForFrameTextFonts: FrameTextFontWaiter;
}): Promise<BrowserPixiRenderStats> {
  input.signal.throwIfAborted();
  await input.waitForFrameTextFonts(input.frame, input.signal);
  input.signal.throwIfAborted();
  return input.renderer.render(input.frame, input.bitmaps);
}
