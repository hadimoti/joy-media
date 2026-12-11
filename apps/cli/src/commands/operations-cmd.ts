/* global console */
import {
  createJoyEditorOperationDescriptor,
  listJoyOperationSurfaces,
} from '@joy-media/agent-tools';
import type { CliFlags } from '../cli.js';
import { emitStructuredCliValue } from '../utils/logger.js';
import { CommandFailure, emitJson, reportFailure, usageFailure } from '../utils/project-loader.js';
import machineResponseSchema from '../cli-machine-v1.schema.json' with { type: 'json' };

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
  console.log('Desktop routes for prepared CLI plans:');
  for (const row of listJoyOperationSurfaces())
    if (row.desktop !== undefined) console.log(`  ${row.id}  ${row.desktop}`);
  return 0;
}

export function handleCapabilityCommand(args: string[], flags: CliFlags): number {
  try {
    const descriptor = createJoyEditorOperationDescriptor();
    if (args.length === 0 || (args.length === 1 && args[0] === 'list')) {
      const operations = descriptor.operations.map(
        ({ id, description, domain, availability, preparedCli }) => ({
          id,
          description,
          domain,
          availability,
          ...(preparedCli === undefined ? {} : { preparedCli }),
        }),
      );
      if (flags.json) {
        emitJson({
          schemaVersion: 1,
          kind: 'capability-inventory',
          operations,
          nativeOnlyCli: descriptor.nativeOnlyCli,
          readOnlyCli: descriptor.readOnlyCli,
          deliveryCli: descriptor.deliveryCli,
          surfaces: listJoyOperationSurfaces(),
        });
      } else {
        for (const { id, description, availability } of operations) {
          console.log(`${id} [${availability.deterministicCli}] ${description}`);
        }
        for (const route of descriptor.nativeOnlyCli) {
          console.log(`${route.id} [prepared-native] ${route.description}`);
        }
        for (const route of [...descriptor.readOnlyCli, ...descriptor.deliveryCli])
          console.log(`${route.id}  ${route.example}`);
      }
      return 0;
    }
    const [action, id] = args;
    if (action !== 'show' || args.length !== 2 || !/^[a-z][a-zA-Z0-9.-]{0,127}$/u.test(id ?? ''))
      throw usageFailure('Use capabilities list or capabilities show <capability-id>.');
    const operation = descriptor.operations.find((entry) => entry.id === id);
    const read = descriptor.readOnlyCli.find((entry) => entry.id === id);
    const delivery = descriptor.deliveryCli.find((entry) => entry.id === id);
    const nativeOnly = descriptor.nativeOnlyCli.find((entry) => entry.id === id);
    const entry = operation ?? nativeOnly ?? read ?? delivery;
    if (entry === undefined)
      throw new CommandFailure('CAPABILITY_NOT_FOUND', 'The requested capability is not listed.');
    if (flags.json) emitJson({ schemaVersion: 1, kind: 'capability', entry });
    else console.log(JSON.stringify(entry, null, 2));
    return 0;
  } catch (error) {
    return reportFailure(error, flags.json, 'capabilities');
  }
}

export function handleMachineSchemaCommand(args: string[], flags: CliFlags): number {
  if (args.length !== 0)
    return reportFailure(
      usageFailure('Use schema to print the machine response schema.'),
      flags.json,
      'schema',
    );
  if (flags.json) emitJson(machineResponseSchema);
  else console.log(JSON.stringify(machineResponseSchema, null, 2));
  return 0;
}
