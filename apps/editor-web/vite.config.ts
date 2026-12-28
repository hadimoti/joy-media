import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { reservePreservedEditorOutput } from './preserve-editor-output.mjs';

/**
 * Aliases for workspace entry points vite cannot resolve on its own — either a
 * subpath export the bundler does not follow, or a source file consumed
 * directly.
 *
 * These used to be absolute `/opt/joy-media/repo/...` paths, which pinned the
 * build to the VPS checkout: `pnpm dev` and `pnpm build` failed in any other
 * clone. They resolve from this file now, so the editor builds anywhere.
 */
const pkg = (relative: string): string =>
  fileURLToPath(new URL(`../../packages/${relative}`, import.meta.url));

// Dockview imports react-dom as an undeclared optional peer. pnpm's strict
// linker therefore does not place it beside Dockview's package, even though
// the editor declares react-dom directly. Resolve it from this app's manifest
// so clean Windows and Linux installs produce the same deterministic bundle.
const editorDependency = (name: string): string =>
  fileURLToPath(new URL(`./node_modules/${name}`, import.meta.url));

const CHUNK_BUDGET_KIB = 640;

function editorChunk(id: string): string | undefined {
  const moduleId = id.replaceAll('\\', '/');
  if (moduleId.includes('/node_modules/three/examples/')) return 'three-addons';
  if (moduleId.includes('/node_modules/three/')) return 'three-core';
  if (moduleId.includes('/node_modules/react') || moduleId.includes('/node_modules/scheduler/')) {
    return 'react';
  }
  if (
    moduleId.includes('/node_modules/dockview/') ||
    moduleId.endsWith('/apps/editor-web/src/WorkspaceDock.tsx')
  )
    return 'dockview';
  if (moduleId.includes('/node_modules/zod/')) return 'joy-agent-parts';
  if (
    moduleId.includes('/node_modules/pixi.js/') ||
    moduleId.includes('/node_modules/earcut/') ||
    moduleId.includes('/node_modules/eventemitter3/')
  ) {
    return 'pixi';
  }

  // The timeline is a self-contained Dockview panel with its own interaction
  // and editing-command surface. Keeping it independently cacheable avoids
  // making every editor-shell release invalidate the main entry chunk.
  if (
    moduleId.includes('/apps/editor-web/src/TimelinePanel') ||
    /\/apps\/editor-web\/src\/(TimelineRuler\.(?:tsx|css)|TimelineCanvas\.tsx|timeline-ruler-scale\.ts)(?:\?|$)/.test(
      moduleId,
    )
  )
    return 'joy-timeline';
  // The shell and lazy overlay share presence state and geometry. Keep this
  // dependency one-way so the registry never pulls panel code into the entry.
  if (
    /\/apps\/editor-web\/src\/(agent-presence(-flight)?|agent-surface-specs|timeline-surface-anchors)\.ts$/.test(
      moduleId,
    ) ||
    moduleId.endsWith('/apps/editor-web/src/joy-agent/run-events.ts')
  )
    return 'joy-presence';
  // Keep the worker bridge and shared geometry independent of panel modules
  // that consume Monitor utilities (Color, Audio and Inspector).
  if (
    /\/apps\/editor-web\/src\/(monitor\/MonitorAgentStage|joy-agent\/acp-monitor-stage-model)\.[jt]sx?$/.test(
      moduleId,
    ) ||
    moduleId.endsWith('/apps/editor-web/src/monitor/MonitorAgentStage.css')
  )
    return 'joy-monitor-stage';
  if (
    /\/apps\/editor-web\/src\/monitor\/(monitor-pixi-[^/]+|monitor-transform-maths|monitor-view-state)\.ts$/.test(
      moduleId,
    )
  )
    return 'joy-monitor';
  if (moduleId.endsWith('/apps/editor-web/src/playback-operation.ts')) return 'joy-monitor';
  // Recovery imports panel code. The timeline's resolver must stay independent.
  if (moduleId.endsWith('/apps/editor-web/src/missing-media-host.ts')) return 'joy-media-recovery';
  if (moduleId.endsWith('/apps/editor-web/src/project-media-resolver.ts'))
    return 'joy-media-resolver';
  // Font readiness and icon-assets are pure static leaves; keep them out of panel chunks to prevent circular chunk TDZ.
  if (moduleId.endsWith('/apps/editor-web/src/font-readiness.ts')) return 'joy-font-readiness';
  // These shell helpers import no panels or shell code. Destination routing
  // depends only on static feature/workspace data; its DOM checks are deferred.
  // Keep that data in the same chunk even when Timeline imports workspace first.
  // The focus owner installs listeners only when main.tsx calls it.
  if (
    moduleId.endsWith('/apps/editor-web/src/icon-assets.ts') ||
    moduleId.endsWith('/apps/editor-web/src/focus-modality.ts') ||
    moduleId.endsWith('/apps/editor-web/src/overlay-scrollbars.ts') ||
    moduleId.endsWith('/apps/editor-web/src/destination-routing.ts') ||
    moduleId.endsWith('/apps/editor-web/src/feature-architecture.ts') ||
    moduleId.endsWith('/apps/editor-web/src/workspace.ts') ||
    moduleId.endsWith('/apps/editor-web/src/custom-endpoint-acknowledgement.ts')
  )
    return 'joy-platform';

  // The observation bridge and its static dependencies are used by the shell
  // without importing it back. Keep them eager in a separate chunk.
  if (moduleId.endsWith('/apps/editor-web/src/joy-agent/observation-tool-adapter.ts')) {
    return 'joy-observation';
  }

  // Export history and receipt validation are used by the shell but have no
  // runtime dependency back to it; keep them together in a small chunk.
  if (/\/apps\/editor-web\/src\/export-(history|final-verification)\.ts$/.test(moduleId)) {
    return 'joy-export-history';
  }
  // Project head client, lifecycle, paired-title client, and saved-project font
  // loaders are pure persistence/platform leaves with no React or panel deps;
  // keep them out of the entry chunk to protect the 640 KiB budget.
  if (
    /\/apps\/editor-web\/src\/(project-head-(client|lifecycle)|paired-title-client|saved-project-fonts|folder-project-font|project-font-registration)\.ts$/.test(
      moduleId,
    )
  ) {
    return 'joy-project-head';
  }
  if (
    moduleId.endsWith('/apps/editor-web/src/icons.tsx') ||
    moduleId.endsWith('/apps/editor-web/src/AppDialogs.tsx') ||
    moduleId.endsWith('/apps/editor-web/src/components/AccessibleSelect.tsx') ||
    moduleId.endsWith('/apps/editor-web/src/SlidingTabFrame.tsx') ||
    moduleId.endsWith('/apps/editor-web/src/local-runtime-registry.ts') ||
    moduleId.endsWith('/apps/editor-web/src/settings-routes.ts') ||
    moduleId.endsWith('/apps/editor-web/src/settings-labels.ts') ||
    moduleId.endsWith('/apps/editor-web/src/provider-labels.ts')
  ) {
    return 'joy-ui-primitives';
  }
  if (moduleId.endsWith('/apps/editor-web/src/ExportDialog.tsx')) {
    return 'joy-export-dialog';
  }
  // Keep settings, sign-in, runtime, and local generation dialogs out of the
  // main entry chunk so editor-*.js stays comfortably below the 640 KiB cap.
  if (
    /\/apps\/editor-web\/src\/(?:settings\/)?(?:UnifiedSettingsDialog|JoyAgentSettingsDialog|LocalBridgesSection|LocalRuntimesSection|PersonalGenerationStudio|PersonalProviderAccountPanel|ProviderSignInPanel(?:\.hub)?|AgentSlotsSection|GenerationApprovalDialog)\.(?:[jt]sx?|css)(?:\?|$)/.test(
      moduleId,
    )
  ) {
    return 'joy-settings';
  }
  if (
    /\/apps\/editor-web\/src\/(preview-video-decoder-pool|preview-media-seek|preview-video-sync)\.ts$/.test(
      moduleId,
    )
  ) {
    return 'joy-preview-media';
  }

  // Keep the large Dockview panel implementations out of the application
  // bootstrap. They are still eagerly available to the shell, but their code
  // is fetched as one independently cacheable panel bundle instead of pushing
  // the entry chunk over the release budget whenever a panel grows.
  // Joy Code grew past the shared budget on its own (T-B06, T-B07, T-C05), so it has its own chunk.
  if (moduleId.endsWith('/apps/editor-web/src/workspace-layout-migration.ts')) {
    return 'joy-workspace-migration';
  }
  if (
    moduleId.includes('/apps/editor-web/src/joy-agent/ui/') ||
    moduleId.endsWith('/apps/editor-web/src/joy-agent/public-parts-view.tsx') ||
    moduleId.endsWith('/apps/editor-web/src/joy-agent/session-history-store.ts') ||
    moduleId.endsWith('/apps/editor-web/src/joy-agent/attachment-intake.ts')
  ) {
    return 'joy-agent-ui';
  }
  // Shared non-UI agent/compiler/staging leaves keep joy-agent-session,
  // joy-panels-agent, and joy-agent-looks acyclic (no Rollup circular chunks).
  if (
    /\/apps\/editor-web\/src\/(?:agent-policy-settings|joy-code-compound-runner|joy-code-compound-compiler|joy-code-timeline-compiler)\.ts$/.test(
      moduleId,
    ) ||
    /\/apps\/editor-web\/src\/joy-agent\/(?:prepared-change-store|prepared-apply-outcome|tool-bridge|look-tool-bridge|bounded-tool-loop|host-rpc|context-snapshot|resume-context|scene-facts|conversation-entity-references|observation-transfer-port-protocol)\.ts$/.test(
      moduleId,
    )
  ) {
    return 'joy-agent-core';
  }
  if (/\/apps\/editor-web\/src\/joy-agent\/(look-|living-look-)/.test(moduleId)) {
    return 'joy-agent-looks';
  }
  if (
    /\/apps\/editor-web\/src\/joy-agent\/(turn-lease|session-coordinator|conversation-turn|channel-bridge|live-head-refresh|engine-client)\.ts$/.test(
      moduleId,
    )
  ) {
    return 'joy-agent-session';
  }
  if (moduleId.includes('/apps/editor-web/src/AgentPanel')) return 'joy-panels-agent';
  if (moduleId.includes('/apps/editor-web/src/WorkflowsPanel')) return 'joy-panels-workflows';
  if (
    moduleId.includes('/apps/editor-web/src/PluginsPanel') ||
    moduleId.endsWith('/apps/editor-web/src/plugin-host.ts')
  )
    return 'joy-panels-plugins';
  if (
    [
      'InspectorPanel',
      'AssetLibraryPanel',
      'AudioPanel',
      'MotionPanel',
      'EffectsPanel',
      'TransitionsPanel',
    ].some((panel) => moduleId.includes(`/apps/editor-web/src/${panel}`)) ||
    moduleId.endsWith('/apps/editor-web/src/owned-library-import.ts')
  )
    return 'joy-panels-core';
  if (
    [
      'JobsPanel',
      'CaptionsPanel',
      'DualLensPanel',
      'MaskInspector',
      'TextPanel',
      'ProjectLibrary',
      'StoryboardEditor',
      'Scene3DPanel',
      'CameraPanel',
      'TemplatesPanel',
    ].some((panel) => moduleId.includes(`/apps/editor-web/src/${panel}`))
  )
    return 'joy-panels-media';

  const packageMatch = moduleId.match(/\/packages\/([^/]+)\//);
  const packageName = packageMatch?.[1];
  if (packageName === undefined) return undefined;
  // The software effects and metadata are used before a project opens.
  // Keep the browser renderer and its filters out of that shared chunk.
  if (
    (packageName === 'renderer-pixi' &&
      /\/(browser|creative-effects|effects-pixi|gl-transition-filter|pixi-text-direction)\.[jt]s$/.test(
        moduleId,
      )) ||
    (packageName === 'visual-effects' && moduleId.includes('/factories/pixi/'))
  )
    return 'joy-pixi-runtime';
  // This shared leaf calls timeline commands. Keep it with editing so the
  // platform/schema chunk does not acquire a cycle back into command code.
  if (
    packageName === 'project-persistence' &&
    /\/project-command-projection\.[cm]?[jt]s(?:\?|$)/.test(moduleId)
  )
    return 'joy-editing';
  // Render IR is consumed by both playback/editing and the renderers. Keeping
  // it in the renderer chunk creates a rendering -> editing -> rendering
  // Rollup cycle once visual-object-renderer imports the evaluator.
  if (packageName === 'render-ir') return 'joy-render-contract';
  if (
    [
      'renderer-headless',
      'renderer-pixi',
      'transition-shaders',
      'visual-effects',
      'visual-object-renderer',
    ].includes(packageName)
  ) {
    return 'joy-rendering';
  }
  if (
    [
      'audio-core',
      'camera-core',
      'captions-core',
      'commands',
      'evaluator',
      'motion-core',
      'playback-engine',
      'property-system',
      'timeline-engine',
    ].includes(packageName)
  ) {
    return 'joy-editing';
  }
  if (packageName === 'html-scene-runtime') return 'joy-scenes';
  if (
    moduleId.includes('/packages/joy-agent-engine/') &&
    /\/(parts|contracts)\.[cm]?[jt]s(?:\?|$)/.test(moduleId)
  ) {
    return 'joy-agent-parts';
  }
  if (packageName === 'joy-agent-engine') return 'joy-agent-runtime';
  if (packageName === 'agent-tools' || packageName === 'workflow-engine') {
    return 'joy-automation';
  }
  return 'joy-platform';
}

function bundlePolicy(): Plugin {
  return {
    name: 'joy-bundle-policy',
    generateBundle: {
      // Vite rewrites preload dependencies in its own generateBundle hook,
      // after renderChunk minification. Check the finished code after it.
      order: 'post',
      handler(_options, bundle) {
        const editor = Object.values(bundle).find(
          (output) => output.type === 'chunk' && output.isEntry && output.name === 'editor',
        );
        if (editor?.type === 'chunk') {
          const seen = new Set<string>();
          const pending = [editor.fileName];
          for (const file of pending) {
            if (seen.has(file)) continue;
            seen.add(file);
            const chunk = bundle[file];
            if (chunk?.type !== 'chunk') continue;
            if (
              chunk.moduleIds.some((id) =>
                id.replaceAll('\\', '/').includes('/node_modules/pixi.js/'),
              )
            )
              this.error(`Editor startup eagerly imports Pixi through ${file}`);
            pending.push(...chunk.imports);
          }
        }
        const oversized: string[] = [];
        for (const output of Object.values(bundle)) {
          if (output.type !== 'chunk') continue;
          const outputBytes = Buffer.byteLength(output.code);
          if (outputBytes > CHUNK_BUDGET_KIB * 1024) {
            oversized.push(
              `${output.fileName} (${outputBytes} bytes, ${(outputBytes / 1024).toFixed(1)} KiB)`,
            );
          }
          if (process.env.JOY_BUNDLE_ANALYZE !== '1') continue;
          const modules = Object.entries(output.modules)
            .map(([id, details]) => ({ id, bytes: details.renderedLength }))
            .sort((left, right) => right.bytes - left.bytes)
            .slice(0, 15);
          this.info(
            `${output.fileName} (${outputBytes} bytes)\n${modules
              .map(({ id, bytes }) => `  ${bytes.toString().padStart(8)} ${id}`)
              .join('\n')}`,
          );
        }
        if (oversized.length > 0) {
          this.error(
            `Editor chunks exceed the ${CHUNK_BUDGET_KIB} KiB budget:\n${oversized
              .map((chunk) => `  - ${chunk}`)
              .join('\n')}`,
          );
        }
      },
    },
  };
}

const apiProxy = {
  '/api': {
    target: process.env.JOY_MEDIA_E2E_API_URL ?? 'http://127.0.0.1:4174',
    rewrite: (path: string) => path.replace(/^\/api/, ''),
  },
};

const preserveBuildOutputs = process.env.JOY_MEDIA_PRESERVE_BUILD_OUTPUTS === '1';

function preserveEditorOutput(): Plugin {
  return {
    name: 'joy-preserve-editor-output',
    apply: 'build',
    configResolved(config) {
      if (preserveBuildOutputs) reservePreservedEditorOutput(config);
    },
  };
}

export default defineConfig({
  plugins: [react(), bundlePolicy(), preserveEditorOutput()],
  worker: {
    format: 'es',
    plugins: () => [bundlePolicy()],
    rollupOptions: { output: { manualChunks: editorChunk } },
  },
  server: { proxy: apiProxy },
  // `vite preview` serves the production `dist/` for the prod-build smoke lane;
  // it needs the same `/api` proxy the dev server has so the shipped bundle can
  // talk to the isolated e2e API server.
  preview: { proxy: apiProxy },
  resolve: {
    alias: {
      'react-dom': editorDependency('react-dom'),
      '@joy-media/workflow-engine': pkg('workflow-engine/dist/index.js'),
      '@joy-media/plugin-sdk/browser': pkg('plugin-sdk/dist/browser.js'),
      '@joy-media/plugin-sdk': pkg('plugin-sdk/dist/index.js'),
      '@joy-media/audio-core/normalize': pkg('audio-core/dist/normalization.js'),
      '@joy-media/audio-core/analysis': pkg('audio-core/dist/analysis.js'),
      '@joy-media/audio-core/effects': pkg('audio-core/dist/effects.js'),
      '@joy-media/html-scene-runtime/browser': pkg('html-scene-runtime/src/browser-preview.ts'),
      '@joy-media/html-scene-runtime/first-party': pkg('html-scene-runtime/src/first-party.ts'),
      '@joy-media/media-core/observation': pkg('media-core/src/observation.ts'),
    },
  },
  build: {
    ...(preserveBuildOutputs ? { emptyOutDir: false } : {}),
    chunkSizeWarningLimit: CHUNK_BUDGET_KIB,
    rollupOptions: {
      input: {
        editor: fileURLToPath(new URL('./index.html', import.meta.url)),
        headlessRender: fileURLToPath(new URL('./headless-render.html', import.meta.url)),
      },
      output: {
        /**
         * Split stable vendor modules into separately-cached chunks (JOY-009):
         * the app shipped as one ~2.4 MB `index` bundle. Separating React,
         * dockview, and three.js means an app-only release reuses the cached
         * vendor files and the 3D viewer's heavy three.js payload only loads
         * when that panel mounts. Build-only; no runtime coupling introduced.
         */
        manualChunks: editorChunk,
      },
    },
  },
});
