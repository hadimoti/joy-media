import { useEffect, useMemo, useState } from 'react';
import type { AgentHtmlSceneRecordV1, HtmlSceneDomOverrideV1 } from '@joy-media/project-schema';
import {
  extractEditableHtmlSceneTexts,
  upsertHtmlSceneTextOverride,
} from '../html-scene-text-slots.js';
import { ChevronDownIcon } from '../icons.js';
import './SceneOverridesSection.css';

export interface SceneOverridesSectionProps {
  readonly sceneId: string;
  readonly agentScene?: AgentHtmlSceneRecordV1 | undefined;
  readonly overrides: readonly HtmlSceneDomOverrideV1[];
  readonly orphanedSelectors?: readonly string[] | undefined;
  readonly onChange: (nextOverrides: readonly HtmlSceneDomOverrideV1[]) => void;
}

export function SceneOverridesSection({
  sceneId,
  agentScene,
  overrides,
  orphanedSelectors = [],
  onChange,
}: SceneOverridesSectionProps) {
  const textSlots = useMemo(() => extractEditableHtmlSceneTexts(agentScene), [agentScene]);
  const textSlotSelectorSet = useMemo(
    () => new Set(textSlots.map((slot) => slot.selector)),
    [textSlots],
  );
  const [open, setOpen] = useState(textSlots.length > 0);
  useEffect(() => {
    setOpen(textSlots.length > 0);
  }, [sceneId, textSlots.length]);
  const orphanSet = new Set(orphanedSelectors);
  const nonSlotOverrides = useMemo(
    () =>
      overrides
        .map((item, idx) => ({ item, idx }))
        .filter(({ item }) => {
          if (item.n !== undefined || !textSlotSelectorSet.has(item.at)) return true;
          return (
            item.translatePx !== undefined ||
            item.scale !== undefined ||
            item.rotateDeg !== undefined ||
            item.hidden === true ||
            (item.runs !== undefined && item.runs.length > 0) ||
            (item.style !== undefined && Object.keys(item.style).length > 0)
          );
        }),
    [overrides, textSlotSelectorSet],
  );

  const updateAt = (index: number, patch: Partial<HtmlSceneDomOverrideV1>) => {
    const next = overrides.map((item, idx) => (idx === index ? { ...item, ...patch } : item));
    onChange(next);
  };

  const removeAt = (index: number) => {
    onChange(overrides.filter((_, idx) => idx !== index));
  };

  return (
    <div
      className={`joy-scene-overrides-accordion${open ? ' is-open' : ''}`}
      data-testid="inspector-scene-overrides"
      data-scene-id={sceneId}
    >
      <div className="joy-scene-overrides-header">
        <button
          type="button"
          className="joy-scene-overrides-trigger"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
        >
          <span>
            {textSlots.length > 0
              ? `Scene Text & Overrides (${textSlots.length})`
              : `Scene Overrides (${overrides.length})`}
          </span>
          <span className="joy-scene-overrides-chevron">
            <ChevronDownIcon />
          </span>
        </button>

        {overrides.length > 0 && (
          <button
            type="button"
            className="icon-button joy-scene-overrides-reset"
            aria-label="Reset all scene overrides"
            title="Reset all scene overrides"
            onClick={() => onChange([])}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M13 8A5 5 0 1 1 11.4 4.3M13 2.8V5.6H10.2"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
      </div>

      {open && (
        <div className="joy-scene-overrides-body">
          {textSlots.length > 0 && (
            <div className="joy-scene-text-slots" data-testid="inspector-scene-text-slots">
              {textSlots.map((slot) => {
                const matched = overrides.find(
                  (ov) => ov.at === slot.selector && ov.n === undefined && ov.text !== undefined,
                );
                const val = matched?.text ?? slot.defaultText;
                return (
                  <label key={slot.selector} className="joy-scene-text-slot">
                    <span className="joy-scene-text-slot-meta">
                      <span>{slot.label}</span>
                      <code className="joy-scene-override-selector">{slot.selector}</code>
                    </span>
                    <input
                      type="text"
                      dir="auto"
                      className="joy-scene-override-text"
                      aria-label={`Scene text ${slot.label}`}
                      value={val}
                      onChange={(e) =>
                        onChange(
                          upsertHtmlSceneTextOverride(
                            overrides,
                            slot.selector,
                            e.currentTarget.value,
                            slot.defaultText,
                          ),
                        )
                      }
                    />
                  </label>
                );
              })}
            </div>
          )}
          {overrides.length === 0 && textSlots.length === 0 ? (
            <p className="joy-scene-overrides-empty">
              No manual DOM overrides yet. User tweaks persist non-destructively across agent scene
              rewrites.
            </p>
          ) : nonSlotOverrides.length > 0 ? (
            <ul className="joy-scene-overrides-list">
              {nonSlotOverrides.map(({ item, idx }) => {
                const isOrphan = orphanSet.has(item.at);
                const tx = item.translatePx?.[0] ?? 0;
                const ty = item.translatePx?.[1] ?? 0;
                const showInlineText =
                  item.text !== undefined &&
                  (item.n !== undefined || !textSlotSelectorSet.has(item.at));
                return (
                  <li
                    key={`${item.at}:${item.n ?? 0}:${idx}`}
                    className={`joy-scene-override-row${isOrphan ? ' is-orphan' : ''}`}
                  >
                    <div className="joy-scene-override-top">
                      <code className="joy-scene-override-selector">{item.at}</code>
                      {isOrphan && (
                        <span
                          className="joy-scene-override-orphan"
                          title="Selector not found in latest HTML scene"
                        >
                          Orphaned
                        </span>
                      )}
                      <button
                        type="button"
                        className="joy-scene-override-remove"
                        aria-label={`Remove override ${item.at}`}
                        onClick={() => removeAt(idx)}
                      >
                        ×
                      </button>
                    </div>

                    <div className="joy-scene-override-fields">
                      <label>
                        <span>X</span>
                        <input
                          type="number"
                          className="joy-scene-override-input"
                          value={tx}
                          onChange={(e) =>
                            updateAt(idx, { translatePx: [Number(e.currentTarget.value) || 0, ty] })
                          }
                        />
                      </label>
                      <label>
                        <span>Y</span>
                        <input
                          type="number"
                          className="joy-scene-override-input"
                          value={ty}
                          onChange={(e) =>
                            updateAt(idx, { translatePx: [tx, Number(e.currentTarget.value) || 0] })
                          }
                        />
                      </label>
                      <label className="joy-scene-override-check">
                        <input
                          type="checkbox"
                          checked={item.hidden === true}
                          onChange={(e) => updateAt(idx, { hidden: e.currentTarget.checked })}
                        />
                        <span>Hidden</span>
                      </label>
                    </div>

                    {showInlineText && item.text !== undefined && (
                      <input
                        type="text"
                        dir="auto"
                        className="joy-scene-override-text"
                        aria-label={`Override text for ${item.at}`}
                        value={item.text}
                        onChange={(e) => updateAt(idx, { text: e.currentTarget.value })}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      )}
    </div>
  );
}
