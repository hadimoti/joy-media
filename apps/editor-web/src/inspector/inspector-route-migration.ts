import type {
  InspectorAccordionSectionId,
  InspectorShellMode,
} from '../inspector-contextual-shell.js';

export type LegacyInspectorRouteTab =
  | 'visual'
  | 'transform'
  | 'effects'
  | 'audio'
  | 'speed'
  | 'mask'
  | 'enhance'
  | 'adjust'
  | 'color'
  | 'text'
  | 'captions'
  | 'transition';

export interface ResolvedContextualInspectorRoute {
  readonly mode: InspectorShellMode;
  readonly section: InspectorAccordionSectionId;
  readonly preservesTargetAndHistory: true;
}

const LEGACY_ROUTE_MAP: Readonly<
  Record<LegacyInspectorRouteTab, ResolvedContextualInspectorRoute>
> = Object.freeze({
  visual: Object.freeze({ mode: 'edit', section: 'transform', preservesTargetAndHistory: true }),
  transform: Object.freeze({ mode: 'edit', section: 'transform', preservesTargetAndHistory: true }),
  effects: Object.freeze({ mode: 'edit', section: 'effects', preservesTargetAndHistory: true }),
  audio: Object.freeze({ mode: 'edit', section: 'audio', preservesTargetAndHistory: true }),
  speed: Object.freeze({ mode: 'edit', section: 'speed', preservesTargetAndHistory: true }),
  mask: Object.freeze({ mode: 'edit', section: 'mask', preservesTargetAndHistory: true }),
  enhance: Object.freeze({ mode: 'edit', section: 'enhance', preservesTargetAndHistory: true }),
  adjust: Object.freeze({ mode: 'edit', section: 'adjustment', preservesTargetAndHistory: true }),
  color: Object.freeze({ mode: 'color', section: 'clip-color', preservesTargetAndHistory: true }),
  text: Object.freeze({ mode: 'edit', section: 'text-content', preservesTargetAndHistory: true }),
  captions: Object.freeze({
    mode: 'edit',
    section: 'caption-template',
    preservesTargetAndHistory: true,
  }),
  transition: Object.freeze({
    mode: 'edit',
    section: 'transition',
    preservesTargetAndHistory: true,
  }),
});

/**
 * Maps any legacy Inspector tabRequest or shortcut route (`4B-12`, `4D-08`) onto the
 * contextual Edit/Color shell mode and receiving accordion without dropping selection,
 * active draft, focus, or Undo ownership.
 */
export function resolveLegacyInspectorRoute(
  tab: string | undefined,
  options: { readonly isSequenceIdle?: boolean } = {},
): ResolvedContextualInspectorRoute {
  const key = (tab ?? 'visual').toLowerCase() as LegacyInspectorRouteTab;
  if (key === 'color' && options.isSequenceIdle === true) {
    return Object.freeze({
      mode: 'color',
      section: 'output-color',
      preservesTargetAndHistory: true,
    });
  }
  return LEGACY_ROUTE_MAP[key] ?? LEGACY_ROUTE_MAP.visual;
}
