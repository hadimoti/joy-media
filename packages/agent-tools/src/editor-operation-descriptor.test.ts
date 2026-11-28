import { describe, expect, it } from 'vitest';
import { JOY_EDITOR_OPERATION_DEFINITIONS } from './editor-operation-registry.js';
import { createJoyEditorOperationDescriptor } from './editor-operation-descriptor.js';

describe('JOY editor operation discovery descriptor', () => {
  it('projects registered schemas in stable order and distinguishes editor drafts from CLI execution', () => {
    const descriptor = createJoyEditorOperationDescriptor();
    expect(descriptor.operations.map((operation) => operation.id)).toEqual([
      'caption.setBurnIn',
      'caption.setSegmentText',
      'caption.setSegmentTiming',
      'caption.setTemplate',
      'motion.removeKeyframe',
      'motion.setKeyframe',
      'text.insertTemplate',
      'text.setContent',
      'text.setTemplate',
      'timeline.insertExistingAsset',
      'timeline.moveClip',
      'timeline.removeClip',
      'timeline.splitClip',
      'timeline.trimClip',
      'transition.addAtJunction',
      'transition.remove',
    ]);
    const sortedKinds = [...JOY_EDITOR_OPERATION_DEFINITIONS]
      .map((definition) => definition.kind)
      .sort((left, right) => left.localeCompare(right));

    expect(descriptor.schemaVersion).toBe(1);
    expect(descriptor.operations.map((operation) => operation.id)).toEqual(sortedKinds);
    const setContent = descriptor.operations.find(
      (operation) => operation.id === 'text.setContent',
    );
    expect(setContent?.argumentSchema).toEqual(
      JOY_EDITOR_OPERATION_DEFINITIONS.find((definition) => definition.kind === 'text.setContent')
        ?.modelInputSchema,
    );
    expect(setContent?.scope).toEqual({
      contextSelectors: ['project.timeline', 'project.assets', 'project.visual-document'],
      targetResolver: 'joy-code-operation-references',
    });
    expect(setContent?.availability).toEqual({
      editor: 'approval-preview',
      joyCodeCli: 'not-supported',
      deterministicCli: 'prepared-native',
    });
    expect(setContent?.preparedCli).toMatchObject({
      planVersion: 1,
      scope: 'saved-native-project',
      undo: 'joy-media edit undo <plan.json> --project <catalog-id> --apply --json',
    });
    expect(
      descriptor.operations
        .filter(({ preparedCli }) => preparedCli !== undefined)
        .map(({ id }) => id),
    ).toEqual([
      'caption.setBurnIn',
      'caption.setSegmentText',
      'caption.setSegmentTiming',
      'motion.removeKeyframe',
      'motion.setKeyframe',
      'text.insertTemplate',
      'text.setContent',
      'timeline.insertExistingAsset',
      'timeline.moveClip',
      'timeline.removeClip',
      'timeline.splitClip',
      'timeline.trimClip',
      'transition.addAtJunction',
      'transition.remove',
    ]);
    expect(descriptor.deliveryCli.find(({ id }) => id === 'render.encode-mp4')?.example).toContain(
      'render encode --project <catalog-id>',
    );
    expect(setContent?.resultSchema.oneOf).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          required: expect.arrayContaining(['ok', 'requiresManualApproval']),
        }),
        expect.objectContaining({ required: ['ok', 'error'] }),
      ]),
    );
  });

  it('discovers the prepared native static positioning route', () => {
    const descriptor = createJoyEditorOperationDescriptor();
    expect(descriptor.nativeOnlyCli.find(({ id }) => id === 'transform.setProperty')).toMatchObject(
      {
        id: 'transform.setProperty',
        description: expect.stringContaining('static x/y, scale'),
        preparedCli: { prepare: expect.stringContaining('edit prepare transform.setProperty') },
      },
    );
  });

  it('discovers the prepared model-free monitor layer-order route', () => {
    const route = createJoyEditorOperationDescriptor().nativeOnlyCli.find(
      ({ id }) => id === 'monitor.moveVisualLayer',
    );
    expect(route).toMatchObject({
      id: 'monitor.moveVisualLayer',
      description: expect.stringContaining('one adjacent step'),
      preparedCli: {
        planVersion: 1,
        prepare: expect.stringContaining('edit prepare monitor.moveVisualLayer'),
        apply: expect.stringContaining('edit apply <plan.json>'),
        undo: expect.stringContaining('edit undo <plan.json>'),
      },
    });
  });

  it('reports timing units and source-backed title/timeline examples without inventing operations', () => {
    const descriptor = createJoyEditorOperationDescriptor();
    const trim = descriptor.operations.find((operation) => operation.id === 'timeline.trimClip');
    expect(trim?.units).toEqual({ newStartUs: 'microseconds', newEndUs: 'microseconds' });
    expect(
      descriptor.operations.find((operation) => operation.id === 'motion.setKeyframe')?.units,
    ).toEqual({ 'key.timeUs': 'microseconds' });
    expect(descriptor.examples).toEqual([
      {
        operation: {
          id: 'set-title-copy',
          dependsOn: [],
          kind: 'text.setContent',
          objectId: 'title-1',
          content: 'Summer highlights',
        },
        note: 'The editor example is a preview. A saved project can prepare the same change in the deterministic CLI.',
      },
      {
        operation: {
          id: 'trim-intro',
          dependsOn: [],
          kind: 'timeline.trimClip',
          compositionId: 'root',
          trackId: 'video-1',
          clipId: 'clip-1',
          newStartUs: 0,
          newEndUs: 4_000_000,
        },
        note: 'Timeline positions use integer microseconds.',
      },
    ]);
  });

  it('separates read-only CLI project and audio-asset discovery from missing audio edits', () => {
    const descriptor = createJoyEditorOperationDescriptor();
    expect(descriptor.domains.audio).toEqual({
      registeredEditorOperations: [],
      status: 'not-registered',
    });
    expect(descriptor.readOnlyCli).toEqual([
      {
        id: 'look.catalog',
        availability: 'available',
        example: 'joy-media edit looks --project <catalog-id> --format json',
      },
      {
        id: 'project.show',
        availability: 'available',
        example: 'joy-media project show <project-id> --json',
      },
      {
        id: 'project.open',
        availability: 'available',
        example: 'joy-media project open <catalog-id> --json',
      },
      {
        id: 'track.list',
        availability: 'available',
        example: 'joy-media track list --project <catalog-id> --format json',
      },
      {
        id: 'timeline.query',
        availability: 'available',
        example: 'joy-media timeline query --project <catalog-id> --limit 50 --format json',
      },
      {
        id: 'graph.inspect',
        availability: 'available',
        example: 'joy-media graph inspect --project <catalog-id> --limit 50 --format json',
      },
      {
        id: 'caption.cues',
        availability: 'available',
        example:
          'joy-media caption cues --project <catalog-id> --clip <caption-clip-id> --format json',
      },
      {
        id: 'motion.keyframes.opacity',
        availability: 'available',
        example:
          'joy-media edit keyframes --project <catalog-id> --object <root-object-id> --property opacity --format json',
      },
      {
        id: 'motion.keyframes.transform',
        availability: 'available',
        example:
          'joy-media edit keyframes --project <catalog-id> --object <root-object-id> --property <x|y|scaleX|scaleY|rotationDeg> --format json',
      },
      {
        id: 'appearance.keyframes',
        availability: 'available',
        example:
          'joy-media edit appearance-keyframes --project <catalog-id> --clip <id> --track <id> --property <color-channel> --format json',
      },
      {
        id: 'transition.keyframes',
        availability: 'available',
        example:
          'joy-media edit transition-keyframes <transition-id> --param <name> --project <catalog-id> --format json',
      },
      {
        id: 'transition.list',
        availability: 'available',
        example: 'joy-media edit transitions --project <catalog-id> --format json',
      },
      {
        id: 'assets.list.audio',
        availability: 'available',
        example: 'joy-media assets list --kind audio --json',
      },
    ]);
  });

  it('discovers the bounded native opacity and five-channel transform keyframe route', () => {
    const operation = createJoyEditorOperationDescriptor().operations.find(
      (entry) => entry.id === 'motion.setKeyframe',
    );
    expect(operation?.availability.deterministicCli).toBe('prepared-native');
    expect(operation?.preparedCli?.prepare).toContain(
      'edit prepare motion.setKeyframe --object <root-object-id> --property <opacity|x|y|scaleX|scaleY|rotationDeg> --at <seconds> --value <number>',
    );
    expect(operation?.preparedCli?.coverage).toContain('scaleX/scaleY 0.001..1000');
    expect(operation?.preparedCli?.coverage).toContain('time 0..86400 seconds');
    expect(operation?.preparedCli?.coverage).toContain(
      'expressions, active paths, nested targets, and ambiguous aliases are refused',
    );
    expect(operation?.preparedCli?.apply).toContain('edit apply <plan.json>');
    expect(operation?.preparedCli?.undo).toContain('edit undo <plan.json>');
  });

  it('discovers exact removal without hidden-authority reactivation', () => {
    const operation = createJoyEditorOperationDescriptor().operations.find(
      (entry) => entry.id === 'motion.removeKeyframe',
    );
    expect(operation?.availability.deterministicCli).toBe('prepared-native');
    expect(operation?.preparedCli?.prepare).toContain(
      'edit prepare motion.removeKeyframe --object <root-object-id> --property <opacity|x|y|scaleX|scaleY|rotationDeg> --at <seconds>',
    );
    expect(operation?.preparedCli?.undo).toContain('edit undo <plan.json>');
  });

  it('discovers the deterministic native audio clip mix route with bounded controls', () => {
    const route = createJoyEditorOperationDescriptor().nativeOnlyCli.find(
      (entry) => entry.id === 'audio.mixClip',
    );
    expect(route?.preparedCli.prepare).toContain(
      'edit prepare audio.mixClip --clip <clip-id> --track <track-id> [--gain <0..2>] [--pan <-1..1>] [--mute|--unmute]',
    );
    expect(route?.preparedCli.apply).toContain('edit apply <plan.json>');
    expect(route?.preparedCli.undo).toContain('edit undo <plan.json>');
  });

  it('discovers reviewed native caption split and join routes in Studio', () => {
    const routes = createJoyEditorOperationDescriptor().nativeOnlyCli;
    expect(routes.find((entry) => entry.id === 'caption.splitCue')?.preparedCli.prepare).toContain(
      '<caret-utf16>',
    );
    expect(routes.find((entry) => entry.id === 'caption.joinCue')?.preparedCli.prepare).toContain(
      '<previous-cue-id>',
    );
    expect(routes.find((entry) => entry.id === 'caption.splitCue')?.preparedCli.undo).toContain(
      'edit undo <plan.json>',
    );
  });

  it('discovers the saved-root dissolve route and its exact scope', () => {
    const transition = createJoyEditorOperationDescriptor().operations.find(
      (entry) => entry.id === 'transition.addAtJunction',
    );
    expect(transition?.availability.deterministicCli).toBe('prepared-native');
    expect(transition?.preparedCli).toMatchObject({
      scope: 'saved-native-project',
      coverage: expect.stringContaining('shared-catalog preset'),
      apply: 'joy-media edit apply <plan.json> --project <catalog-id> --apply --json',
      undo: 'joy-media edit undo <plan.json> --project <catalog-id> --apply --json',
    });
    expect(transition?.preparedCli?.prepare).toContain(
      'edit prepare transition.addAtJunction <outgoing-clip-id> <incoming-clip-id> --track <visual-track-id> --duration <seconds>',
    );
  });

  it('discovers exact saved transition removal for Studio and prepared CLI', () => {
    const transition = createJoyEditorOperationDescriptor().operations.find(
      (entry) => entry.id === 'transition.remove',
    );
    expect(transition?.availability.deterministicCli).toBe('prepared-native');
    expect(transition?.preparedCli).toMatchObject({
      scope: 'saved-native-project',
      coverage: expect.stringContaining('known catalog preset or legacy alias'),
      undo: 'joy-media edit undo <plan.json> --project <catalog-id> --apply --json',
    });
    expect(transition?.preparedCli?.prepare).toContain(
      'edit prepare transition.remove <transition-id>',
    );
  });

  it('discovers the shared transition preset and float/keyframe prepared routes', () => {
    const descriptor = createJoyEditorOperationDescriptor();
    const add = descriptor.operations.find(({ id }) => id === 'transition.addAtJunction');
    expect(add?.preparedCli?.prepare).toContain('--preset <catalog-id>');
    expect(add?.preparedCli?.coverage).toContain('shared-catalog preset');
    for (const id of [
      'transition.setPreset',
      'transition.setParam',
      'transition.setKeyframe',
      'transition.removeKeyframe',
    ]) {
      const route = descriptor.nativeOnlyCli.find((entry) => entry.id === id);
      expect(route?.preparedCli.prepare).toContain('edit prepare ' + id);
      expect(route?.preparedCli.undo).toContain('edit undo');
    }
    expect(
      descriptor.readOnlyCli.find(({ id }) => id === 'transition.keyframes')?.example,
    ).toContain('--param <name>');
  });
});
