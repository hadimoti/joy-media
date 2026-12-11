import { describe, expect, it } from 'vitest';
import {
  createEmptyEditorProject,
  DEFAULT_TEXT_STYLE_V1,
  type JoyProjectV1,
  type TextStyleV1,
} from '@joy-media/project-schema';
import { buildRenderFrameIRFromProject } from './index.js';

const sha256 = 'a'.repeat(64);
const family = `joy-project-${sha256}`;
const asset = {
  id: 'font-1',
  kind: 'other' as const,
  displayName: 'Synthetic font',
  sha256,
  bytes: 12,
  descriptor: { mimeType: 'font/woff2' },
};

function projectWith(textStyle: TextStyleV1, rich = false): JoyProjectV1 {
  const base = createEmptyEditorProject({
    projectId: 'synthetic',
    title: 'Synthetic',
    now: '2026-12-02T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
  }).visual;
  return {
    ...base,
    assets: { [asset.id]: asset },
    projectFonts: { title: { assetId: asset.id, sha256 } },
    visualObjects: {
      title: {
        id: 'title',
        kind: 'text',
        text: 'Synthetic',
        transform: {
          x: 0,
          y: 0,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
        textStyle,
        ...(rich
          ? {
              textDocument: {
                version: 1 as const,
                blocks: [
                  { id: 'block', runs: [{ text: 'Synthetic', style: { fontFamily: family } }] },
                ],
              },
            }
          : {}),
      },
    },
  };
}

describe('project-owned font rendering', () => {
  it('passes only declared asset-backed families to base and rich text rendering', () => {
    const base = projectWith({ ...DEFAULT_TEXT_STYLE_V1, fontFamily: family });
    const frame = buildRenderFrameIRFromProject(base, 'root', 0, 640, 360);
    expect(frame.nodes).toContainEqual(
      expect.objectContaining({ id: 'title', fontFamily: family }),
    );

    const rich = projectWith(DEFAULT_TEXT_STYLE_V1, true);
    const richFrame = buildRenderFrameIRFromProject(rich, 'root', 0, 640, 360);
    expect(richFrame.nodes).toContainEqual(
      expect.objectContaining({
        id: 'title',
        spans: expect.arrayContaining([expect.objectContaining({ fontFamily: family })]),
      }),
    );
  });

  it('fails closed when a used project font is absent or its asset digest changes', () => {
    const project = projectWith({ ...DEFAULT_TEXT_STYLE_V1, fontFamily: family });
    expect(() =>
      buildRenderFrameIRFromProject({ ...project, projectFonts: {} }, 'root', 0, 640, 360),
    ).toThrow(/project font is missing or not declared/i);
    expect(() =>
      buildRenderFrameIRFromProject(
        { ...project, assets: { [asset.id]: { ...asset, sha256: 'b'.repeat(64) } } },
        'root',
        0,
        640,
        360,
      ),
    ).toThrow(/project font is missing or not declared/i);
  });
});
