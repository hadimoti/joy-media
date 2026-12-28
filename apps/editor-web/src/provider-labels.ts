import { findRegistryProvider } from '@joy-media/provider-sdk';

/** The plain names the app shows for a provider. A saved profile is shown by one of these, never by its id. */
const LABELS: Readonly<Record<string, string>> = {
  chatgpt: 'ChatGPT',
  kimi: 'Kimi',
  xai: 'xAI',
  strata: 'Strata (Local)',
  'openai-compatible': 'Custom / Local',
  custom: 'Custom / Local',
};

const ACP_HARNESS_LABELS: Readonly<Record<string, string>> = {
  qwen: 'Qwen Code',
  grok: 'Grok Build',
  codex: 'Codex',
  claude: 'Claude Code',
  kilo: 'Kilo Code',
  opencode: 'OpenCode',
  dsh: 'DeepSeek Harness',
  agy: 'Google Antigravity',
  cursor: 'Cursor',
  gemini: 'Gemini CLI',
  hermes: 'Hermes Agent',
  vibe: 'Mistral Vibe',
  'kimi-cli': 'Kimi CLI',
  minimax: 'MiniMax Code',
  zcode: 'ZCode (GLM)',
};

/** The human display name of an ACP coding harness, never its raw CLI slug. */
export function acpHarnessLabel(agentId: string): string {
  const normalized = agentId.trim().toLowerCase();
  return ACP_HARNESS_LABELS[normalized] ?? providerLabel(normalized);
}

/** The short name of a provider, such as "ChatGPT". */
export function providerLabel(provider: string): string {
  return (
    LABELS[provider] ??
    findRegistryProvider(provider)?.label ??
    ACP_HARNESS_LABELS[provider] ??
    provider
  );
}

/** The name a saved profile is shown under: its own name, or the name of its provider. Never its id. */
export function profileLabel(profile: {
  readonly name?: string | undefined;
  readonly provider: string;
}): string {
  const name = profile.name?.trim() ?? '';
  return name === '' ? providerLabel(profile.provider) : name;
}
