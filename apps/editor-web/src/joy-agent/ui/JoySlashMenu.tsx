/**
 * Shared slash-command menu and reusable composer host contract (`6C-06`, `6C-07`).
 *
 * Routes `/brief`, `/recipe`, `/look`, `/qc`, and `/compact` through the exact same
 * shared input, IME, and keyboard model used by docked Joy Code and future CI-3 hosts,
 * preserving permission, reviewed-recipe, and compaction boundaries.
 */

import './JoySlashMenu.css';

export type JoySlashCommandId = 'brief' | 'recipe' | 'look' | 'qc' | 'compact' | 'rc';

export interface JoySlashCommandSpec {
  readonly id: JoySlashCommandId;
  readonly command: `/${JoySlashCommandId}`;
  readonly label: string;
  readonly description: string;
  readonly boundary:
    | 'studio-tool'
    | 'reviewed-recipe'
    | 'local-qc'
    | 'bounded-compaction'
    | 'telegram-remote-control';
}

export const JOY_SLASH_COMMANDS: readonly JoySlashCommandSpec[] = Object.freeze([
  {
    id: 'brief',
    command: '/brief',
    label: 'Creative Brief',
    description: 'Open Creative Brief studio tool',
    boundary: 'studio-tool',
  },
  {
    id: 'recipe',
    command: '/recipe',
    label: 'Recipes',
    description: 'Open reviewed local editing recipes',
    boundary: 'reviewed-recipe',
  },
  {
    id: 'look',
    command: '/look',
    label: 'Living Looks',
    description: 'Open Living Looks authoring tool',
    boundary: 'studio-tool',
  },
  {
    id: 'qc',
    command: '/qc',
    label: 'Quality Check',
    description: 'Run bounded timeline quality check',
    boundary: 'local-qc',
  },
  {
    id: 'compact',
    command: '/compact',
    label: 'Compact Context',
    description: 'Compact closed conversation chains safely',
    boundary: 'bounded-compaction',
  },
  {
    id: 'rc',
    command: '/rc',
    label: 'Remote Control',
    description: 'Activate or stop Telegram remote control for this session',
    boundary: 'telegram-remote-control',
  },
]);

export interface ActiveSlashQuery {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly rawQuery: string;
  readonly matches: readonly JoySlashCommandSpec[];
}

/**
 * Detects an active leading or whitespace-delimited `/command` token at `cursor`
 * without disturbing drafts or IME composition.
 */
export function matchActiveSlashQuery(draft: string, cursor: number): ActiveSlashQuery | undefined {
  const clamped = Math.max(0, Math.min(draft.length, cursor));
  const before = draft.slice(0, clamped);
  const match = /(^|\s)\/([a-z]*)$/iu.exec(before);
  if (match === null) return undefined;
  const slashOffset = match.index + match[1]!.length;
  const query = (match[2] ?? '').toLowerCase();
  const matches = JOY_SLASH_COMMANDS.filter(
    (spec) =>
      query.length === 0 || spec.id.startsWith(query) || spec.label.toLowerCase().includes(query),
  );
  if (matches.length === 0) return undefined;
  return Object.freeze({
    startIndex: slashOffset,
    endIndex: clamped,
    rawQuery: query,
    matches: Object.freeze(matches),
  });
}

/** Removes the matched `/token` cleanly while preserving surrounding draft text. */
export function consumeSlashQueryFromDraft(draft: string, query: ActiveSlashQuery): string {
  const left = draft.slice(0, query.startIndex);
  const right = draft.slice(query.endIndex).replace(/^\s+/u, '');
  return `${left}${right}`.trim();
}

/** Qualified reusable composer host contract consumed by both docked panel and CI-3 (`6C-07`). */
export const JOY_COMPOSER_REUSABLE_CONTRACT = Object.freeze({
  contractVersion: 1 as const,
  singleReusableComponent: 'JoyComposer' as const,
  sharedDraftStore: 'JoyComposerDraftStore' as const,
  supportedVariants: Object.freeze(['docked', 'floating'] as const),
  minHeightPx: 36 as const,
  maxHeightPx: 156 as const,
  slashCommands: Object.freeze(JOY_SLASH_COMMANDS.map((c) => c.command)),
  preservesImeAndBidi: true as const,
  blocksSpaceFromTransport: true as const,
  requiresExplicitDeliveryConsent: true as const,
});

export interface JoySlashMenuProps {
  readonly id: string;
  readonly matches: readonly JoySlashCommandSpec[];
  readonly activeIndex: number;
  readonly onSelect: (command: JoySlashCommandSpec) => void;
}

export function JoySlashMenu({ id, matches, activeIndex, onSelect }: JoySlashMenuProps) {
  if (matches.length === 0) return null;
  const clampedIndex = Math.max(0, Math.min(matches.length - 1, activeIndex));
  return (
    <ul
      id={id}
      className="joy-slash-menu"
      role="listbox"
      aria-label="Joy Code slash commands"
      data-testid="joy-slash-menu"
    >
      {matches.map((spec, index) => {
        const active = index === clampedIndex;
        return (
          <li
            key={spec.id}
            id={`${id}-${spec.id}`}
            role="option"
            aria-selected={active}
            className={`joy-slash-menu-item${active ? ' is-active' : ''}`}
            data-slash-command={spec.command}
            data-slash-boundary={spec.boundary}
            onMouseDown={(event) => {
              event.preventDefault();
            }}
            onClick={() => {
              onSelect(spec);
            }}
          >
            <span className="joy-slash-menu-cmd">{spec.command}</span>
            <span className="joy-slash-menu-desc">{spec.description}</span>
          </li>
        );
      })}
    </ul>
  );
}
