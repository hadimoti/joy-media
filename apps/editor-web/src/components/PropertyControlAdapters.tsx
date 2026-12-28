import {
  useEffect,
  useLayoutEffect,
  useRef,
  type ChangeEvent,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import {
  TransientPropertyInteraction,
  type PropertyInteractionHost,
} from '../property-interaction.js';
import { useNumberScrub } from './useNumberScrub.js';

export interface TransientControlAdapter<T> {
  readonly begin: () => void;
  readonly preview: (value: T) => void;
  readonly commit: () => void;
  readonly cancel: () => void;
}

/**
 * Maps a DOM gesture to the shared interaction protocol. It is intentionally
 * value-generic: compound vector/color controls pass their complete snapshot,
 * so a coordinated edit remains one durable undo command.
 */
export function createTransientControlAdapter<T>(
  interaction: TransientPropertyInteraction<T>,
  label: string,
): TransientControlAdapter<T> {
  const begin = () => {
    if (!interaction.active) interaction.begin();
  };

  return {
    begin,
    preview: (value) => {
      begin();
      interaction.update(value);
    },
    commit: () => {
      if (interaction.active) interaction.commit(label);
    },
    cancel: () => {
      if (interaction.active) interaction.cancel();
    },
  };
}

/**
 * React-safe factory for an adapter. Hosts may close over current editor state;
 * the controller always reads the latest host while retaining the gesture's
 * initial snapshot until commit or Escape.
 */
export function useTransientPropertyControl<T>(
  host: PropertyInteractionHost<T>,
  label: string,
  targetKey?: string,
): TransientControlAdapter<T> {
  const hostRef = useRef(host);
  const labelRef = useRef(label);
  const targetKeyRef = useRef(targetKey);
  if (targetKeyRef.current === targetKey) {
    hostRef.current = host;
    labelRef.current = label;
  }

  const interactionRef = useRef<TransientPropertyInteraction<T> | undefined>(undefined);
  if (interactionRef.current === undefined) {
    interactionRef.current = new TransientPropertyInteraction<T>({
      read: () => hostRef.current.read(),
      preview: (value) => hostRef.current.preview(value),
      restore: (value) => hostRef.current.restore(value),
      commit: (change) => hostRef.current.commit(change),
    });
  }

  useLayoutEffect(() => {
    targetKeyRef.current = targetKey;
    hostRef.current = host;
    labelRef.current = label;
  });

  useLayoutEffect(
    () => () => {
      if (interactionRef.current?.active) {
        interactionRef.current.commit(labelRef.current);
      }
    },
    [targetKey],
  );

  const adapterRef = useRef<TransientControlAdapter<T> | undefined>(undefined);
  if (adapterRef.current === undefined) {
    adapterRef.current = createTransientControlAdapter(interactionRef.current, labelRef.current);
  }
  return {
    ...adapterRef.current,
    commit: () => {
      if (interactionRef.current?.active) interactionRef.current.commit(labelRef.current);
    },
  };
}

function cancelOnEscape<T>(event: KeyboardEvent<HTMLElement>, adapter: TransientControlAdapter<T>) {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  adapter.cancel();
  event.currentTarget.blur();
}

function commitOnEnter<T>(event: KeyboardEvent<HTMLElement>, adapter: TransientControlAdapter<T>) {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  adapter.commit();
  event.currentTarget.blur();
}

export interface NumericPropertyControlProps {
  readonly id: string;
  readonly value: number;
  readonly adapter: TransientControlAdapter<number>;
  readonly ariaLabel: string;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly step?: number | 'any' | undefined;
  readonly scrubStep?: number | undefined;
  readonly disabled?: boolean | undefined;
  readonly scrub?: boolean | undefined;
  readonly preserveNativeDraft?: boolean | undefined;
}

export function NumericPropertyControl({
  id,
  value,
  adapter,
  ariaLabel,
  min,
  max,
  step,
  scrubStep,
  disabled = false,
  scrub = false,
  preserveNativeDraft = false,
}: NumericPropertyControlProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const nativeDraft = useRef(false);
  // An uncontrolled number input keeps Chromium's incomplete sign and decimal buffer.
  useLayoutEffect(() => {
    if (preserveNativeDraft && !nativeDraft.current && inputRef.current !== null) {
      inputRef.current.value = String(value);
    }
  }, [preserveNativeDraft, value]);

  const scrubBindings = useNumberScrub({
    value,
    adapter,
    min,
    max,
    step: scrubStep ?? (typeof step === 'number' ? step : 1),
    disabled,
  });
  const preview = (event: ChangeEvent<HTMLInputElement>) => {
    if (preserveNativeDraft) nativeDraft.current = true;
    const next = event.currentTarget.valueAsNumber;
    if (!Number.isFinite(next)) return;
    adapter.begin();
    adapter.preview(next);
  };
  const commitOrCancelDraft = (input: HTMLInputElement) => {
    nativeDraft.current = false;
    const next = input.valueAsNumber;
    const invalid =
      !Number.isFinite(next) ||
      (min !== undefined && next < min) ||
      (max !== undefined && next > max) ||
      input.validity.stepMismatch;
    if (invalid) adapter.cancel();
    else adapter.commit();
    if (preserveNativeDraft) input.value = String(value);
  };
  return (
    <input
      ref={inputRef}
      id={id}
      className="property-control-input"
      type="number"
      aria-label={ariaLabel}
      min={min}
      max={max}
      step={step}
      {...(preserveNativeDraft ? { defaultValue: value } : { value })}
      disabled={disabled}
      style={{ cursor: scrub ? scrubBindings.cursorStyle : undefined }}
      onChange={preview}
      onBlur={(event) => commitOrCancelDraft(event.currentTarget)}
      onPointerDown={scrub ? scrubBindings.onPointerDown : undefined}
      onPointerMove={
        scrub
          ? (event) => {
              scrubBindings.onPointerMove(event);
              if (preserveNativeDraft && event.defaultPrevented) nativeDraft.current = false;
            }
          : undefined
      }
      onPointerUp={scrub ? scrubBindings.onPointerUp : undefined}
      onPointerCancel={scrub ? scrubBindings.onPointerCancel : undefined}
      onLostPointerCapture={scrub ? scrubBindings.onLostPointerCapture : undefined}
      onClickCapture={scrub ? scrubBindings.onClickCapture : undefined}
      onKeyDown={(event) => {
        const handled = scrub && scrubBindings.onKeyDown(event);
        if (!handled && (!preserveNativeDraft || nativeDraft.current)) {
          cancelOnEscape(event, adapter);
        }
        if (event.key === 'Enter') {
          event.preventDefault();
          if (document.activeElement === event.currentTarget) {
            event.currentTarget.blur();
          } else {
            commitOrCancelDraft(event.currentTarget);
          }
        }
      }}
    />
  );
}

export interface SliderPropertyControlProps {
  readonly value: number;
  readonly adapter: TransientControlAdapter<number>;
  readonly ariaLabel: string;
  readonly min: number;
  readonly max: number;
  readonly step?: number | undefined;
  readonly disabled?: boolean | undefined;
  readonly title?: string | undefined;
  readonly className?: string | undefined;
}

const SLIDER_STEP_KEYS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

export function SliderPropertyControl({
  value,
  adapter,
  ariaLabel,
  min,
  max,
  step,
  disabled = false,
  title,
  className = 'property-control-slider',
}: SliderPropertyControlProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const adapterRef = useRef(adapter);
  adapterRef.current = adapter;
  const cleanupWindowPointerRef = useRef<(() => void) | null>(null);

  const detachWindowPointer = () => {
    cleanupWindowPointerRef.current?.();
    cleanupWindowPointerRef.current = null;
  };

  useEffect(() => {
    const element = inputRef.current;
    if (element === null) return;
    const onNativeChange = () => {
      detachWindowPointer();
      adapterRef.current.commit();
    };
    element.addEventListener('change', onNativeChange);
    return () => {
      element.removeEventListener('change', onNativeChange);
      detachWindowPointer();
    };
  }, []);

  const begin = (_event: PointerEvent<HTMLInputElement>) => {
    detachWindowPointer();
    adapterRef.current.begin();
    const onWindowUp = () => {
      detachWindowPointer();
      adapterRef.current.commit();
    };
    const onWindowCancel = () => {
      detachWindowPointer();
      adapterRef.current.cancel();
    };
    window.addEventListener('pointerup', onWindowUp);
    window.addEventListener('pointercancel', onWindowCancel);
    cleanupWindowPointerRef.current = () => {
      window.removeEventListener('pointerup', onWindowUp);
      window.removeEventListener('pointercancel', onWindowCancel);
    };
  };
  return (
    <input
      ref={inputRef}
      {...(className === '' ? {} : { className })}
      type="range"
      aria-label={ariaLabel}
      title={title}
      min={min}
      max={max}
      {...(step === undefined ? {} : { step })}
      value={value}
      disabled={disabled}
      onFocus={() => adapterRef.current.begin()}
      onPointerDown={begin}
      onPointerUp={() => {
        detachWindowPointer();
        adapterRef.current.commit();
      }}
      onPointerCancel={() => {
        detachWindowPointer();
        adapterRef.current.cancel();
      }}
      onChange={(event) => {
        const next = event.currentTarget.valueAsNumber;
        if (Number.isFinite(next)) adapterRef.current.preview(next);
      }}
      onBlur={() => {
        detachWindowPointer();
        adapterRef.current.commit();
      }}
      onKeyDown={(event) => {
        cancelOnEscape(event, adapterRef.current);
        commitOnEnter(event, adapterRef.current);
      }}
      onKeyUp={(event) => {
        if (SLIDER_STEP_KEYS.has(event.key)) {
          adapterRef.current.commit();
        }
      }}
    />
  );
}

export interface ColorPropertyControlProps {
  readonly id: string;
  readonly value: string;
  readonly adapter: TransientControlAdapter<string>;
  readonly ariaLabel: string;
  readonly disabled?: boolean | undefined;
}

export function ColorPropertyControl({
  id,
  value,
  adapter,
  ariaLabel,
  disabled = false,
}: ColorPropertyControlProps) {
  return (
    <input
      id={id}
      className="property-control-color"
      type="color"
      aria-label={ariaLabel}
      value={value}
      disabled={disabled}
      onFocus={adapter.begin}
      onInput={(event) => adapter.preview(event.currentTarget.value)}
      onChange={(event) => {
        adapter.preview(event.currentTarget.value);
        adapter.commit();
      }}
      onBlur={adapter.commit}
      onKeyDown={(event) => cancelOnEscape(event, adapter)}
    />
  );
}

export interface SelectOption<T extends string> {
  readonly value: T;
  readonly label: string;
}

export interface SelectPropertyControlProps<T extends string> {
  readonly id: string;
  readonly value: T;
  readonly options: readonly SelectOption<T>[];
  readonly adapter: TransientControlAdapter<T>;
  readonly ariaLabel: string;
  readonly disabled?: boolean | undefined;
}

export function SelectPropertyControl<T extends string>({
  id,
  value,
  options,
  adapter,
  ariaLabel,
  disabled = false,
}: SelectPropertyControlProps<T>) {
  return (
    <select
      id={id}
      className="property-control-select"
      aria-label={ariaLabel}
      value={value}
      disabled={disabled}
      onFocus={adapter.begin}
      onChange={(event) => adapter.preview(event.currentTarget.value as T)}
      onBlur={adapter.commit}
      onKeyDown={(event) => {
        cancelOnEscape(event, adapter);
        commitOnEnter(event, adapter);
      }}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

export interface SwitchPropertyControlProps {
  readonly checked: boolean;
  readonly adapter: TransientControlAdapter<boolean>;
  readonly ariaLabel: string;
  readonly disabled?: boolean | undefined;
}

export function SwitchPropertyControl({
  checked,
  adapter,
  ariaLabel,
  disabled = false,
}: SwitchPropertyControlProps) {
  return (
    <input
      className="property-control-switch"
      type="checkbox"
      role="switch"
      aria-label={ariaLabel}
      checked={checked}
      disabled={disabled}
      onFocus={adapter.begin}
      onChange={(event) => adapter.preview(event.currentTarget.checked)}
      onBlur={adapter.commit}
      onKeyDown={(event) => {
        cancelOnEscape(event, adapter);
        commitOnEnter(event, adapter);
      }}
    />
  );
}
