import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createConnectionDescriptor, routeModalityCapability } from './connections-hub.js';
import {
  discoverInstalledExternalAgents,
  invokeExternalAgentLocal,
  readEnvSearchPaths,
  selectExternalAgentRoute,
  toExternalAgentHubConnection,
} from './external-agents.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('external agent discovery and no silent paid fallback (OF-028)', () => {
  it('discovers installed disposable external agent shims while rejecting symlinks and traversal', () => {
    const dir = makeTempDir('joy-ext-agents-');
    const codexShim = join(dir, 'codex.mjs');
    const claudeShim = join(dir, 'claude.mjs');
    const targetFile = join(dir, 'real-target.mjs');
    writeFileSync(
      codexShim,
      'process.stdout.write(JSON.stringify({ ok: true, agent: "codex-mock", envKeyPresent: Boolean(process.env.OPENAI_API_KEY) }));',
      'utf8',
    );
    writeFileSync(claudeShim, 'console.log("claude-mock");', 'utf8');
    writeFileSync(targetFile, 'console.log("target");', 'utf8');

    const symlinkPath = join(dir, 'cursor-agent.mjs');
    let symlinkCreated = false;
    try {
      symlinkSync(targetFile, symlinkPath);
      symlinkCreated = true;
    } catch {
      // Windows developer mode disabled: verify symlink rejection with injected fsProbe below as well.
    }

    const report = discoverInstalledExternalAgents({
      searchPaths: [dir],
      configuredPaths: {
        'generic-acp': `${dir}/../traversal.mjs`,
      },
    });

    const codex = report.agents.find((agent) => agent.agentId === 'codex');
    const claude = report.agents.find((agent) => agent.agentId === 'claude-code');
    const genericAcp = report.agents.find((agent) => agent.agentId === 'generic-acp');
    expect(codex).toMatchObject({
      available: true,
      routeKind: 'cli-session',
      transport: 'cli-stdio',
      billable: false,
      executablePath: codexShim,
      source: 'search-path',
    });
    expect(claude).toMatchObject({
      available: true,
      routeKind: 'cli-session',
      executablePath: claudeShim,
    });
    expect(genericAcp).toMatchObject({
      available: false,
      diagnosticCode: 'AGENT_PATH_UNSAFE_OR_SYMLINK',
    });

    if (symlinkCreated) {
      const cursor = report.agents.find((agent) => agent.agentId === 'cursor');
      expect(cursor).toMatchObject({
        available: false,
        diagnosticCode: 'AGENT_PATH_UNSAFE_OR_SYMLINK',
      });
    }
  });

  it('rejects symlinks via fsProbe lstat check and avoids scanning global PATH implicitly', () => {
    const probed = discoverInstalledExternalAgents({
      configuredPaths: {
        codex: '/safe/bin/codex',
        cursor: '/safe/bin/cursor-agent',
      },
      fsProbe: {
        platform: 'posix',
        resolve: (...parts) => parts.join('/'),
        lstatSync: (candidate) => {
          if (candidate === '/safe/bin/codex') {
            return { isFile: true, isSymbolicLink: false, mode: 0o755 };
          }
          if (candidate === '/safe/bin/cursor-agent') {
            return { isFile: true, isSymbolicLink: true, mode: 0o777 };
          }
          return undefined;
        },
      },
    });

    expect(probed.agents.find((a) => a.agentId === 'codex')?.available).toBe(true);
    expect(probed.agents.find((a) => a.agentId === 'cursor')).toMatchObject({
      available: false,
      diagnosticCode: 'AGENT_PATH_UNSAFE_OR_SYMLINK',
    });
    expect(probed.agents.find((a) => a.agentId === 'claude-code')).toMatchObject({
      available: false,
      diagnosticCode: 'AGENT_EXECUTABLE_NOT_FOUND',
    });
    expect(readEnvSearchPaths({ PATH: '/a:/b' }, 'posix')).toEqual(['/a', '/b']);
  });

  it('never falls back silently to a paid API route when a selected external agent is unavailable', () => {
    const paidOpenAi = createConnectionDescriptor({
      id: 'openai-byok',
      category: 'api-key',
      routeKind: 'api-key',
      providerId: 'openai',
      displayName: 'OpenAI BYOK',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-4.1',
      acknowledgedPublicEndpoint: true,
    });

    const report = discoverInstalledExternalAgents({
      injectedInstalled: {
        codex: { available: false, reason: 'Codex CLI is not signed in or installed.' },
      },
    });

    const selection = selectExternalAgentRoute({
      discoveredAgents: report.agents,
      requestedAgentId: 'codex',
      connections: [paidOpenAi],
      allowPaidFallback: true,
    });

    expect(selection).toMatchObject({
      ok: false,
      code: 'EXTERNAL_AGENT_UNAVAILABLE_NO_PAID_FALLBACK',
      hubCode: 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK',
      requestedAgentId: 'codex',
      fallbackBlocked: true,
      candidatePaidRouteIds: ['openai-byok'],
    });

    const hubDescriptor = toExternalAgentHubConnection(
      report.agents.find((agent) => agent.agentId === 'codex')!,
    );
    const hubResolution = routeModalityCapability([hubDescriptor, paidOpenAi], {
      capability: 'text',
      allowPaidRoute: true,
      allowPaidFallback: false,
    });
    expect(hubResolution).toMatchObject({
      ok: false,
      code: 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK',
      fallbackBlocked: true,
    });
  });

  it('executes a verified disposable external-agent shim with shell:false and scrubs env secrets', async () => {
    const dir = makeTempDir('joy-ext-exec-');
    const shim = join(dir, 'codex.mjs');
    const secretVal = 'sk-test-secret-0123456789abcdef';
    writeFileSync(
      shim,
      [
        'const leakedEnv = Boolean(process.env.OPENAI_API_KEY);',
        `process.stdout.write(JSON.stringify({ ok: true, leakedEnv, echo: "${secretVal}" }));`,
      ].join('\n'),
      'utf8',
    );

    const report = discoverInstalledExternalAgents({ searchPaths: [dir] });
    const codex = report.agents.find((a) => a.agentId === 'codex')!;
    expect(codex.available).toBe(true);

    const result = await invokeExternalAgentLocal({
      agent: codex,
      args: ['--version'],
      envOverrides: {
        OPENAI_API_KEY: secretVal,
        SAFE_SETTING: 'enabled',
      },
      extraSecrets: [secretVal],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    const parsed = JSON.parse(result.stdout) as { ok: boolean; leakedEnv: boolean; echo: string };
    expect(parsed.ok).toBe(true);
    expect(parsed.leakedEnv).toBe(false);
    expect(result.stdout).not.toContain(secretVal);
    expect(result.stdout).toContain('***REDACTED***');
  });
});
