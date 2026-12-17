/**
 * Copyright (c) 2026 OpenFilm contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * Adapted from OpenFilm apps/desktop/src/agent-definitions.mjs (commit da6c2f0, v0.5.7) for JOY Media.
 */

export interface AgentDefinition {
  readonly name: string;
  readonly summary: string;
  /** Informational install-documentation reference (never fetched by Desktop main). */
  readonly install: string | null;
  readonly platforms?: readonly string[] | undefined;
}

const definitions = {
  codex: {
    name: 'Codex',
    summary: 'OpenAI Codex CLI coding agent',
    install: 'chatgpt.com/download/',
  },
  claude: {
    name: 'Claude Code',
    summary: 'Anthropic Claude Code CLI coding agent',
    install: 'claude.com/download',
  },
  joy: {
    name: 'JOY Media',
    summary: 'Built-in JOY Code agent',
    install: null,
  },
  copilot: {
    name: 'GitHub Copilot',
    summary: 'GitHub Copilot CLI agent',
    install: 'github.com/features/copilot/cli',
  },
  cursor: {
    name: 'Cursor',
    summary: 'Cursor CLI coding agent',
    install: 'cursor.com/cli',
  },
  opencode: {
    name: 'OpenCode',
    summary: 'OpenCode ACP coding agent',
    install: 'opencode.ai/download',
  },
  codebuddy: {
    name: 'CodeBuddy',
    summary: 'CodeBuddy CLI coding agent',
    install: 'www.codebuddy.cn/docs/cli/installation',
  },
  qwen: {
    name: 'Qwen Code',
    summary: 'Qwen Code CLI coding agent',
    install: 'github.com/QwenLM/qwen-code',
  },
  kimi: {
    name: 'Kimi',
    summary: 'Kimi Code CLI coding agent',
    install: 'www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html',
  },
  minimax: {
    name: 'MiniMax Code',
    summary: 'MiniMax Code CLI coding agent',
    install: 'www.npmjs.com/package/@minimax-ai/code',
  },
  deepseek: {
    name: 'DeepSeek Harness',
    summary: 'DeepSeek Harness ACP coding agent',
    install: 'www.deepseek.com/harness/',
  },
  antigravity: {
    name: 'Google Antigravity',
    summary: 'Google Antigravity CLI coding agent',
    install: 'antigravity.google/docs/getting-started?tab=cli',
  },
  qoder: {
    name: 'Qoder',
    summary: 'Qoder CLI coding agent',
    install: 'docs.qoder.com/cli/quickstart',
  },
  grok: {
    name: 'Grok Build',
    summary: 'xAI Grok Build CLI coding agent',
    install: 'docs.x.ai/build/overview',
  },
  kiro: {
    name: 'Kiro',
    summary: 'Kiro CLI coding agent',
    install: 'kiro.dev/docs/cli/installation/',
  },
  mimo: {
    name: 'MiMo Code',
    summary: 'Xiaomi MiMo Code CLI coding agent',
    install: 'github.com/XiaomiMiMo/MiMo-Code',
  },
  devin: {
    name: 'Devin',
    summary: 'Cognition Devin CLI coding agent',
    install: 'docs.devin.ai/cli',
  },
  muse: {
    name: 'Muse Code',
    summary: 'Meta Muse Code CLI coding agent',
    install: 'dev.meta.ai/docs/muse-code',
  },
  hermes: {
    name: 'Hermes Agent',
    summary: 'Nous Research Hermes ACP agent',
    install: 'hermes-agent.nousresearch.com/docs/getting-started/installation',
  },
  /* its npm package carries a program built for these alone (its installer picks by Node's platform and arch) */
  doubao: {
    name: 'Doubao',
    summary: 'Doubao CLI coding agent',
    install: 'www.doubao.com/work/docs/zh-cn/doubao-cli',
    platforms: ['darwin-arm64', 'win32-x64', 'linux-x64'],
  },
  gemini: {
    name: 'Gemini CLI',
    summary: 'Google Gemini CLI coding agent',
    install: 'github.com/google-gemini/gemini-cli',
  },
  goose: {
    name: 'Goose',
    summary: 'Block Goose CLI coding agent',
    install: 'block.github.io/goose/',
  },
  cline: {
    name: 'Cline',
    summary: 'Cline CLI coding agent',
    install: 'cline.bot/',
  },
  roo: {
    name: 'Roo Code',
    summary: 'Roo Code CLI coding agent',
    install: 'roocode.com/',
  },
  amp: {
    name: 'Amp',
    summary: 'Sourcegraph Amp CLI coding agent',
    install: 'ampcode.com/',
  },
  augment: {
    name: 'Augment',
    summary: 'Augment Code CLI coding agent',
    install: 'www.augmentcode.com/',
  },
  'factory-droid': {
    name: 'Factory Droid',
    summary: 'Factory Droid CLI coding agent',
    install: 'factory.ai/',
  },
  junie: {
    name: 'Junie',
    summary: 'JetBrains Junie CLI coding agent',
    install: 'www.jetbrains.com/junie/',
  },
  kilo: {
    name: 'Kilo Code',
    summary: 'Kilo Code CLI coding agent',
    install: 'kilocode.ai/',
  },
  'mistral-vibe': {
    name: 'Mistral Vibe',
    summary: 'Mistral Vibe CLI coding agent',
    install: 'mistral.ai/',
  },
  autodev: {
    name: 'AutoDev',
    summary: 'AutoDev CLI coding agent',
    install: 'github.com/unit-mesh/auto-dev',
  },
  zcode: {
    name: 'ZCode (GLM)',
    summary: 'Z.ai ZCode / GLM Agent CLI coding harness',
    install: 'z.ai/',
  },
  pi: {
    name: 'Pi Coding Agent',
    summary: 'Pi ACP coding agent CLI',
    install: 'github.com/badlogic/pi-mono',
  },
  crush: {
    name: 'Charm Crush',
    summary: 'Charmbracelet Crush CLI coding agent',
    install: 'github.com/charmbracelet/crush',
  },
  trae: {
    name: 'Trae CLI',
    summary: 'Trae agentic coding CLI',
    install: 'www.trae.ai/',
  },
  'gitlab-duo': {
    name: 'GitLab Duo',
    summary: 'GitLab Duo CLI coding agent',
    install: 'docs.gitlab.com/user/gitlab_duo_cli/',
  },
  vtcode: {
    name: 'VT Code',
    summary: 'VT Code ACP coding agent',
    install: 'github.com/vinhnx/vtcode',
  },
  byok: {
    name: 'Own key',
    summary: 'User-supplied API key profile',
    install: null,
  },
} as const satisfies Record<string, AgentDefinition>;

export type AgentDefinitionId = keyof typeof definitions;

export const AGENT_DEFINITIONS: Readonly<{ [Id in AgentDefinitionId]: AgentDefinition }> =
  Object.freeze(definitions);

export const AGENT_IDS: readonly AgentDefinitionId[] = Object.freeze(
  Object.keys(AGENT_DEFINITIONS) as AgentDefinitionId[],
);

export const OWN_AGENT_IDS: readonly Exclude<AgentDefinitionId, 'byok' | 'joy'>[] = Object.freeze(
  AGENT_IDS.filter(
    (id): id is Exclude<AgentDefinitionId, 'byok' | 'joy'> => id !== 'byok' && id !== 'joy',
  ),
);

/**
 * Whether an agent's maker builds it for a computer (`${platform}-${arch}`, as Node says them):
 * its `platforms`, or every one when it names none.
 */
export function offeredOn(id: string, platform: string): boolean {
  const def = isAgentDefinitionId(id) ? AGENT_DEFINITIONS[id] : undefined;
  const platforms = def?.platforms;
  return !platforms || platforms.includes(platform);
}

/** All desktop choices, including own key; safe for persisted data and unknown historical ids. */
export function isAgentDefinitionId(value: unknown): value is AgentDefinitionId {
  return typeof value === 'string' && Object.hasOwn(AGENT_DEFINITIONS, value);
}

export const isAgentId = isAgentDefinitionId;
