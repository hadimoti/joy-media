import type { Readable, Writable } from 'node:stream';
import {
  JOY_MCP_DEFAULT_PROTOCOL_VERSION,
  JOY_MCP_ERROR_CODES,
  JOY_MCP_HOST_VERSION,
  JOY_MCP_MAX_MESSAGE_BYTES,
  JOY_MCP_SUPPORTED_PROTOCOL_VERSIONS,
} from '@joy-media/agent-tools';
import {
  createNodeJoyMcpAdapter,
  serveStdioMcp,
  type JoyStdioMcpHostOptions,
} from './mcp/stdio-mcp-host.js';

export const MCP_PROTOCOL_VERSION = JOY_MCP_DEFAULT_PROTOCOL_VERSION;
export const MCP_MAX_LINE_BYTES = JOY_MCP_MAX_MESSAGE_BYTES;
export {
  JOY_MCP_DEFAULT_PROTOCOL_VERSION,
  JOY_MCP_ERROR_CODES,
  JOY_MCP_HOST_VERSION,
  JOY_MCP_MAX_MESSAGE_BYTES,
  JOY_MCP_SUPPORTED_PROTOCOL_VERSIONS,
  createNodeJoyMcpAdapter,
  serveStdioMcp,
  type JoyStdioMcpHostOptions,
};

function splitRootList(raw: string): string[] {
  return raw
    .split(/[,;]/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function resolveMcpHostOptions(
  overrides: {
    readonly sqlitePath?: string | undefined;
    readonly projectsRoot?: string | undefined;
    readonly outputRoot?: string | undefined;
    readonly allowedProjectRoots?: readonly string[] | undefined;
    readonly allowedOutputRoots?: readonly string[] | undefined;
  } = {},
): JoyStdioMcpHostOptions {
  const projectRoots = overrides.allowedProjectRoots
    ? [...overrides.allowedProjectRoots]
    : overrides.projectsRoot !== undefined
      ? splitRootList(overrides.projectsRoot)
      : [];
  const outputRoots = overrides.allowedOutputRoots
    ? [...overrides.allowedOutputRoots]
    : overrides.outputRoot !== undefined
      ? splitRootList(overrides.outputRoot)
      : [];
  let sqlitePath = overrides.sqlitePath;

  if (projectRoots.length === 0 && process.env.JOY_MCP_PROJECTS_ROOT) {
    projectRoots.push(...splitRootList(process.env.JOY_MCP_PROJECTS_ROOT));
  }
  if (outputRoots.length === 0 && process.env.JOY_MCP_OUTPUT_ROOT) {
    outputRoots.push(...splitRootList(process.env.JOY_MCP_OUTPUT_ROOT));
  }
  if (sqlitePath === undefined && process.env.JOY_MEDIA_SQLITE_PATH) {
    sqlitePath = process.env.JOY_MEDIA_SQLITE_PATH;
  }

  return {
    ...(sqlitePath === undefined ? {} : { sqlitePath }),
    ...(projectRoots.length === 0 ? {} : { allowedProjectRoots: projectRoots }),
    ...(outputRoots.length === 0 ? {} : { allowedOutputRoots: outputRoots }),
  };
}

export function parseMcpCliArgs(args: readonly string[]): JoyStdioMcpHostOptions {
  const projectRoots: string[] = [];
  const outputRoots: string[] = [];
  let sqlitePath: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--projects-root') {
      const value = args[++i];
      if (value === undefined || value.trim().length === 0) {
        throw new Error(
          'Usage: joy-media mcp [--projects-root <dir>] [--output-root <dir>] [--sqlite-path <file>]',
        );
      }
      projectRoots.push(...splitRootList(value));
      continue;
    }
    if (arg.startsWith('--projects-root=')) {
      const value = arg.slice('--projects-root='.length);
      if (value.trim().length === 0) {
        throw new Error(
          'Usage: joy-media mcp [--projects-root <dir>] [--output-root <dir>] [--sqlite-path <file>]',
        );
      }
      projectRoots.push(...splitRootList(value));
      continue;
    }
    if (arg === '--output-root') {
      const value = args[++i];
      if (value === undefined || value.trim().length === 0) {
        throw new Error(
          'Usage: joy-media mcp [--projects-root <dir>] [--output-root <dir>] [--sqlite-path <file>]',
        );
      }
      outputRoots.push(...splitRootList(value));
      continue;
    }
    if (arg.startsWith('--output-root=')) {
      const value = arg.slice('--output-root='.length);
      if (value.trim().length === 0) {
        throw new Error(
          'Usage: joy-media mcp [--projects-root <dir>] [--output-root <dir>] [--sqlite-path <file>]',
        );
      }
      outputRoots.push(...splitRootList(value));
      continue;
    }
    if (arg === '--sqlite-path') {
      const value = args[++i];
      if (value === undefined || value.trim().length === 0) {
        throw new Error(
          'Usage: joy-media mcp [--projects-root <dir>] [--output-root <dir>] [--sqlite-path <file>]',
        );
      }
      sqlitePath = value;
      continue;
    }
    if (arg.startsWith('--sqlite-path=')) {
      const value = arg.slice('--sqlite-path='.length);
      if (value.trim().length === 0) {
        throw new Error(
          'Usage: joy-media mcp [--projects-root <dir>] [--output-root <dir>] [--sqlite-path <file>]',
        );
      }
      sqlitePath = value;
      continue;
    }
    throw new Error(
      'Usage: joy-media mcp [--projects-root <dir>] [--output-root <dir>] [--sqlite-path <file>]',
    );
  }

  return resolveMcpHostOptions({
    ...(sqlitePath === undefined ? {} : { sqlitePath }),
    ...(projectRoots.length === 0 ? {} : { allowedProjectRoots: projectRoots }),
    ...(outputRoots.length === 0 ? {} : { allowedOutputRoots: outputRoots }),
  });
}

/** Run the full KIT-01 stdio MCP server over an arbitrary stream pair. */
export async function serveMcp(
  input: Readable,
  output: Writable,
  options: JoyStdioMcpHostOptions = {},
): Promise<void> {
  await serveStdioMcp(input, output, options);
}
