import { useId, useState } from 'react';
import { SectionAccordion } from '../components/SectionAccordion.js';
import './TextTypographyReceiver.css';

export interface ProjectFontDeclaration {
  readonly family: string;
  readonly assetId: string;
  readonly sha256: string;
  readonly projectId: string;
  readonly available?: boolean;
}

export interface TextTypographyValue {
  readonly fontFamily: string;
  readonly fallbackFamily: string;
  readonly fontSizePx: number;
  readonly fontWeight: number;
  readonly lineHeight: number;
  readonly letterSpacingPx: number;
  readonly align: 'start' | 'center' | 'end';
}

export const BUILTIN_TEXT_FONT_FAMILIES: readonly string[] = [
  'Inter',
  'Vazirmatn',
  'Space Grotesk',
  'IBM Plex Sans',
  'Georgia',
  'JetBrains Mono',
];

export const TEXT_FONT_WEIGHTS: readonly { readonly value: number; readonly label: string }[] = [
  { value: 300, label: 'Light (300)' },
  { value: 400, label: 'Regular (400)' },
  { value: 500, label: 'Medium (500)' },
  { value: 600, label: 'Semibold (600)' },
  { value: 700, label: 'Bold (700)' },
  { value: 800, label: 'ExtraBold (800)' },
];

export const DEFAULT_TEXT_TYPOGRAPHY: TextTypographyValue = {
  fontFamily: 'Inter',
  fallbackFamily: 'sans-serif',
  fontSizePx: 64,
  fontWeight: 600,
  lineHeight: 1.2,
  letterSpacingPx: 0,
  align: 'center',
};

/**
 * Resolves the effective CSS font stack for a text object while preserving
 * project-scoped font identity and graceful fallback if an imported font is missing.
 */
export function resolveTextFontStack(
  typography: TextTypographyValue,
  projectId: string,
  projectFonts: readonly ProjectFontDeclaration[],
): {
  readonly cssFontFamily: string;
  readonly matchedProjectFont?: ProjectFontDeclaration;
  readonly missingImportedFont: boolean;
} {
  const scopedFonts = projectFonts.filter((font) => font.projectId === projectId);
  const matched = scopedFonts.find((font) => font.family === typography.fontFamily);
  if (matched !== undefined) {
    const missing = matched.available === false;
    return {
      cssFontFamily: missing
        ? typography.fallbackFamily
        : `"${matched.family}", ${typography.fallbackFamily}`,
      matchedProjectFont: matched,
      missingImportedFont: missing,
    };
  }
  const isBuiltin = BUILTIN_TEXT_FONT_FAMILIES.includes(typography.fontFamily);
  return {
    cssFontFamily: isBuiltin
      ? `"${typography.fontFamily}", ${typography.fallbackFamily}`
      : typography.fallbackFamily,
    missingImportedFont: !isBuiltin,
  };
}

/** Serializes project-scoped font declarations strictly attached to `projectId`. */
export function serializeProjectFontDeclarations(
  projectId: string,
  fonts: readonly ProjectFontDeclaration[],
): Readonly<Record<string, { readonly assetId: string; readonly sha256: string }>> {
  const result: Record<string, { readonly assetId: string; readonly sha256: string }> = {};
  for (const font of fonts) {
    if (font.projectId !== projectId) continue;
    result[font.family] = { assetId: font.assetId, sha256: font.sha256 };
  }
  return result;
}

/** Restores project-scoped font declarations on project reopen. */
export function deserializeProjectFontDeclarations(
  projectId: string,
  persisted:
    Readonly<Record<string, { readonly assetId: string; readonly sha256: string }>> | undefined,
  availableAssetIds?: ReadonlySet<string>,
): readonly ProjectFontDeclaration[] {
  if (persisted === undefined) return [];
  return Object.entries(persisted).map(([family, ref]) => ({
    family,
    assetId: ref.assetId,
    sha256: ref.sha256,
    projectId,
    available: availableAssetIds === undefined ? true : availableAssetIds.has(ref.assetId),
  }));
}

export interface TextTypographyReceiverProps {
  readonly objectId: string;
  readonly projectId: string;
  readonly value: TextTypographyValue;
  readonly projectFonts: readonly ProjectFontDeclaration[];
  readonly onChange: (objectId: string, next: TextTypographyValue, label: string) => void;
  readonly onImportFont?: (projectId: string) => void;
  readonly defaultOpen?: boolean;
}

/**
 * Full-width two-up Typography & Project Font Import receiver (4D-02).
 */
export function TextTypographyReceiver({
  objectId,
  projectId,
  value,
  projectFonts,
  onChange,
  onImportFont,
  defaultOpen = true,
}: TextTypographyReceiverProps) {
  const idPrefix = useId();
  const [open, setOpen] = useState(defaultOpen);
  const scopedFonts = projectFonts.filter((font) => font.projectId === projectId);
  const resolution = resolveTextFontStack(value, projectId, scopedFonts);
  const allFamilies = [
    ...BUILTIN_TEXT_FONT_FAMILIES,
    ...scopedFonts
      .map((f) => f.family)
      .filter((name) => !BUILTIN_TEXT_FONT_FAMILIES.includes(name)),
  ];

  const update = (patch: Partial<TextTypographyValue>, label: string) => {
    onChange(objectId, { ...value, ...patch }, label);
  };

  return (
    <SectionAccordion
      title="Typography"
      summary={`${value.fontFamily} · ${value.fontSizePx}px`}
      anchorId="inspector-text-typography"
      open={open}
      onOpenChange={setOpen}
    >
      <div
        className="text-typography-receiver"
        data-text-object-id={objectId}
        data-resolved-font-stack={resolution.cssFontFamily}
      >
        <div className="text-receiver-action-row">
          <label className="text-receiver-field" htmlFor={`${idPrefix}-family`}>
            <span>Font</span>
            <select
              id={`${idPrefix}-family`}
              aria-label="Font family"
              value={value.fontFamily}
              onChange={(event) =>
                update({ fontFamily: event.currentTarget.value }, 'Change font family')
              }
            >
              {allFamilies.map((family) => (
                <option key={family} value={family}>
                  {family}
                </option>
              ))}
            </select>
          </label>
          {onImportFont !== undefined && (
            <button
              type="button"
              className="text-receiver-btn"
              aria-label="Import project font"
              onClick={() => onImportFont(projectId)}
            >
              Import Font
            </button>
          )}
        </div>

        {resolution.missingImportedFont && (
          <p className="text-receiver-fallback-note" role="status">
            Font unavailable — using fallback {value.fallbackFamily}.
          </p>
        )}

        <div className="text-receiver-two-up">
          <label className="text-receiver-field" htmlFor={`${idPrefix}-size`}>
            <span>Size (px)</span>
            <input
              id={`${idPrefix}-size`}
              type="number"
              aria-label="Font size"
              min={8}
              max={600}
              step={1}
              value={value.fontSizePx}
              onChange={(event) => {
                const n = Number(event.currentTarget.value);
                if (Number.isFinite(n) && n >= 8) update({ fontSizePx: n }, 'Change font size');
              }}
            />
          </label>
          <label className="text-receiver-field" htmlFor={`${idPrefix}-weight`}>
            <span>Weight</span>
            <select
              id={`${idPrefix}-weight`}
              aria-label="Font weight"
              value={value.fontWeight}
              onChange={(event) => {
                const w = Number(event.currentTarget.value);
                if (Number.isFinite(w)) update({ fontWeight: w }, 'Change font weight');
              }}
            >
              {TEXT_FONT_WEIGHTS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="text-receiver-two-up">
          <label className="text-receiver-field" htmlFor={`${idPrefix}-line-height`}>
            <span>Line height</span>
            <input
              id={`${idPrefix}-line-height`}
              type="number"
              aria-label="Line height"
              min={0.6}
              max={4}
              step={0.05}
              value={value.lineHeight}
              onChange={(event) => {
                const n = Number(event.currentTarget.value);
                if (Number.isFinite(n) && n > 0) update({ lineHeight: n }, 'Change line height');
              }}
            />
          </label>
          <label className="text-receiver-field" htmlFor={`${idPrefix}-tracking`}>
            <span>Tracking (px)</span>
            <input
              id={`${idPrefix}-tracking`}
              type="number"
              aria-label="Letter spacing"
              min={-20}
              max={100}
              step={0.5}
              value={value.letterSpacingPx}
              onChange={(event) => {
                const n = Number(event.currentTarget.value);
                if (Number.isFinite(n)) update({ letterSpacingPx: n }, 'Change letter spacing');
              }}
            />
          </label>
        </div>

        <div className="text-receiver-align-group" role="radiogroup" aria-label="Text alignment">
          {(['start', 'center', 'end'] as const).map((align) => (
            <button
              key={align}
              type="button"
              role="radio"
              aria-checked={value.align === align}
              className="text-receiver-align-btn"
              onClick={() => update({ align }, `Align text ${align}`)}
            >
              {align[0]!.toUpperCase() + align.slice(1)}
            </button>
          ))}
        </div>
      </div>
    </SectionAccordion>
  );
}
