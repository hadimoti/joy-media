/**
 * Living Look host operations (R2 / L2).
 *
 * The bridge between the pure `@joy-media/motion-core` Look compiler and the
 * R1 canonical operation path. `translateLookOperations` is a 1:1, total
 * mapping from the compiler's `LookOperation` intermediate to
 * `JoyCodePlanOperationV1` — the exact type the shared `validate_proposal`
 * staging handler already compiles, stages, and routes to approval. No new
 * apply path: a Look change is an ordinary prepared change with Undo.
 *
 * `catalog` and `describe` are read-only. They compute honest availability the
 * same way R1's recipe catalogue does — a Look whose required operation kinds
 * or fonts are not available is listed, disabled, with the reason shown.
 */

import {
  compileLook,
  type LookCompileInput,
  type LookCompileResult,
  type LookDefinition,
  type LookOperation,
} from '@joy-media/motion-core';
import {
  JOY_CODE_PLAN_SCHEMA_VERSION,
  type JoyCodeModelPlanV1,
  type JoyCodePlanOperationV1,
} from '@joy-media/agent-tools';

import { canonicalBindingKey, type JoyProjectV1 } from '@joy-media/project-schema';
import { readLegacyPropertyAnimation } from '@joy-media/property-system';

export { catalog, type LookCatalogEntry, type LookCatalogContext } from '@joy-media/motion-core';

export interface LookDescription {
  readonly id: string;
  readonly version: number;
  readonly title: string;
  readonly description: string;
  readonly slots: readonly {
    readonly id: string;
    readonly label: string;
    readonly required: boolean;
  }[];
  readonly controls: readonly {
    readonly id: string;
    readonly label: string;
    readonly kind: string;
    readonly default: number | string | boolean;
  }[];
}

/** Read-only: a compact, translation-safe description for the panel and the agent. */
export function describe(definition: LookDefinition): LookDescription {
  return {
    id: definition.id,
    version: definition.version,
    title: definition.title,
    description: definition.description,
    slots: definition.slots.map((s) => ({ id: s.id, label: s.label, required: s.required })),
    controls: definition.controls.map((c) => ({
      id: c.id,
      label: c.label,
      kind: c.kind,
      default: c.default,
    })),
  };
}

/**
 * Ordinary Look writes merge at their authored key times. Only an explicit
 * reset or audio bake reconciles an entire channel. Templates preserve rich copy
 * in the shared text compiler.
 */
export function translateLookOperations(
  operations: readonly LookOperation[],
  idPrefix: string,
  _currentTextByObjectId: Readonly<Record<string, string>> = {},
  currentProject?: JoyProjectV1,
  replacementBindingIds: ReadonlySet<string> = new Set(),
): readonly JoyCodePlanOperationV1[] {
  const out: JoyCodePlanOperationV1[] = [];
  const channels = new Set<string>();
  const replacementChannels = new Set(
    operations.flatMap((operation) =>
      operation.kind === 'motion.setKeyframe' && replacementBindingIds.has(operation.bindingId)
        ? [
            canonicalBindingKey({
              ownerKind: operation.ownerKind,
              ownerId: operation.ownerId,
              propertyId: operation.propertyId,
              timeDomain: operation.timeDomain,
            }),
          ]
        : [],
    ),
  );
  let previous: string | undefined;
  const append = (operation: JoyCodePlanOperationV1) => {
    out.push({ ...operation, dependsOn: previous === undefined ? [] : [previous] });
    previous = operation.id;
  };
  operations.forEach((operation, index) => {
    const id = idPrefix + '-' + index;
    if (operation.kind === 'motion.setKeyframe' && currentProject !== undefined) {
      const binding = {
        ownerKind: operation.ownerKind,
        ownerId: operation.ownerId,
        propertyId: operation.propertyId,
        timeDomain: operation.timeDomain,
      };
      const channel = canonicalBindingKey(binding);
      if (replacementChannels.has(channel) && !channels.has(channel)) {
        channels.add(channel);
        const value = currentProject.propertyAnimations?.[channel]?.value;
        const curve =
          value === undefined
            ? readLegacyPropertyAnimation(currentProject, binding)?.curve
            : value.kind === 'scalar' || value.kind === 'angle' || value.kind === 'hue'
              ? value.curve
              : undefined;
        const nextTimes = new Set(
          operations
            .filter(
              (candidate) =>
                candidate.kind === 'motion.setKeyframe' &&
                canonicalBindingKey({
                  ownerKind: candidate.ownerKind,
                  ownerId: candidate.ownerId,
                  propertyId: candidate.propertyId,
                  timeDomain: candidate.timeDomain,
                }) === channel,
            )
            .map(
              (candidate) =>
                (candidate as Extract<LookOperation, { kind: 'motion.setKeyframe' }>).timeUs,
            ),
        );
        for (const key of curve?.keyframes ?? []) {
          if (!nextTimes.has(key.timeUs))
            append({
              id: id + '-remove-' + key.timeUs,
              dependsOn: [],
              kind: 'motion.removeKeyframe',
              binding,
              timeUs: key.timeUs,
            });
        }
      }
    }
    append(translateOne(operation, id));
  });
  return out;
}

function translateOne(operation: LookOperation, id: string): JoyCodePlanOperationV1 {
  const base = { id, dependsOn: [] as readonly string[] };
  switch (operation.kind) {
    case 'motion.setKeyframe':
      return {
        ...base,
        kind: 'motion.setKeyframe',
        binding: {
          ownerKind: operation.ownerKind,
          ownerId: operation.ownerId,
          propertyId: operation.propertyId,
          timeDomain: operation.timeDomain,
        },
        key: {
          kind: operation.propertyId === 'rotationDeg' ? 'angle' : 'scalar',
          timeUs: operation.timeUs,
          value: operation.value,
          interpolation: operation.interpolation,
        },
      };
    case 'text.setContent':
      return {
        ...base,
        kind: 'text.setContent',
        objectId: operation.objectId,
        content: operation.content,
      };
    case 'text.setTemplate':
      return {
        ...base,
        kind: 'text.setTemplate',
        objectId: operation.objectId,
        templateId: operation.templateId,
      };
    case 'caption.setTemplate':
      return {
        ...base,
        kind: 'caption.setTemplate',
        captionClipId: operation.captionClipId,
        templateId: operation.templateId,
      };
    case 'transition.addAtJunction':
      return {
        ...base,
        kind: 'transition.addAtJunction',
        outgoingClipId: operation.outgoingClipId,
        incomingClipId: operation.incomingClipId,
        transitionId: operation.transitionId,
        durationUs: operation.durationUs,
      };
    default: {
      const exhaustive: never = operation;
      throw new Error(`unhandled Look operation: ${JSON.stringify(exhaustive)}`);
    }
  }
}

export interface LookPlanResult {
  readonly ok: boolean;
  readonly plan?: JoyCodeModelPlanV1;
  readonly compilation: LookCompileResult;
}

/**
 * Compile a Look and, on success, wrap its operations in a `JoyCodeModelPlanV1`
 * ready for the shared `validate_proposal` staging handler. Returns
 * `ok: false` with the compiler diagnostics on any failure — the caller never
 * gets a partial plan.
 */
export function prepareLookPlan(
  input: LookCompileInput,
  goal: string,
  currentTextByObjectId: Readonly<Record<string, string>> = {},
  currentProject?: JoyProjectV1,
): LookPlanResult {
  const compilation = compileLook(input);
  if (!compilation.ok) return { ok: false, compilation };

  const operations = translateLookOperations(
    compilation.operations,
    `look-${input.definition.id}-v${input.definition.version}`,
    currentTextByObjectId,
    currentProject,
    new Set([
      ...(input.resetBindingIds ?? []),
      ...(input.audioBakes ?? []).map((bake) => bake.bindingId),
    ]),
  );
  const plan: JoyCodeModelPlanV1 = {
    schemaVersion: JOY_CODE_PLAN_SCHEMA_VERSION,
    goal,
    summary: `Apply the "${input.definition.title}" Look: ${compilation.changedBindingIds.length} binding(s), ${operations.length} operation(s).`,
    operations,
    assumptions: [],
    blockedBy: [],
    requiresHumanDecision: [],
  };
  return { ok: true, plan, compilation };
}
