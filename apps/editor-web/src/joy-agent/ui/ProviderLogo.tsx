/**
 * Brand AI provider logo system for JOY Code & JOY Agent Settings (`6C-03`).
 * - Renders formatted 64x64 transparent PNG brand marks (`/assets/ai-icons/*.png`) for
 *   OpenAI/ChatGPT, Claude, Gemini, Kimi, Kling, MiniMax, OpenRouter, Runway, and xAI/Grok.
 * - Falls back to crisp monochrome `currentColor` SVGs for DeepSeek and
 *   custom/local (`joy-custom`) endpoints.
 */

export type ProviderLogoKind =
  | 'openai'
  | 'claude'
  | 'gemini'
  | 'deepseek'
  | 'xai'
  | 'kimi'
  | 'kling'
  | 'minimax'
  | 'openrouter'
  | 'runway'
  | 'joy-custom';

const PROVIDER_LOGO_ASSETS: Partial<Record<ProviderLogoKind, string>> = {
  openai: '/assets/ai-icons/openai.png',
  claude: '/assets/ai-icons/claude.png',
  gemini: '/assets/ai-icons/gemini.png',
  kimi: '/assets/ai-icons/kimi.png',
  kling: '/assets/ai-icons/kling.png',
  minimax: '/assets/ai-icons/minimax.png',
  openrouter: '/assets/ai-icons/openrouter.png',
  runway: '/assets/ai-icons/runway.png',
  xai: '/assets/ai-icons/xai.png',
};

export function resolveProviderLogoKind(
  providerId?: string | null,
  modelId?: string | null,
): ProviderLogoKind {
  const id = (providerId ?? '').trim().toLowerCase();
  if (id === 'acp-harness') {
    const sub = (modelId ?? '').trim().toLowerCase();
    if (sub.includes('claude')) return 'claude';
    if (sub.includes('codex') || sub.includes('openai')) return 'openai';
    if (sub.includes('gemini')) return 'gemini';
    if (sub.includes('kimi')) return 'kimi';
    if (sub.includes('deepseek')) return 'deepseek';
    if (sub.includes('xai') || sub.includes('grok')) return 'xai';
    return 'joy-custom';
  }
  if (id === 'chatgpt' || id === 'openai' || id === 'codex') return 'openai';
  if (id === 'claude' || id === 'anthropic') return 'claude';
  if (id === 'gemini' || id === 'google' || id === 'antigravity') return 'gemini';
  if (id === 'deepseek') return 'deepseek';
  if (id === 'xai' || id === 'grok') return 'xai';
  if (id === 'kimi' || id === 'moonshot') return 'kimi';
  if (id === 'kling') return 'kling';
  if (id === 'minimax') return 'minimax';
  if (id === 'runway') return 'runway';
  if (id === 'openrouter') {
    const model = (modelId ?? '').trim().toLowerCase();
    if (model.startsWith('anthropic/')) return 'claude';
    if (model.startsWith('openai/')) return 'openai';
    if (model.startsWith('google/')) return 'gemini';
    if (model.startsWith('deepseek/')) return 'deepseek';
    if (model.startsWith('x-ai/')) return 'xai';
    if (model.startsWith('moonshotai/')) return 'kimi';
    if (model.startsWith('minimax/')) return 'minimax';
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

export function ProviderLogo({
  providerId,
  modelId,
  size = 15,
  className,
}: ProviderLogoProps) {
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
      {kind === 'deepseek' && (
        <path
          d="M2.2 9.5C3.5 5.8 7.2 4.2 11.4 5.4C12.7 5.8 13.7 6.8 14 8C12.4 8.3 11.3 9.2 10.7 10.4C8.4 11.6 4.8 11.5 2.2 9.5Z"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinejoin="round"
        />
      )}
      {kind === 'xai' && (
        <path
          d="M3 13L13 3M4.2 3.2L8.2 7.4M11.8 12.8L8.8 9.6"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      )}
      {kind === 'joy-custom' && (
        <g stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2.2" y="2.2" width="11.6" height="11.6" rx="2.6" />
          <path d="M9.6 5V9.3C9.6 10.5 8.7 11.3 7.5 11.3C6.6 11.3 5.9 10.8 5.6 10.1" />
        </g>
      )}
    </svg>
  );
}
