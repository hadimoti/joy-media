import type { AgentSlotSettings } from '@joy-media/provider-sdk';

/**
 * The effort level of an agent slot: maps each level to sampling defaults AND real `reasoningEffort`
 * so the chosen effort reaches the provider adapter wire fields (6A-08). "auto" stores none, so the
 * provider's own defaults apply. A slot saved earlier with other numbers shows as "custom" and keeps them.
 */
export type AgentSlotEffort = 'auto' | 'low' | 'medium' | 'high' | 'custom';

export const AGENT_SLOT_EFFORT_PRESETS: Readonly<
  Record<Exclude<AgentSlotEffort, 'auto' | 'custom'>, Required<AgentSlotSettings>>
> = Object.freeze({
  low: { temperature: 0.3, maxOutputTokens: 1024, reasoningEffort: 'low' },
  medium: { temperature: 0.7, maxOutputTokens: 4096, reasoningEffort: 'medium' },
  high: { temperature: 1, maxOutputTokens: 8192, reasoningEffort: 'high' },
});

export function effortFromSettings(settings: AgentSlotSettings): AgentSlotEffort {
  if (
    settings.temperature === undefined &&
    settings.maxOutputTokens === undefined &&
    settings.reasoningEffort === undefined
  )
    return 'auto';
  for (const level of ['low', 'medium', 'high'] as const) {
    const preset = AGENT_SLOT_EFFORT_PRESETS[level];
    const matchesPair =
      preset.temperature === settings.temperature &&
      preset.maxOutputTokens === settings.maxOutputTokens &&
      (settings.reasoningEffort === undefined || settings.reasoningEffort === level);
    const matchesEffortOnly =
      settings.temperature === undefined &&
      settings.maxOutputTokens === undefined &&
      settings.reasoningEffort === level;
    if (matchesPair || matchesEffortOnly) {
      return level;
    }
  }
  return 'custom';
}

/** The settings a level stores. `custom` keeps the settings the slot already had. */
export function settingsForEffort(
  effort: AgentSlotEffort,
  current: AgentSlotSettings,
): AgentSlotSettings {
  if (effort === 'auto') return {};
  if (effort === 'custom') return current;
  return { ...AGENT_SLOT_EFFORT_PRESETS[effort] };
}
