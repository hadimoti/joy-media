import { describe, expect, it } from 'vitest';
import {
  ACP_AGENT_IDS,
  isAcpAgentId,
  normalizeAcpHarnessProviderConfig,
  normalizeByokSessionConfig,
  type AcpHarnessProviderConfig,
  type ProviderMode,
} from './index.js';

describe('ACP harness provider configuration', () => {
  it('accepts valid ACP harness configs and defaults writeApprovalPolicy to staged-proposal', () => {
    const mode: ProviderMode = 'acp-harness';
    const config: AcpHarnessProviderConfig = normalizeAcpHarnessProviderConfig({
      mode,
      agentId: 'codex',
      acpModelOptionId: 'gpt-5-codex',
      acpReasoningOptionId: 'high',
    });

    expect(config).toEqual({
      mode: 'acp-harness',
      agentId: 'codex',
      acpModelOptionId: 'gpt-5-codex',
      acpReasoningOptionId: 'high',
      writeApprovalPolicy: 'staged-proposal',
    });
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('supports auto-apply-reversible write approval policy and all documented ACP agent IDs', () => {
    for (const agentId of [
      'claude',
      'codex',
      'cursor',
      'kimi',
      'qwen',
      'opencode',
      'gemini',
      'copilot',
      'kiro',
    ] as const) {
      expect(isAcpAgentId(agentId)).toBe(true);
      const cfg = normalizeAcpHarnessProviderConfig({
        agentId,
        writeApprovalPolicy: 'auto-apply-reversible',
      });
      expect(cfg.mode).toBe('acp-harness');
      expect(cfg.agentId).toBe(agentId);
      expect(cfg.writeApprovalPolicy).toBe('auto-apply-reversible');
    }
    expect(ACP_AGENT_IDS.length).toBeGreaterThanOrEqual(19);
  });

  it('rejects unknown agent IDs, invalid policies, control characters, and BYOK misuse', () => {
    expect(isAcpAgentId('not-an-agent')).toBe(false);
    expect(() => normalizeAcpHarnessProviderConfig({ agentId: 'unknown-cli' })).toThrow(
      'JOY_AGENT_PROVIDER_CONFIG_INVALID',
    );
    expect(() =>
      normalizeAcpHarnessProviderConfig({ agentId: 'claude', writeApprovalPolicy: 'yolo' }),
    ).toThrow('JOY_AGENT_PROVIDER_CONFIG_INVALID');
    expect(() =>
      normalizeAcpHarnessProviderConfig({
        agentId: 'claude',
        acpModelOptionId: 'bad\nmodel',
      }),
    ).toThrow('JOY_AGENT_PROVIDER_CONFIG_INVALID');
    expect(() =>
      normalizeByokSessionConfig({
        provider: 'acp-harness',
        modelId: 'claude-sonnet',
        apiKey: 'secret-key',
      }),
    ).toThrow('JOY_AGENT_PROVIDER_CONFIG_INVALID');
  });
});
