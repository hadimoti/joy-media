/* global console */
import { createJoyEditorOperationDescriptor } from '@joy-media/agent-tools';
import type { CliFlags } from '../cli.js';
import { emitStructuredCliValue } from '../utils/logger.js';

/** Read-only machine and human entry point for the versioned operation descriptor. */
export async function handleOperationsCommand(args: string[], flags: CliFlags): Promise<number> {
  if (args.length > 0) {
    const message = 'Usage: joy-media operations [--json]';
    if (flags.json) {
      const error = { type: 'error', code: 'usage_error', message };
      if (!emitStructuredCliValue(error)) console.log(JSON.stringify(error));
    } else console.error(message);
    return 2;
  }

  const descriptor = createJoyEditorOperationDescriptor();
  if (flags.json) {
    if (!emitStructuredCliValue(descriptor)) console.log(JSON.stringify(descriptor));
    return 0;
  }

  console.log(`JOY Media operation descriptor v${descriptor.schemaVersion}`);
  console.log(`Operations: ${descriptor.operations.length}`);
  for (const operation of descriptor.operations) {
    console.log(
      `${operation.id} [${operation.domain}] editor=${operation.availability.editor}, Joy Code CLI=${operation.availability.joyCodeCli}, deterministic CLI=${operation.availability.deterministicCli}`,
    );
  }
  console.log('Model-free project delivery:');
  for (const route of descriptor.deliveryCli) console.log(`  ${route.id}  ${route.example}`);
  console.log('Read-only CLI context:');
  for (const surface of descriptor.readOnlyCli) {
    console.log(`  ${surface.id}: ${surface.example}`);
  }
  return 0;
}
