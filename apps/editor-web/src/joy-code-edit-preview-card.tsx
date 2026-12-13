import { applyTransaction, type CommandTransaction } from '@joy-media/commands';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import type { JoyCodeCompoundGroup } from './joy-code-compound-compiler.js';
import { formatMentionTimecode } from './joy-agent/conversation-entity-references.js';

export interface JoyCodeEditChangeDetail {
  readonly id: string;
  readonly kind: JoyCodeCompoundGroup['kind'];
  readonly summary: string;
  readonly before: string;
  readonly after: string;
}

export interface JoyCodeCommittedEditSummary {
  readonly threadId: string;
  readonly executionId: string;
  readonly messageId: string;
  readonly title: string;
  readonly beforeRevision: string;
  readonly resultRevision: string;
  readonly details: readonly JoyCodeEditChangeDetail[];
  readonly undone?: boolean;
}

export function findCommittedEditForMessage(
  edits: readonly JoyCodeCommittedEditSummary[],
  threadId: string,
  messageId: string,
): JoyCodeCommittedEditSummary | undefined {
  return edits.find((edit) => edit.threadId === threadId && edit.messageId === messageId);
}

function summarizeClipById(project: SpikeProject | undefined, clipId: string): string {
  if (project === undefined) return 'none';
  for (const composition of Object.values(project.compositions)) {
    for (const track of composition.tracks) {
      const clip = track.clips.find((candidate) => candidate.id === clipId);
      if (clip !== undefined) {
        const start = formatMentionTimecode(clip.startUs);
        const end = formatMentionTimecode(clip.startUs + clip.durationUs);
        return `${track.id} · ${start}–${end}`;
      }
    }
  }
  return 'not present';
}

function summarizeVisualObject(project: JoyProjectV1 | undefined, objectId: string): string {
  const object = project?.visualObjects[objectId];
  if (object === undefined) return 'not present';
  if (object.kind === 'text' && typeof object.text === 'string') {
    const trimmed = object.text.trim().slice(0, 48);
    return trimmed.length > 0 ? `"${trimmed}"` : 'empty text';
  }
  return `${object.kind} (${Math.round(object.transform.x)}, ${Math.round(object.transform.y)})`;
}

function summarizeTransition(project: JoyProjectV1 | undefined, transitionId: string): string {
  const transition = project?.transitions?.find((candidate) => candidate.id === transitionId);
  if (transition === undefined) return 'none';
  return `${transition.type} (${formatMentionTimecode(transition.durationUs)})`;
}

export function buildJoyCodeEditBeforeAfterDetails(input: {
  readonly beforeTimeline: SpikeProject;
  readonly beforeVisual: JoyProjectV1;
  readonly afterTimeline?: SpikeProject;
  readonly afterTimelineTransaction?: CommandTransaction;
  readonly afterVisual: JoyProjectV1;
  readonly groups: readonly JoyCodeCompoundGroup[];
  readonly stockSourceNumbers?: ReadonlyMap<string, number>;
}): readonly JoyCodeEditChangeDetail[] {
  let resolvedAfterTimeline = input.afterTimeline;
  if (resolvedAfterTimeline === undefined && input.afterTimelineTransaction !== undefined) {
    try {
      resolvedAfterTimeline = applyTransaction(
        input.beforeTimeline,
        input.afterTimelineTransaction,
      ).project;
    } catch {
      resolvedAfterTimeline = input.beforeTimeline;
    }
  }
  const details: JoyCodeEditChangeDetail[] = [];
  for (const group of input.groups) {
    const targetId = group.affectedIds[0];
    let before = '';
    let after = '';
    if (group.kind === 'timeline' && targetId !== undefined) {
      before = summarizeClipById(input.beforeTimeline, targetId);
      after = summarizeClipById(resolvedAfterTimeline ?? input.beforeTimeline, targetId);
    } else if (group.kind === 'text' && targetId !== undefined) {
      before = summarizeVisualObject(input.beforeVisual, targetId);
      after = summarizeVisualObject(input.afterVisual, targetId);
    } else if (group.kind === 'transition' && targetId !== undefined) {
      before = summarizeTransition(input.beforeVisual, targetId);
      after = summarizeTransition(input.afterVisual, targetId);
    } else if (group.kind === 'motion' && targetId !== undefined) {
      const beforeKeys = Object.values(input.beforeVisual.propertyAnimations ?? {}).filter(
        (animation) => animation.binding.ownerId === targetId,
      ).length;
      const afterKeys = Object.values(input.afterVisual.propertyAnimations ?? {}).filter(
        (animation) => animation.binding.ownerId === targetId,
      ).length;
      before = `${beforeKeys} animated track(s)`;
      after = `${afterKeys} animated track(s)`;
    } else if (group.kind === 'caption' && targetId !== undefined) {
      const beforeDoc = input.beforeVisual.captionDocuments[targetId];
      const afterDoc = input.afterVisual.captionDocuments[targetId];
      before = beforeDoc === undefined ? 'no captions' : `${beforeDoc.segments.length} segment(s)`;
      after = afterDoc === undefined ? 'removed' : `${afterDoc.segments.length} segment(s)`;
    }
    const stockSourceNumber =
      group.insertedStockAssetId === undefined
        ? undefined
        : input.stockSourceNumbers?.get(group.insertedStockAssetId);
    details.push({
      id: group.operationId,
      kind: group.kind,
      summary:
        stockSourceNumber === undefined
          ? group.summary
          : 'Insert stock source ' + stockSourceNumber,
      before,
      after,
    });
  }
  return details;
}

export function JoyCodeEditPreviewDetails({
  details,
  beforeRevision,
  afterLabel,
}: {
  readonly details: readonly JoyCodeEditChangeDetail[];
  readonly beforeRevision?: string;
  readonly afterLabel?: string;
}) {
  if (details.length === 0) return null;
  return (
    <div className="joy-code-edit-diff" aria-label="Before and after edit summary">
      {beforeRevision !== undefined &&
        afterLabel !== undefined &&
        !beforeRevision.startsWith('local-revision:') &&
        !afterLabel.startsWith('local-revision:') && (
          <div className="joy-code-edit-diff-revisions">
            <span>Before: {beforeRevision}</span>
            <span>After: {afterLabel}</span>
          </div>
        )}
      <ul className="joy-code-edit-diff-list">
        {details.map((detail) => (
          <li key={detail.id} className="joy-code-edit-diff-item">
            <strong dir="auto">{detail.summary}</strong>
            {detail.before && detail.after && (
              <div className="joy-code-edit-diff-pair">
                <span className="is-before" dir="auto">
                  Before: {detail.before}
                </span>
                <span className="is-after" dir="auto">
                  After: {detail.after}
                </span>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
