import { useId, useLayoutEffect, useRef } from 'react';
import {
  updateSceneNodeTransform,
  type SceneDocumentV1,
  type SceneNodeV1,
} from '@joy-media/project-schema';
import { CompactField, CompactFieldGroup } from './components/CompactField.js';

function TransformAxisInput({
  id,
  label,
  nodeId,
  value,
  step,
  onCommit,
}: {
  readonly id: string;
  readonly label: string;
  readonly nodeId: string;
  readonly value: number;
  readonly step: number;
  readonly onCommit: (previous: number, next: number) => number;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const draftBase = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    if (draftBase.current === undefined && inputRef.current !== null) {
      inputRef.current.value = String(value);
    }
  }, [value]);

  const finish = (input: HTMLInputElement, commit: boolean) => {
    const previous = draftBase.current;
    if (previous === undefined) return;
    draftBase.current = undefined;
    const next = input.valueAsNumber;
    input.value = String(commit && Number.isFinite(next) ? onCommit(previous, next) : value);
  };

  return (
    <input
      ref={inputRef}
      id={id}
      aria-label={label}
      type="number"
      inputMode="decimal"
      step={step}
      defaultValue={value}
      // The browser's live buffer also holds incomplete numbers like "-" and "0.".
      onInput={() => {
        draftBase.current ??= value;
      }}
      onBlur={(event) => {
        const nextNode =
          event.relatedTarget instanceof Element
            ? event.relatedTarget
                .closest('[data-scene-node-id]')
                ?.getAttribute('data-scene-node-id')
            : null;
        finish(event.currentTarget, !nextNode || nextNode === nodeId);
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || draftBase.current === undefined) return;
        if (event.key !== 'Enter' && event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        finish(event.currentTarget, event.key === 'Enter');
      }}
    />
  );
}

export function SceneTransformFields({
  sceneId,
  node,
  readCurrent,
  onCommitScene,
  bare = false,
}: {
  readonly sceneId: string;
  readonly node: SceneNodeV1;
  readonly readCurrent: () => {
    scene: SceneDocumentV1;
    selectedNodeId: string | undefined;
  };
  readonly onCommitScene: (scene: SceneDocumentV1, label: string) => void;
  readonly bare?: boolean;
}) {
  const prefix = useId();
  const content = (
    <>
      {(
        [
          ['Position', 'translation', 0.1],
          ['Rotation', 'rotation', 0.05],
          ['Scale', 'scale', 0.1],
        ] as const
      ).map(([label, property, step]) => (
        <div
          className="joy-code-3d-transform-row"
          key={JSON.stringify([sceneId, node.id, property])}
        >
          <span className="joy-code-3d-transform-label" aria-hidden="true">
            {label}
          </span>
          <CompactFieldGroup label={label}>
            {(['X', 'Y', 'Z'] as const).map((axis, index) => {
              const id = `${prefix}-${property}-${axis}`;
              const value = node[property][index]!;
              return (
                <CompactField key={axis} controlId={id} label={axis} inlineLabel>
                  <TransformAxisInput
                    id={id}
                    label={`${label} ${axis}`}
                    nodeId={node.id}
                    step={step}
                    value={value}
                    onCommit={(previous, next) => {
                      const { scene, selectedNodeId } = readCurrent();
                      const current = scene.nodes[node.id];
                      if (
                        scene.id !== sceneId ||
                        selectedNodeId !== node.id ||
                        current === undefined
                      )
                        return value;
                      const vector = current[property];
                      if (vector[index] !== previous || next === previous) return vector[index]!;
                      const coordinates: [number, number, number] = [...vector];
                      coordinates[index] = next;
                      onCommitScene(
                        updateSceneNodeTransform(scene, node.id, { [property]: coordinates }),
                        `Edit ${node.id} ${property}`,
                      );
                      return next;
                    }}
                  />
                </CompactField>
              );
            })}
          </CompactFieldGroup>
        </div>
      ))}
    </>
  );
  if (bare) return <div className="joy-code-3d-transform">{content}</div>;
  return (
    <fieldset className="joy-code-3d-section joy-code-3d-transform">
      <legend>Transform</legend>
      {content}
    </fieldset>
  );
}
