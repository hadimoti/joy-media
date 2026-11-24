import './content-fonts-css.js';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { renderHeadlessMp4 } from './headless-mp4-render.js';

interface HeadlessRenderBridge {
  request(): Promise<{ readonly bundle: ProjectDocumentBundle; readonly preset: string }>;
  append(bytes: ArrayBuffer): Promise<void>;
  finish(verification: unknown): Promise<void>;
  fail(message: string): Promise<void>;
}

const bridge = (window as Window & { readonly joyHeadlessRender?: HeadlessRenderBridge })
  .joyHeadlessRender;

async function run(transport: HeadlessRenderBridge): Promise<void> {
  try {
    const request = await transport.request();
    const { blob, verification } = await renderHeadlessMp4({
      ...request,
      loadAsset: async (id, signal) => {
        const response = await fetch('/headless-asset/' + encodeURIComponent(id), { signal });
        return response.ok ? response.blob() : undefined;
      },
      signal: new AbortController().signal,
    });
    const chunkSize = 1024 * 1024;
    for (let start = 0; start < blob.size; start += chunkSize) {
      await transport.append(await blob.slice(start, start + chunkSize).arrayBuffer());
    }
    await transport.finish(verification);
  } catch (error) {
    await transport.fail(error instanceof Error ? error.message : 'The offscreen renderer failed.');
  }
}

if (bridge !== undefined) void run(bridge);
