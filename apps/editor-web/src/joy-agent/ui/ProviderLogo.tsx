/**
 * Complete monochrome `currentColor` SVG logo system for JOY Code (`6C-03`).
 * - Covers ChatGPT/OpenAI, Claude, Gemini, DeepSeek, xAI/Grok, Kimi, MiniMax, and OpenRouter.
 * - Custom, local, `openai-compatible`, and unknown endpoints display the monochrome JOY Media app mark.
 * - Zero third-party brand colors; zero raw transport names.
 */

export type ProviderLogoKind =
  | 'openai'
  | 'claude'
  | 'gemini'
  | 'deepseek'
  | 'xai'
  | 'kimi'
  | 'minimax'
  | 'openrouter'
  | 'joy-custom';

export function resolveProviderLogoKind(
  providerId?: string | null,
  modelId?: string | null,
): ProviderLogoKind {
  const id = (providerId ?? '').trim().toLowerCase();
  if (id === 'chatgpt' || id === 'openai') return 'openai';
  if (id === 'claude' || id === 'anthropic') return 'claude';
  if (id === 'gemini' || id === 'google') return 'gemini';
  if (id === 'deepseek') return 'deepseek';
  if (id === 'xai' || id === 'grok') return 'xai';
  if (id === 'kimi' || id === 'moonshot') return 'kimi';
  if (id === 'minimax') return 'minimax';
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
  size = 14,
  className,
}: ProviderLogoProps) {
  const kind = resolveProviderLogoKind(providerId, modelId);

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={className}
      data-provider-logo={kind}
    >
      {kind === 'openai' && (
        <g stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
          <path d="M8 2.2L12.6 4.9V10.1L8 12.8L3.4 10.1V4.9L8 2.2Z" />
          <circle cx="8" cy="7.5" r="2.1" />
        </g>
      )}
      {kind === 'claude' && (
        <path
          d="M8 1.5V14.5M1.5 8H14.5M3.4 3.4L12.6 12.6M12.6 3.4L3.4 12.6"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
        />
      )}
      {kind === 'gemini' && (
        <path
          d="M8 1.6C8.5 5.2 10.8 7.5 14.4 8C10.8 8.5 8.5 10.8 8 14.4C7.5 10.8 5.2 8.5 1.6 8C5.2 7.5 7.5 5.2 8 1.6Z"
          fill="currentColor"
        />
      )}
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
      {kind === 'kimi' && (
        <g stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
          <path d="M10.8 3.2A5.2 5.2 0 1 0 10.8 12.8A4.1 4.1 0 1 1 10.8 3.2Z" />
          <circle cx="11.5" cy="8" r="1.1" fill="currentColor" stroke="none" />
        </g>
      )}
      {kind === 'minimax' && (
        <path
          d="M2 11.5L4.5 4.8L8 10.2L11.5 4.8L14 11.5"
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      {kind === 'openrouter' && (
        <g stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.5 8H7.2L12.5 4M7.2 8L12.5 12" />
          <path d="M10.4 3.8H12.7V6.1M10.4 12.2H12.7V9.9" />
        </g>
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
