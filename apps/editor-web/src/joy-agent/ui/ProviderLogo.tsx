/**
 * Brand AI provider & local ACP harness logo system for JOY Code & JOY Agent Settings (`6C-03`).
 * - Renders local brand marks (`/assets/ai-icons/*.svg` and `/assets/ai-icons/*.png`) for
 *   all built-in AI providers and local ACP coding harnesses under strict offline CSP.
 * - Falls back to a crisp monochrome `currentColor` SVG mark for custom/unrecognized endpoints.
 */

export type ProviderLogoKind =
  | 'openai'
  | 'claude'
  | 'gemini'
  | 'antigravity'
  | 'deepseek'
  | 'xai'
  | 'kimi'
  | 'kling'
  | 'minimax'
  | 'openrouter'
  | 'runway'
  | 'amp'
  | 'augment'
  | 'autodev'
  | 'cline'
  | 'codebuddy'
  | 'copilot'
  | 'crush'
  | 'cursor'
  | 'devin'
  | 'doubao'
  | 'factory-droid'
  | 'gitlab-duo'
  | 'goose'
  | 'hermes'
  | 'junie'
  | 'kilo'
  | 'kiro'
  | 'mimo'
  | 'mistral-vibe'
  | 'muse'
  | 'opencode'
  | 'pi'
  | 'qoder'
  | 'qwen'
  | 'roo'
  | 'strata'
  | 'trae'
  | 'vtcode'
  | 'wangp'
  | 'zcode'
  | 'joy-custom';

const PROVIDER_LOGO_ASSETS: Partial<Record<ProviderLogoKind, string>> = {
  openai: '/assets/ai-icons/openai.png',
  claude: '/assets/ai-icons/claude.png',
  gemini: '/assets/ai-icons/gemini.png',
  antigravity: '/assets/ai-icons/antigravity.svg',
  deepseek: '/assets/ai-icons/deepseek.svg',
  kimi: '/assets/ai-icons/kimi.png',
  kling: '/assets/ai-icons/kling.png',
  minimax: '/assets/ai-icons/minimax.png',
  openrouter: '/assets/ai-icons/openrouter.png',
  runway: '/assets/ai-icons/runway.png',
  xai: '/assets/ai-icons/xai.png',
  amp: '/assets/ai-icons/amp.svg',
  augment: '/assets/ai-icons/augment.svg',
  autodev: '/assets/ai-icons/autodev.png',
  cline: '/assets/ai-icons/cline.svg',
  codebuddy: '/assets/ai-icons/codebuddy.svg',
  copilot: '/assets/ai-icons/copilot.svg',
  crush: '/assets/ai-icons/crush.png',
  cursor: '/assets/ai-icons/cursor.svg',
  devin: '/assets/ai-icons/devin.svg',
  doubao: '/assets/ai-icons/doubao.svg',
  'factory-droid': '/assets/ai-icons/factory-droid.svg',
  'gitlab-duo': '/assets/ai-icons/gitlab-duo.svg',
  goose: '/assets/ai-icons/goose.svg',
  hermes: '/assets/ai-icons/hermes.svg',
  junie: '/assets/ai-icons/junie.svg',
  kilo: '/assets/ai-icons/kilo.svg',
  kiro: '/assets/ai-icons/kiro.svg',
  mimo: '/assets/ai-icons/mimo.svg',
  'mistral-vibe': '/assets/ai-icons/mistral-vibe.svg',
  muse: '/assets/ai-icons/muse.svg',
  opencode: '/assets/ai-icons/opencode.svg',
  pi: '/assets/ai-icons/pi.svg',
  qoder: '/assets/ai-icons/qoder.svg',
  qwen: '/assets/ai-icons/qwen.svg',
  roo: '/assets/ai-icons/roo.svg',
  strata: '/assets/ai-icons/strata.svg',
  trae: '/assets/ai-icons/trae.svg',
  vtcode: '/assets/ai-icons/vtcode.svg',
  wangp: '/assets/ai-icons/wangp.svg',
  zcode: '/assets/ai-icons/zcode.svg',
};

function resolveDirectKind(raw: string): ProviderLogoKind | undefined {
  const id = raw.trim().toLowerCase();
  if (!id) return undefined;
  if (id === 'chatgpt' || id === 'openai' || id === 'codex') return 'openai';
  if (id === 'claude' || id === 'anthropic') return 'claude';
  if (id === 'antigravity' || id === 'agy' || id === 'google-antigravity') return 'antigravity';
  if (id === 'gemini' || id === 'google') return 'gemini';
  if (id === 'deepseek' || id === 'dsh') return 'deepseek';
  if (id === 'xai' || id === 'grok') return 'xai';
  if (id === 'kimi' || id === 'kimi-code' || id === 'moonshot') return 'kimi';
  if (id === 'kling') return 'kling';
  if (id === 'minimax' || id === 'mcode') return 'minimax';
  if (id === 'runway') return 'runway';
  if (id === 'amp') return 'amp';
  if (id === 'augment' || id === 'auggie') return 'augment';
  if (id === 'autodev') return 'autodev';
  if (id === 'cline') return 'cline';
  if (id === 'codebuddy') return 'codebuddy';
  if (id === 'copilot' || id === 'github-copilot') return 'copilot';
  if (id === 'crush') return 'crush';
  if (id === 'cursor' || id === 'cursor-agent') return 'cursor';
  if (id === 'devin') return 'devin';
  if (id === 'doubao') return 'doubao';
  if (id === 'factory-droid' || id === 'droid') return 'factory-droid';
  if (id === 'gitlab-duo' || id === 'gitlab') return 'gitlab-duo';
  if (id === 'goose') return 'goose';
  if (id === 'hermes') return 'hermes';
  if (id === 'junie') return 'junie';
  if (id === 'kilo' || id === 'kilocode') return 'kilo';
  if (id === 'kiro') return 'kiro';
  if (id === 'mimo' || id === 'xiaomimimo') return 'mimo';
  if (id === 'mistral-vibe' || id === 'mistral' || id === 'vibe') return 'mistral-vibe';
  if (id === 'muse') return 'muse';
  if (id === 'opencode') return 'opencode';
  if (id === 'pi') return 'pi';
  if (id === 'qoder') return 'qoder';
  if (id === 'qwen' || id === 'qwen-code' || id === 'dashscope') return 'qwen';
  if (id === 'roo' || id === 'roocode') return 'roo';
  if (id === 'strata' || id === 'strata-local') return 'strata';
  if (id === 'trae') return 'trae';
  if (id === 'vtcode') return 'vtcode';
  if (id === 'wangp') return 'wangp';
  if (id === 'zcode' || id === 'zai' || id === 'zhipu' || id === 'glm') return 'zcode';
  return undefined;
}

export function resolveProviderLogoKind(
  providerId?: string | null,
  modelId?: string | null,
): ProviderLogoKind {
  const id = (providerId ?? '').trim().toLowerCase();
  if (id === 'acp-harness') {
    const sub = (modelId ?? '').trim().toLowerCase();
    const direct = resolveDirectKind(sub);
    if (direct !== undefined) return direct;
    if (sub.includes('claude')) return 'claude';
    if (sub.includes('codex') || sub.includes('openai')) return 'openai';
    if (sub.includes('antigravity') || sub.includes('agy')) return 'antigravity';
    if (sub.includes('gemini')) return 'gemini';
    if (sub.includes('kimi')) return 'kimi';
    if (sub.includes('deepseek')) return 'deepseek';
    if (sub.includes('xai') || sub.includes('grok')) return 'xai';
    if (sub.includes('kilo')) return 'kilo';
    if (sub.includes('cursor')) return 'cursor';
    if (sub.includes('hermes')) return 'hermes';
    if (sub.includes('vibe') || sub.includes('mistral')) return 'mistral-vibe';
    if (sub.includes('minimax')) return 'minimax';
    if (sub.includes('qwen')) return 'qwen';
    if (sub.includes('opencode')) return 'opencode';
    if (sub.includes('zcode')) return 'zcode';
    return 'joy-custom';
  }
  const direct = resolveDirectKind(id);
  if (direct !== undefined) return direct;
  if (id === 'openrouter') {
    const model = (modelId ?? '').trim().toLowerCase();
    if (model.startsWith('anthropic/')) return 'claude';
    if (model.startsWith('openai/')) return 'openai';
    if (model.startsWith('google/')) return 'gemini';
    if (model.startsWith('deepseek/')) return 'deepseek';
    if (model.startsWith('x-ai/')) return 'xai';
    if (model.startsWith('moonshotai/')) return 'kimi';
    if (model.startsWith('minimax/')) return 'minimax';
    if (model.startsWith('mistralai/')) return 'mistral-vibe';
    if (model.startsWith('z-ai/')) return 'zcode';
    return 'openrouter';
  }
  return 'joy-custom';
}

export interface ProviderLogoProps {
  readonly providerId?: string | null | undefined;
  readonly modelId?: string | null | undefined;
  readonly size?: number | undefined;
  readonly className?: string | undefined;
}

export function ProviderLogo({ providerId, modelId, size = 15, className }: ProviderLogoProps) {
  const kind = resolveProviderLogoKind(providerId, modelId);
  const assetSrc = PROVIDER_LOGO_ASSETS[kind];

  if (assetSrc !== undefined) {
    return (
      <img
        src={assetSrc}
        width={size}
        height={size}
        alt=""
        aria-hidden="true"
        draggable={false}
        className={className ? `joy-provider-logo-img ${className}` : 'joy-provider-logo-img'}
        data-provider-logo={kind}
        style={{
          width: `${size}px`,
          height: `${size}px`,
          objectFit: 'contain',
          borderRadius: '4px',
          flexShrink: 0,
          display: 'inline-block',
          verticalAlign: 'middle',
        }}
      />
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={className}
      data-provider-logo={kind}
      style={{ flexShrink: 0 }}
    >
      <g stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2.2" y="2.2" width="11.6" height="11.6" rx="2.6" />
        <path d="M9.6 5V9.3C9.6 10.5 8.7 11.3 7.5 11.3C6.6 11.3 5.9 10.8 5.6 10.1" />
      </g>
    </svg>
  );
}
