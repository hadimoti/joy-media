import type * as EngineModule from '@joy-media/joy-agent-engine';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyEditorProject } from '@joy-media/project-schema';
import { saveCliConfig, setAiProvider } from '../utils/config.js';
import { saveAgentSlot } from './agent-slots.js';
const observed = vi.hoisted(() => ({ options: undefined as unknown }));
vi.mock('@joy-media/joy-agent-engine', async (original) => ({
  ...(await original<typeof EngineModule>()),
  JoyAgentEngine: class {
    constructor(options: unknown) {
      observed.options = options;
    }
    async run() {
      return { steps: 1, text: 'done', capability: 'text' };
    }
  },
}));
import { runJoyAgent } from './joy-agent.js';
const saved = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  JOY_MEDIA_HOME: process.env.JOY_MEDIA_HOME,
};
let home = '';
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (home) rmSync(home, { recursive: true, force: true });
});
it('applies implicit Workhorse settings to the running engine', async () => {
  home = mkdtempSync(join(tmpdir(), 'joy-slot-route-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.JOY_MEDIA_HOME = join(home, '.joy-media');
  setAiProvider('local-a', {
    name: 'local-a',
    provider: 'custom',
    baseUrl: 'http://127.0.0.1:1234/v1',
  });
  saveCliConfig({ activeProvider: undefined });
  expect(
    saveAgentSlot('workhorse', {
      profileId: 'local-a',
      model: 'model-a',
      instructions: 'Be brief.',
      settings: { temperature: 0.3, maxOutputTokens: 64 },
    }).ok,
  ).toBe(true);
  const { visual } = createEmptyEditorProject({
    projectId: 'route-test',
    title: 'Route',
    now: '2026-01-01T00:00:00Z',
    width: 320,
    height: 180,
    fps: 30,
  });
  await runJoyAgent({ project: visual, revision: 'r', prompt: 'offline' });
  expect(observed.options).toMatchObject({
    slot: { instructions: 'Be brief.', temperature: 0.3, maxOutputTokens: 64 },
  });
  await runJoyAgent({
    project: visual,
    revision: 'r',
    prompt: 'offline',
    providerOptions: { provider: 'local-a', model: 'explicit' },
  });
  expect(observed.options).not.toHaveProperty('slot');
});
