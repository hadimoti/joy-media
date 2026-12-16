import {
  Children,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { CloseIcon } from '../icons.js';
import { usePopupsClosedWhile } from '../popup-manager.js';
import { compactFieldRows, compactGroupMinimum } from './compact-field-layout.js';

export interface CompactFieldProps {
  readonly label: string;
  readonly controlId: string;
  readonly children: ReactNode;
  readonly unit?: string;
  readonly actions?: ReactNode;
  readonly inlineLabel?: boolean;
  readonly secondary?: ReactNode;
  /** Additional valid values, such as numeric limits, that must remain readable. */
  readonly readableValues?: readonly string[];
}

export function CompactField({
  label,
  controlId,
  children,
  unit,
  actions,
  inlineLabel = false,
  secondary,
  readableValues,
}: CompactFieldProps) {
  return (
    <div
      className={`compact-field${inlineLabel ? ' compact-field-inline' : ''}`}
      data-compact-readable-values={readableValues?.join('\n')}
    >
      <label className="compact-field-label" htmlFor={controlId} dir="auto">
        {label}
      </label>
      <div className="compact-field-control">
        <div className="compact-field-input">{children}</div>
        {unit !== undefined && <bdi className="compact-field-unit">{unit}</bdi>}
        {actions !== undefined && <div className="compact-field-actions">{actions}</div>}
      </div>
      {secondary !== undefined && <div className="compact-field-secondary">{secondary}</div>}
    </div>
  );
}

function ExpandGroupIcon() {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6 2.5H2.5V6M10 2.5h3.5V6M2.5 10v3.5H6M10 13.5h3.5V10" />
      <path d="m2.5 2.5 4 4m7-4-4 4m-7 7 4-4m7 4-4-4" />
    </svg>
  );
}

const px = (value: string) => Number.parseFloat(value) || 0;

function textWidth(text: string, element: Element, context: CanvasRenderingContext2D): number {
  const style = getComputedStyle(element);
  // Canvas omits CSS numeric variants. Measure tabular digits with the font's
  // zero advance (the CSS ch unit) so runs of narrow digits still fit.
  const sample = style.fontVariantNumeric?.includes('tabular-nums')
    ? text.replace(/[0-9]/gu, '0')
    : text;
  context.font = style.font || `${style.fontSize} ${style.fontFamily}`;
  return (
    context.measureText(sample).width +
    Math.max(0, Array.from(text).length - 1) * px(style.letterSpacing)
  );
}

function inlineBox(style: CSSStyleDeclaration): number {
  return (
    px(style.paddingInlineStart) +
    px(style.paddingInlineEnd) +
    px(style.borderInlineStartWidth) +
    px(style.borderInlineEndWidth)
  );
}

function measureField(field: HTMLElement, context: CanvasRenderingContext2D): number {
  const label = field.querySelector('.compact-field-label');
  const control = field.querySelector<
    HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLElement
  >('input, select, textarea, [role="combobox"]');
  let width = label ? textWidth(label.textContent ?? '', label, context) : 0;
  if (control) {
    const style = getComputedStyle(control);
    const isCombobox = control.getAttribute('role') === 'combobox';
    const samples = [...(field.dataset.compactReadableValues?.split('\n') ?? [])];
    if (control instanceof HTMLSelectElement) {
      samples.push(control.value, ...Array.from(control.options, (option) => option.label));
    } else if (isCombobox) {
      samples.push(
        control.textContent?.trim() ?? '',
        ...(control.dataset.selectOptions?.split('\n') ?? []),
      );
    } else if (control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement) {
      samples.push(control.value, control.placeholder);
      if (control instanceof HTMLInputElement && control.type === 'number') {
        samples.push(control.min, control.max, '0000');
      }
    }
    const valueWidth = Math.max(0, ...samples.map((sample) => textWidth(sample, control, context)));
    // Native select and custom combobox arrows are an affordance, not part of the measured option text.
    const arrow =
      control instanceof HTMLSelectElement || isCombobox
        ? px(style.getPropertyValue('--compact-select-arrow-space')) || 20
        : 0;
    let controlWidth = Math.max(px(style.minWidth), valueWidth + inlineBox(style) + arrow + 2);
    const wrapper = field.querySelector('.compact-field-control');
    const gap = wrapper ? px(getComputedStyle(wrapper).columnGap) : 0;
    const unit = field.querySelector('.compact-field-unit');
    if (unit) controlWidth += textWidth(unit.textContent ?? '', unit, context) + gap;
    const actions = field.querySelector('.compact-field-actions');
    if (actions) {
      const buttons = Array.from(actions.querySelectorAll<HTMLElement>('button, [role="button"]'));
      controlWidth +=
        buttons.reduce((sum, button) => {
          const buttonStyle = getComputedStyle(button);
          const labelWidth = textWidth(button.textContent?.trim() ?? '', button, context);
          return (
            sum +
            Math.max(
              28,
              px(buttonStyle.minWidth),
              button.getBoundingClientRect().width,
              labelWidth + inlineBox(buttonStyle),
            )
          );
        }, 0) +
        Math.max(0, buttons.length - 1) * px(getComputedStyle(actions).columnGap) +
        gap;
    }
    width = field.classList.contains('compact-field-inline')
      ? width + px(getComputedStyle(field).columnGap) + controlWidth
      : Math.max(width, controlWidth);
  }
  return Math.ceil(width + inlineBox(getComputedStyle(field)));
}

interface GroupMeasurement {
  readonly widths: readonly number[];
  readonly minimum: number;
  readonly available: number;
}

export interface CompactFieldGroupProps {
  readonly label: string;
  /** Each direct child is one CompactField; conditional absent fields are omitted. */
  readonly children: ReactNode;
  readonly className?: string;
}

/**
 * One mounted control tree serves both the inline row and the wider sheet.
 * Native top-layer presentation escapes dock clipping without a portal/remount,
 * and leaves Escape's default action to the focused control before dialog cancel.
 */
export function CompactFieldGroup({ label, children, className = '' }: CompactFieldGroupProps) {
  const groupRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const expandRef = useRef<HTMLButtonElement>(null);
  const modalRef = useRef(false);
  const contextRef = useRef<CanvasRenderingContext2D | null>(null);
  const composingRef = useRef(false);
  const titleId = useId();
  const fields = Children.toArray(children);
  const rows = useMemo(() => compactFieldRows(fields.length), [fields.length]);
  const [expanded, setExpanded] = useState(false);
  const [measurement, setMeasurement] = useState<GroupMeasurement>({
    widths: [],
    minimum: 0,
    available: 0,
  });
  const narrow = measurement.available > 0 && measurement.available < measurement.minimum;
  usePopupsClosedWhile(expanded);

  const measure = useCallback(() => {
    const group = groupRef.current;
    const dialog = dialogRef.current;
    if (!group || !dialog) return;
    contextRef.current ??= document.createElement('canvas').getContext('2d');
    const context = contextRef.current;
    if (!context) return;
    const fieldNodes = Array.from(dialog.querySelectorAll<HTMLElement>('.compact-field'));
    const widths = fieldNodes.map((field) => measureField(field, context));
    const firstRow = dialog.querySelector('.compact-field-group-row');
    const gap = firstRow ? px(getComputedStyle(firstRow).columnGap) : 0;
    const minimum = compactGroupMinimum(widths, rows, gap);
    const groupStyle = getComputedStyle(group);
    const available = Math.max(
      0,
      Math.floor(
        group.clientWidth - px(groupStyle.paddingInlineStart) - px(groupStyle.paddingInlineEnd),
      ),
    );
    setMeasurement((previous) =>
      previous.minimum === minimum &&
      previous.available === available &&
      previous.widths.length === widths.length &&
      previous.widths.every((width, index) => width === widths[index])
        ? previous
        : { widths, minimum, available },
    );
    // A resize during typing widens the same editor instead of hiding the draft.
    if (
      !modalRef.current &&
      available > 0 &&
      available < minimum &&
      dialog.contains(document.activeElement)
    ) {
      setExpanded(true);
    }
  }, [rows]);

  useLayoutEffect(measure);
  useEffect(() => {
    const group = groupRef.current;
    if (!group) return;
    const observer = new ResizeObserver(measure);
    observer.observe(group);
    window.addEventListener('resize', measure);
    document.fonts?.addEventListener('loadingdone', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
      document.fonts?.removeEventListener('loadingdone', measure);
    };
  }, [measure]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (expanded && !modalRef.current) {
      const active =
        document.activeElement instanceof HTMLElement && dialog.contains(document.activeElement)
          ? document.activeElement
          : null;
      const hadAutofocus = active?.hasAttribute('autofocus') ?? false;
      // showModal chooses the active editor itself, avoiding an intermediate blur/commit.
      if (active && !hadAutofocus) active.setAttribute('autofocus', '');
      if (dialog.open) dialog.close();
      dialog.showModal();
      modalRef.current = true;
      if (active && !hadAutofocus) active.removeAttribute('autofocus');
      (
        active ??
        dialog.querySelector<HTMLElement>(
          'input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [role="combobox"]:not([disabled]):not([aria-disabled="true"])',
        ) ??
        dialog.querySelector<HTMLElement>('button')
      )?.focus({ preventScroll: true });
    } else if (!expanded) {
      if (modalRef.current) {
        const active =
          document.activeElement instanceof HTMLElement && dialog.contains(document.activeElement)
            ? document.activeElement
            : null;
        dialog.close();
        modalRef.current = false;
        if (!narrow) {
          dialog.open = true;
          active?.focus({ preventScroll: true });
        } else {
          expandRef.current?.focus({ preventScroll: true });
        }
      } else if (narrow) {
        if (dialog.open) dialog.close();
      } else {
        // Attribute opening is intentional: an inline group must never steal focus.
        dialog.open = true;
      }
    }
  }, [expanded, narrow]);

  useEffect(() => {
    const dialog = dialogRef.current;
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);

  let offset = 0;
  const contentRows = rows.map((count, row) => {
    const start = offset;
    offset += count;
    const widths = measurement.widths.slice(start, offset);
    const columns =
      widths.length === count
        ? widths.map((width) => `minmax(${width}px, 1fr)`).join(' ')
        : `repeat(${count}, minmax(0, 1fr))`;
    return (
      <div className="compact-field-group-row" key={row} style={{ gridTemplateColumns: columns }}>
        {fields.slice(start, offset)}
      </div>
    );
  });

  return (
    <div
      ref={groupRef}
      className={`compact-field-group ${className}`.trim()}
      data-compact-layout={rows.join('+')}
      data-compact-min-width={measurement.minimum}
      data-compact-available-width={measurement.available}
      data-compact-fallback={narrow ? 'true' : 'false'}
      data-compact-expanded={expanded ? 'true' : 'false'}
      style={{ '--compact-group-min-width': `${measurement.minimum}px` } as CSSProperties}
    >
      <div className="compact-field-group-fallback" hidden={!narrow || expanded}>
        <span dir="auto">{label}</span>
        <button
          ref={expandRef}
          type="button"
          className="compact-field-group-action"
          aria-label={`Expand ${label}`}
          title={`Expand ${label}`}
          aria-haspopup="dialog"
          aria-expanded={expanded}
          onClick={() => setExpanded(true)}
        >
          <ExpandGroupIcon />
        </button>
      </div>
      <dialog
        ref={dialogRef}
        className={`compact-field-group-dialog${expanded ? ' is-expanded' : ''}`}
        role={expanded ? 'dialog' : 'group'}
        aria-label={expanded ? undefined : label}
        aria-labelledby={expanded ? titleId : undefined}
        aria-modal={expanded ? true : undefined}
        onInputCapture={measure}
        onChangeCapture={measure}
        onKeyDown={(event) => {
          if (expanded) event.stopPropagation();
        }}
        onKeyUp={(event) => {
          if (expanded) event.stopPropagation();
        }}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
          measure();
        }}
        onCancel={(event) => {
          event.preventDefault();
          if (!composingRef.current) setExpanded(false);
        }}
      >
        <div className="compact-field-group-header" hidden={!expanded}>
          <span id={titleId} dir="auto">
            {label}
          </span>
          <button
            type="button"
            className="compact-field-group-action"
            aria-label={`Close ${label}`}
            title={`Close ${label}`}
            onClick={() => setExpanded(false)}
          >
            <CloseIcon />
          </button>
        </div>
        <div className="compact-field-group-content">{contentRows}</div>
      </dialog>
    </div>
  );
}
