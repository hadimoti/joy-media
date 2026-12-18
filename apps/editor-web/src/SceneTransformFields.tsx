import { useEffect, useId, useLayoutEffect, useRef } from 'react';
import {
  updateSceneNodeTransform,
  type SceneDocumentV1,
  type SceneNodeV1,
} from '@joy-media/project-schema';
import { CompactField, CompactFieldGroup } from './components/CompactField.js';

/** Format axis values cleanly so long IEEE-754 floats (e.g. Euler rotations) never overflow the 3-column row. */
export function formatTransformAxisValue(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 1000) / 1000;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

function TransformAxisInput({
  id,
  label,
  nodeId,
  value,
  step,
  onCommit,
  onUndo,
  onRedo,
}: {
  readonly id: string;
  readonly label: string;
  readonly nodeId: string;
  readonly value: number;
  readonly step: number;
  readonly onCommit: (previous: number, next: number) => number;
  readonly onUndo?: () => void;
  readonly onRedo?: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const draftBase = useRef<number | undefined>(undefined);
  const formatted = formatTransformAxisValue(value);

  useLayoutEffect(() => {
    draftBase.current = undefined;
    if (inputRef.current !== null) {
      inputRef.current.value = formatted;
    }
  }, [formatted, nodeId]);

  const finishRef = useRef<(input: HTMLInputElement, commit: boolean) => void>(() => undefined);
  const valueRef = useRef(value);
  valueRef.current = value;

  const finish = (input: HTMLInputElement, commit: boolean) => {
    const previous = draftBase.current;
    if (previous === undefined) return;
    draftBase.current = undefined;
    const next = input.valueAsNumber;
    input.value = formatTransformAxisValue(
      commit && Number.isFinite(next) ? onCommit(previous, next) : value,
    );
  };
  finishRef.current = finish;

  // 3C-05: Native DOM 'change' fires on stepper commits, blur commits, and accessibility/automation commits
  // (unlike React JSX onChange which listens to 'input'). Committing on native 'change' ensures the 3D scene
  // transaction is recorded immediately and draftBase clears so Ctrl+Z undoes cleanly without requiring blur.
  useEffect(() => {
    const input = inputRef.current;
    if (input === null) return;
    const handleNativeChange = () => {
      draftBase.current ??= valueRef.current;
      finishRef.current(input, true);
    };
    input.addEventListener('change', handleNativeChange);
    return () => input.removeEventListener('change', handleNativeChange);
  }, []);

  return (
    <input
      ref={inputRef}
      id={id}
      aria-label={label}
      type="number"
      inputMode="decimal"
      step={step}
      defaultValue={formatted}
      // The browser's live buffer also holds incomplete numbers like "-" and "0.".
      onInput={() => {
        draftBase.current ??= value;
      }}
      onChange={() => {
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
        if (event.nativeEvent.isComposing) return;
        const mod = event.ctrlKey || event.metaKey;
        // 3C-05: Once committed (no active draft), Ctrl/Cmd+Z and Ctrl/Cmd+Y undo/redo the scene transaction.
        if (mod && !event.altKey && draftBase.current === undefined) {
          const lower = event.key.toLowerCase();
          if (lower === 'z' && !event.shiftKey && onUndo !== undefined) {
            event.preventDefault();
            event.stopPropagation();
            onUndo();
            return;
          }
          if (((lower === 'z' && event.shiftKey) || lower === 'y') && onRedo !== undefined) {
            event.preventDefault();
            event.stopPropagation();
            onRedo();
            return;
          }
        }
        if (draftBase.current === undefined) return;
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
  onUndo,
  onRedo,
  bare = false,
}: {
  readonly sceneId: string;
  readonly node: SceneNodeV1;
  readonly readCurrent: () => {
    scene: SceneDocumentV1;
    selectedNodeId: string | undefined;
  };
  readonly onCommitScene: (scene: SceneDocumentV1, label: string) => void;
  readonly onUndo?: () => void;
  readonly onRedo?: () => void;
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
                <CompactField
                  key={axis}
                  controlId={id}
                  label={axis}
                  inlineLabel
                  readableValues={['-0.00']}
                >
                  <TransformAxisInput
                    id={id}
                    label={`${label} ${axis}`}
                    nodeId={node.id}
                    step={step}
                    value={value}
                    {...(onUndo === undefined ? {} : { onUndo })}
                    {...(onRedo === undefined ? {} : { onRedo })}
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
                      if (vector[index] !== previous || Math.abs(next - previous) < 1e-6)
                        return vector[index]!;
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
