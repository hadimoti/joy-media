import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const pkg = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    // Resolve workspace packages to source so tests never require a prior build.
    alias: {
      '@joy-media/project-schema': pkg('./packages/project-schema/src/index.ts'),
      '@joy-media/transition-shaders': pkg('./packages/transition-shaders/src/index.ts'),
      '@joy-media/evaluator': pkg('./packages/evaluator/src/index.ts'),
      '@joy-media/commands': pkg('./packages/commands/src/index.ts'),
      '@joy-media/test-fixtures': pkg('./packages/test-fixtures/src/index.ts'),
      '@joy-media/render-ir': pkg('./packages/render-ir/src/index.ts'),
      '@joy-media/renderer-pixi/text-direction': pkg(
        './packages/renderer-pixi/src/text-direction.ts',
      ),
      '@joy-media/renderer-pixi/browser-export': pkg(
        './packages/renderer-pixi/src/browser-export.ts',
      ),
      '@joy-media/renderer-pixi/browser': pkg('./packages/renderer-pixi/src/browser.ts'),
      '@joy-media/renderer-pixi': pkg('./packages/renderer-pixi/src/index.ts'),
      '@joy-media/renderer-headless': pkg('./packages/renderer-headless/src/index.ts'),
      '@joy-media/html-scene-runtime/first-party': pkg(
        './packages/html-scene-runtime/src/first-party.ts',
      ),
      '@joy-media/html-scene-runtime/browser': pkg(
        './packages/html-scene-runtime/src/browser-preview.ts',
      ),
      '@joy-media/html-scene-runtime': pkg('./packages/html-scene-runtime/src/index.ts'),
      '@joy-media/media-core/observation': pkg('./packages/media-core/src/observation.ts'),
      '@joy-media/media-core': pkg('./packages/media-core/src/index.ts'),
      '@joy-media/audio-core/normalize': pkg('./packages/audio-core/src/normalization.ts'),
      '@joy-media/audio-core/analysis': pkg('./packages/audio-core/src/analysis.ts'),
      '@joy-media/audio-core/effects': pkg('./packages/audio-core/src/effects.ts'),
      '@joy-media/audio-core/offline': pkg('./packages/audio-core/src/offline.ts'),
      '@joy-media/audio-core': pkg('./packages/audio-core/src/index.ts'),
      '@joy-media/project-persistence/desktop': pkg(
        './packages/project-persistence/src/desktop.ts',
      ),
      '@joy-media/project-persistence/browser': pkg(
        './packages/project-persistence/src/browser.ts',
      ),
      '@joy-media/project-persistence/joy-media-home': pkg(
        './packages/project-persistence/src/joy-media-home.ts',
      ),
      '@joy-media/project-persistence/stock-providers': pkg(
        './packages/project-persistence/src/stock-providers.ts',
      ),
      '@joy-media/project-persistence/stock-errors': pkg(
        './packages/project-persistence/src/stock-errors.ts',
      ),
      '@joy-media/project-persistence': pkg('./packages/project-persistence/src/index.ts'),
      '@joy-media/joy-agent-engine/node': pkg('./packages/joy-agent-engine/src/process-tree.ts'),
      '@joy-media/joy-agent-engine/parts': pkg('./packages/joy-agent-engine/src/parts.ts'),
      '@joy-media/joy-agent-engine/desktop-stream': pkg(
        './packages/joy-agent-engine/src/desktop-stream.ts',
      ),
      '@joy-media/joy-agent-engine': pkg('./packages/joy-agent-engine/src/index.ts'),
      '@joy-media/cli': pkg('./apps/cli/src/index.ts'),
      '@joy-media/export-core': pkg('./packages/export-core/src/index.ts'),
      '@joy-media/test-control-plane': pkg('./packages/test-control-plane/src/index.ts'),
      '@joy-media/property-system': pkg('./packages/property-system/src/index.ts'),
      '@joy-media/timeline-engine': pkg('./packages/timeline-engine/src/index.ts'),
      '@joy-media/provider-sdk': pkg('./packages/provider-sdk/src/index.ts'),
      '@joy-media/provider-oauth/chatgpt.js': pkg('./packages/provider-oauth/src/chatgpt.ts'),
      '@joy-media/provider-oauth/kimi.js': pkg('./packages/provider-oauth/src/kimi.ts'),
      '@joy-media/provider-oauth/xai.js': pkg('./packages/provider-oauth/src/xai.ts'),
      '@joy-media/provider-oauth/errors.js': pkg('./packages/provider-oauth/src/errors.ts'),
      '@joy-media/provider-oauth/http.js': pkg('./packages/provider-oauth/src/http.ts'),
      '@joy-media/provider-oauth/pkce.js': pkg('./packages/provider-oauth/src/pkce.ts'),
      '@joy-media/provider-oauth/loopback.js': pkg('./packages/provider-oauth/src/loopback.ts'),
      '@joy-media/provider-oauth': pkg('./packages/provider-oauth/src/index.ts'),
      '@joy-media/adapter-comfyui': pkg('./packages/adapter-comfyui/src/index.ts'),
      '@joy-media/adapter-noise-removal': pkg('./packages/adapter-noise-removal/src/index.ts'),
      '@joy-media/adapter-voice-isolation': pkg('./packages/adapter-voice-isolation/src/index.ts'),
      '@joy-media/adapter-tts': pkg('./packages/adapter-tts/src/index.ts'),
      '@joy-media/agent-tools': pkg('./packages/agent-tools/src/index.ts'),
      '@joy-media/camera-core': pkg('./packages/camera-core/src/index.ts'),
      '@joy-media/captions-core': pkg('./packages/captions-core/src/index.ts'),
      '@joy-media/collaboration-core': pkg('./packages/collaboration-core/src/index.ts'),
      '@joy-media/expression-core': pkg('./packages/expression-core/src/index.ts'),
      '@joy-media/archive': pkg('./tooling/archive/src/index.ts'),
      '@joy-media/golden-render': pkg('./tooling/golden-render/src/index.ts'),
      '@joy-media/job-protocol': pkg('./packages/job-protocol/src/index.ts'),
      '@joy-media/motion-core': pkg('./packages/motion-core/src/index.ts'),
      '@joy-media/playback-engine': pkg('./packages/playback-engine/src/index.ts'),
      '@joy-media/plugin-sdk/browser': pkg('./packages/plugin-sdk/src/browser.ts'),
      '@joy-media/plugin-sdk': pkg('./packages/plugin-sdk/src/index.ts'),
      '@joy-media/visual-object-renderer': pkg('./packages/visual-object-renderer/src/index.ts'),
      '@joy-media/visual-effects/blur-contract': pkg(
        './packages/visual-effects/src/blur-contract.ts',
      ),
      '@joy-media/visual-effects/pixi': pkg(
        './packages/visual-effects/src/factories/pixi/BrightnessContrastFilter.ts',
      ),
      '@joy-media/visual-effects': pkg('./packages/visual-effects/src/index.ts'),
      '@joy-media/workflow-engine': pkg('./packages/workflow-engine/src/index.ts'),
      '@joy-media/worker/media-qc': pkg('./apps/worker/src/media-qc.ts'),
      '@joy-media/worker/speech-status': pkg('./apps/worker/src/speech-status.ts'),
      '@joy-media/worker/speech-dispatch': pkg('./apps/worker/src/speech-dispatch.ts'),
      '@joy-media/worker/scene-reconstruction': pkg(
        './apps/worker/src/scene-reconstruction-runner.ts',
      ),
      '@joy-media/worker/runtime': pkg('./apps/worker/src/runtime.ts'),
      '@joy-media/worker/png-rgba': pkg('./apps/worker/src/png-rgba.ts'),
      '@joy-media/worker': pkg('./apps/worker/src/index.ts'),
      '@joy-media/adapter-openrouter': pkg('./packages/adapter-openrouter/src/index.ts'),
    },
  },
  test: {
    // CLI subprocesses, Chromium captures, and Windows DPAPI compete for the same laptop resources.
    maxWorkers: 4,
    // The CLI e2e suites spawn real processes on Windows, so they need more than the 5 s default.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: [
      '{apps,packages,tooling}/**/src/**/*.test.{ts,tsx}',
      'tests/e2e/helpers/browser-console-audit.unit.ts',
      'tests/native-exact-relink.test.ts',
    ],
    exclude: ['**/node_modules/**', '**/dist/**', '**/dist-types/**', '**/.git/**'],
    environment: 'node',
  },
});
