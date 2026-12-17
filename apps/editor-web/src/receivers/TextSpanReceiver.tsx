import { useId } from 'react';
import './receivers.css';

export interface InheritedTextStyle {
  readonly fontFamily: string;
  readonly fontSizePx: number;
  readonly fontWeight: number;
  readonly fillColor: string;
  readonly letterSpacingEm: number;
}

export interface TextSpanStyleOverrides {
  readonly fontFamily?: string;
  readonly fontSizePx?: number;
  readonly fontWeight?: number;
  readonly fillColor?: string;
  readonly letterSpacingEm?: number;
}

export interface TextSpanEntry {
  readonly id: string;
  readonly start: number;
  readonly end: number;
  readonly overrides: TextSpanStyleOverrides;
  readonly animationBindingKey?: string;
}

export interface ResolvedTextSpanStyle {
  readonly effective: InheritedTextStyle;
  readonly explicitKeys: readonly (keyof TextSpanStyleOverrides)[];
  readonly inheritedKeys: readonly (keyof TextSpanStyleOverrides)[];
}

const SPAN_KEYS: readonly (keyof TextSpanStyleOverrides)[] = Object.freeze([
  'fontFamily',
  'fontSizePx',
  'fontWeight',
  'fillColor',
  'letterSpacingEm',
]);

/** Resolves inherited vs explicit values for a styled text span (`4D-04`). */
export function resolveSpanEffectiveStyle(
  parent: InheritedTextStyle,
  span: Pick<TextSpanEntry, 'overrides'>,
): ResolvedTextSpanStyle {
  const explicitKeys: (keyof TextSpanStyleOverrides)[] = [];
  const inheritedKeys: (keyof TextSpanStyleOverrides)[] = [];
  for (const key of SPAN_KEYS) {
    if (span.overrides[key] !== undefined) explicitKeys.push(key);
    else inheritedKeys.push(key);
  }
  return Object.freeze({
    effective: Object.freeze({
      fontFamily: span.overrides.fontFamily ?? parent.fontFamily,
      fontSizePx: span.overrides.fontSizePx ?? parent.fontSizePx,
      fontWeight: span.overrides.fontWeight ?? parent.fontWeight,
      fillColor: span.overrides.fillColor ?? parent.fillColor,
      letterSpacingEm: span.overrides.letterSpacingEm ?? parent.letterSpacingEm,
    }),
    explicitKeys: Object.freeze(explicitKeys),
    inheritedKeys: Object.freeze(inheritedKeys),
  });
}

/**
 * Updates parent text properties while strictly preserving every span-specific override
 * and animation binding (`4D-04`).
 */
export function applyParentTextStylePreservingSpans(
  parent: InheritedTextStyle,
  patch: Partial<InheritedTextStyle>,
  spans: readonly TextSpanEntry[],
): {
  readonly parent: InheritedTextStyle;
  readonly spans: readonly TextSpanEntry[];
} {
  return {
    parent: Object.freeze({ ...parent, ...patch }),
    spans: Object.freeze(
      spans.map((span) =>
        Object.freeze({
          ...span,
          overrides: Object.freeze({ ...span.overrides }),
        }),
      ),
    ),
  };
}

/** Clears a single explicit override key on a span so it returns to inheriting from the parent style. */
export function clearSpanOverride(
  span: TextSpanEntry,
  key: keyof TextSpanStyleOverrides,
): TextSpanEntry {
  const nextOverrides: Record<string, unknown> = { ...span.overrides };
  delete nextOverrides[key];
  return Object.freeze({
    ...span,
    overrides: Object.freeze(nextOverrides as TextSpanStyleOverrides),
  });
}

export interface TextSpanReceiverProps {
  readonly text: string;
  readonly parentStyle: InheritedTextStyle;
  readonly span: TextSpanEntry;
  readonly locked?: boolean;
  readonly onCommitSpan: (nextSpan: TextSpanEntry) => void;
}

/**
 * Contextual Inspector receiver for selected text-span overrides & inheritance (`4D-04`).
 * Preserves mixed bidi slices (`dir="auto"`), inherited vs explicit clarity, override clearing,
 * and existing animation binding metadata.
 */
export function TextSpanReceiver({
  text,
  parentStyle,
  span,
  locked = false,
  onCommitSpan,
}: TextSpanReceiverProps) {
  const idPrefix = useId();
  const resolved = resolveSpanEffectiveStyle(parentStyle, span);
  const slice = text.slice(Math.max(0, span.start), Math.max(span.start, span.end));
  const isExplicit = (key: keyof TextSpanStyleOverrides) => span.overrides[key] !== undefined;

  const setOverride = <K extends keyof TextSpanStyleOverrides>(
    key: K,
    value: TextSpanStyleOverrides[K],
  ) => {
    if (locked) return;
    onCommitSpan(
      Object.freeze({
        ...span,
        overrides: Object.freeze({
          ...span.overrides,
          [key]: value,
        }),
      }),
    );
  };

  return (
    <div
      className="joy-receiver-stack"
      data-receiver="inspector.text-span"
      data-span-id={span.id}
      data-span-range={`${span.start}:${span.end}`}
      data-animation-binding={span.animationBindingKey}
    >
      <div className="joy-receiver-field">
        <span className="joy-receiver-label">Selected Span</span>
        <span className="joy-receiver-hint" dir="auto" data-testid="text-span-slice">
          {slice}
        </span>
      </div>

      <div className="joy-receiver-row-2">
        <div className="joy-receiver-field">
          <label className="joy-receiver-label" htmlFor={`${idPrefix}-size`}>
            Size ({isExplicit('fontSizePx') ? 'Override' : 'Inherited'})
          </label>
          <input
            id={`${idPrefix}-size`}
            type="number"
            className="joy-receiver-input"
            min={8}
            max={400}
            disabled={locked}
            value={resolved.effective.fontSizePx}
            onChange={(event) => {
              const parsed = Number(event.target.value);
              if (Number.isFinite(parsed) && parsed >= 8 && parsed <= 400) {
                setOverride('fontSizePx', Math.round(parsed));
              }
            }}
          />
          {isExplicit('fontSizePx') && (
            <button
              type="button"
              className="joy-receiver-btn"
              disabled={locked}
              onClick={() => onCommitSpan(clearSpanOverride(span, 'fontSizePx'))}
            >
              Clear size override
            </button>
          )}
        </div>

        <div className="joy-receiver-field">
          <label className="joy-receiver-label" htmlFor={`${idPrefix}-color`}>
            Color ({isExplicit('fillColor') ? 'Override' : 'Inherited'})
          </label>
          <input
            id={`${idPrefix}-color`}
            type="text"
            className="joy-receiver-input"
            disabled={locked}
            value={resolved.effective.fillColor}
            onChange={(event) => setOverride('fillColor', event.target.value)}
          />
          {isExplicit('fillColor') && (
            <button
              type="button"
              className="joy-receiver-btn"
              disabled={locked}
              onClick={() => onCommitSpan(clearSpanOverride(span, 'fillColor'))}
            >
              Clear color override
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
