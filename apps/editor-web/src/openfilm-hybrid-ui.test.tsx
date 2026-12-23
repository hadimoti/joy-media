import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { pointedContextStore } from './joy-agent/pointed-context-store.js';
import { PointedContextPills } from './joy-agent/ui/PointedContextPills.js';
import { AcpHarnessesAccordion, sortAcpAgents } from './joy-agent/ui/AcpHarnessesAccordion.js';
import { SceneOverridesSection } from './inspector/SceneOverridesSection.js';
import { resolveProviderLogoKind } from './joy-agent/ui/ProviderLogo.js';
import { ExtensionsCatalogModal } from './ExtensionsCatalogModal.js';
import { createEditorPluginHost } from './plugin-host.js';

describe('Post-v1.1.6 OpenFilm hybrid UI surfaces', () => {
  it('manages Point-to-Agent refs, ordinal renumbering, and pill rendering', () => {
    pointedContextStore.clear();
    pointedContextStore.addMonitorBox({
      compositionId: 'root',
      timeUs: 4_120_000,
      box: { x: 0.1, y: 0.2, w: 0.3, h: 0.25 },
      stageWidth: 1920,
      stageHeight: 1080,
      hitClipId: 'clip-1',
    });
    pointedContextStore.addClipRef({
      clipId: 'clip-2',
      trackId: 'V1',
      startUs: 1_000_000,
      durationUs: 5_000_000,
    });
    expect(pointedContextStore.getSnapshot().refs.map((r) => r.ordinal)).toEqual([1, 2]);

    const markup = renderToStaticMarkup(
      <PointedContextPills refs={pointedContextStore.getSnapshot().refs} hoveredOrdinal={1} />,
    );
    expect(markup).toContain('[1]');
    expect(markup).toContain('[2]');
    expect(markup).toContain('Frame @ 00:04.12');

    pointedContextStore.removeOrdinal(1);
    expect(pointedContextStore.getSnapshot().refs.map((r) => r.ordinal)).toEqual([1]);
    pointedContextStore.clear();
  });

  it('renders AcpHarnessesAccordion closed by default without desktop bridge errors', () => {
    const markup = renderToStaticMarkup(<AcpHarnessesAccordion />);
    expect(markup).toContain('Local Coding Harnesses (ACP)');
    expect(markup).toContain('aria-expanded="false"');
    expect(resolveProviderLogoKind('codex')).toBe('openai');
    expect(resolveProviderLogoKind('acp-harness', 'claude-code')).toBe('claude');
    expect(resolveProviderLogoKind('qwen')).toBe('qwen');
    expect(resolveProviderLogoKind('kilo')).toBe('kilo');
    expect(resolveProviderLogoKind('cursor')).toBe('cursor');
    expect(resolveProviderLogoKind('hermes')).toBe('hermes');
    expect(resolveProviderLogoKind('mistral-vibe')).toBe('mistral-vibe');
    expect(resolveProviderLogoKind('zcode')).toBe('zcode');
    expect(resolveProviderLogoKind('opencode')).toBe('opencode');
    expect(resolveProviderLogoKind('autodev')).toBe('autodev');
    expect(resolveProviderLogoKind('crush')).toBe('crush');
  });

  it('sorts ACP harnesses with active first, then ready, then installed, then unavailable', () => {
    const sorted = sortAcpAgents(
      [
        { id: 'grok', name: 'Grok', summary: '', installed: false, authReady: false },
        { id: 'gemini', name: 'Gemini', summary: '', installed: true, authReady: false },
        { id: 'qwen', name: 'Qwen', summary: '', installed: true, authReady: true },
        { id: 'codex', name: 'Codex', summary: '', installed: true, authReady: true },
      ],
      'gemini',
      false,
    );
    expect(sorted.map((item) => item.id)).toEqual(['gemini', 'qwen', 'codex', 'grok']);
  });

  it('renders SceneOverridesSection closed by default with override count', () => {
    const markup = renderToStaticMarkup(
      <SceneOverridesSection
        sceneId="hero-scene"
        overrides={[{ at: '.hero-title', translatePx: [12, -8], text: 'سلام دنیا' }]}
        orphanedSelectors={['.hero-title']}
        onChange={() => undefined}
      />,
    );
    expect(markup).toContain('Scene Overrides (1)');
    expect(markup).toContain('aria-expanded="false"');
  });

  it('renders ExtensionsCatalogModal and respects Safe Mode in getEnabledSkillCatalogue', () => {
    const map = new Map<string, string>();
    const store = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
      removeItem: (key: string) => {
        map.delete(key);
      },
    };
    const host = createEditorPluginHost(store);
    const modalMarkup = renderToStaticMarkup(
      <ExtensionsCatalogModal
        open={true}
        pluginHost={host}
        onClose={() => undefined}
        onChange={() => undefined}
      />,
    );
    expect(modalMarkup).toContain('Extensions &amp; Agent Skills');
    expect(modalMarkup).toContain('Kinetic Typography RTL');

    host.setSafeMode(true);
    const safeCatalogue = host.getEnabledSkillCatalogue();
    expect(safeCatalogue.skills).toEqual([]);
    expect(safeCatalogue.agentAboutLines).toEqual([]);
  });
});
