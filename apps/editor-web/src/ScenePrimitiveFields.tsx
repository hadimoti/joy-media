import { useId, useState, type ReactNode } from 'react';
import type { ScenePrimitiveSpecV1 } from '@joy-media/project-schema';
import { CompactField, CompactFieldGroup } from './components/CompactField.js';

function Dimension({
  id,
  label,
  name,
  value,
  onChange,
  min,
  max,
  step = 0.1,
  actions,
}: {
  readonly id: string;
  readonly label: string;
  readonly name: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly min: number;
  readonly max?: number;
  readonly step?: number;
  readonly actions?: ReactNode;
}) {
  return (
    <CompactField label={label} controlId={id} inlineLabel actions={actions}>
      <input
        id={id}
        aria-label={name}
        inputMode="decimal"
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    </CompactField>
  );
}

function positiveDimension(text: string, fallback: number): number {
  const value = Number(text);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function radius(text: string): number {
  const result = Number(text);
  return Math.max(0, Number.isFinite(result) ? result : 0.5);
}

export function ScenePrimitiveFields({
  onAdd,
  bare = false,
}: {
  readonly onAdd: (spec: ScenePrimitiveSpecV1) => void;
  readonly bare?: boolean;
}) {
  const prefix = useId();
  const [cube, setCube] = useState({ width: '1', height: '1', depth: '1' });
  const [cylinder, setCylinder] = useState({
    radiusTop: '0.5',
    radiusBottom: '0.5',
    height: '1.5',
    segments: '24',
  });
  const addCube = () =>
    onAdd({
      kind: 'cube',
      width: positiveDimension(cube.width, 1),
      height: positiveDimension(cube.height, 1),
      depth: positiveDimension(cube.depth, 1),
    });
  const addCylinder = () => {
    const segments = Number(cylinder.segments);
    onAdd({
      kind: 'cylinder',
      radiusTop: radius(cylinder.radiusTop),
      radiusBottom: radius(cylinder.radiusBottom),
      height: positiveDimension(cylinder.height, 1.5),
      radialSegments: Math.max(
        3,
        Math.min(128, Math.round(Number.isFinite(segments) ? segments : 24)),
      ),
    });
  };
  const content = (
    <>
      <CompactFieldGroup label="Cube dimensions">
        {(
          [
            ['width', 'W'],
            ['height', 'H'],
            ['depth', 'D'],
          ] as const
        ).map(([field, label]) => (
          <Dimension
            key={field}
            id={`${prefix}-cube-${field}`}
            label={label}
            name={`Cube ${field}`}
            value={cube[field]}
            onChange={(value) => setCube((current) => ({ ...current, [field]: value }))}
            min={0.05}
            actions={
              field === 'depth' ? (
                <button
                  type="button"
                  className="joy-code-3d-btn"
                  aria-label="Add cube"
                  onClick={addCube}
                >
                  + Cube
                </button>
              ) : undefined
            }
          />
        ))}
      </CompactFieldGroup>
      <CompactFieldGroup label="Cylinder dimensions">
        {(
          [
            ['radiusTop', 'R1', 'radius top'],
            ['radiusBottom', 'R2', 'radius bottom'],
            ['height', 'H', 'height'],
          ] as const
        ).map(([field, label, name]) => (
          <Dimension
            key={field}
            id={`${prefix}-cylinder-${field}`}
            label={label}
            name={`Cylinder ${name}`}
            value={cylinder[field]}
            onChange={(value) => setCylinder((current) => ({ ...current, [field]: value }))}
            min={field === 'height' ? 0.05 : 0}
          />
        ))}
        <Dimension
          id={`${prefix}-cylinder-segments`}
          label="Seg"
          name="Cylinder radial segments"
          value={cylinder.segments}
          onChange={(value) => setCylinder((current) => ({ ...current, segments: value }))}
          min={3}
          max={128}
          step={1}
          actions={
            <button
              type="button"
              className="joy-code-3d-btn"
              aria-label="Add cylinder"
              onClick={addCylinder}
            >
              + Cylinder
            </button>
          }
        />
      </CompactFieldGroup>
      <div className="joy-code-3d-primitive-actions">
        <button
          type="button"
          className="joy-code-3d-btn"
          aria-label="Add plane"
          onClick={() => onAdd({ kind: 'plane', width: 2, height: 2 })}
        >
          + Plane
        </button>
        <button
          type="button"
          className="joy-code-3d-btn"
          aria-label="Add sphere"
          onClick={() =>
            onAdd({ kind: 'sphere', radius: 0.75, widthSegments: 16, heightSegments: 12 })
          }
        >
          + Sphere
        </button>
      </div>
    </>
  );
  if (bare) return <div className="joy-code-3d-primitives">{content}</div>;
  return (
    <fieldset className="joy-code-3d-section joy-code-3d-primitives">
      <legend>Primitives</legend>
      {content}
    </fieldset>
  );
}
