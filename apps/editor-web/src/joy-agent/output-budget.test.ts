import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AGENT_OUTPUT_TOKENS,
  inferJoyAgentAdapterKind,
  outputTokenBudget,
} from './output-budget.js';

describe('outputTokenBudget', () => {
  it('uses the unified 16,384 ceiling for chat-completions and chatgpt-responses hosts', () => {
    expect(DEFAULT_AGENT_OUTPUT_TOKENS).toBe(16_384);
    for (const baseUrl of [
      'https://api.minimax.io/v1',
      'https://api.minimaxi.com/v1',
      'https://sub.api.minimaxi.com/v1',
      'https://API.MINIMAX.IO/v1',
      'https://api.moonshot.ai/v1',
      'https://api.openai.com/v1',
      'https://api.openai.com/v1/responses',
      'https://api.kimi.ai/coding/v1',
      'https://provider.example/v1',
    ]) {
      expect(outputTokenBudget({ baseUrl }), baseUrl).toBe(16_384);
    }
  });

  it('clamps to per-adapter ceilings for anthropic-messages (8,192) and local-loopback (4,096)', () => {
    expect(inferJoyAgentAdapterKind({ baseUrl: 'https://api.anthropic.com/v1' })).toBe(
      'anthropic-messages',
    );
    expect(outputTokenBudget({ baseUrl: 'https://api.anthropic.com/v1' })).toBe(8_192);
    expect(outputTokenBudget({ baseUrl: 'https://api.minimax.io/anthropic' })).toBe(8_192);
    expect(inferJoyAgentAdapterKind({ baseUrl: 'http://127.0.0.1:11434/v1' })).toBe(
      'local-loopback',
    );
    expect(outputTokenBudget({ baseUrl: 'http://127.0.0.1:11434/v1' })).toBe(4_096);
    expect(outputTokenBudget({ baseUrl: 'http://localhost:8080/v1' })).toBe(4_096);
  });

  it('clamps requested overrides to the active adapter ceiling and falls back cleanly on invalid URLs', () => {
    expect(
      outputTokenBudget({ baseUrl: 'https://api.openai.com/v1', requestedMaxOutputTokens: 6_000 }),
    ).toBe(6_000);
    expect(
      outputTokenBudget({ baseUrl: 'https://api.openai.com/v1', requestedMaxOutputTokens: 99_999 }),
    ).toBe(16_384);
    expect(
      outputTokenBudget({ baseUrl: 'http://127.0.0.1:11434/v1', requestedMaxOutputTokens: 16_384 }),
    ).toBe(4_096);
    expect(outputTokenBudget({ baseUrl: '' })).toBe(16_384);
    expect(outputTokenBudget({ baseUrl: 'not a url' })).toBe(16_384);
  });

  it('uses strata-local (16K base, up to 32K advertised) instead of local-loopback 4K for Strata', () => {
    expect(
      inferJoyAgentAdapterKind({ baseUrl: 'http://127.0.0.1:8080/v1', providerId: 'strata' }),
    ).toBe('strata-local');
    expect(outputTokenBudget({ baseUrl: 'http://127.0.0.1:8080/v1', providerId: 'strata' })).toBe(
      16_384,
    );
    expect(
      outputTokenBudget({
        baseUrl: 'http://127.0.0.1:8080/v1',
        providerId: 'strata',
        requestedMaxOutputTokens: 32_768,
        modelMaxOutputTokens: 32_768,
      }),
    ).toBe(32_768);
    expect(
      outputTokenBudget({
        baseUrl: 'http://127.0.0.1:8080/v1',
        providerId: 'strata',
        requestedMaxOutputTokens: 65_536,
        modelMaxOutputTokens: 65_536,
      }),
    ).toBe(32_768);
  });
});
