import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { JoyProjectV1 } from '@joy-media/project-schema';
import {
  colorGradeBypass,
  useColorGradeBypass,
  type ColorGradeBypassStore,
} from './color-grade-bypass.js';
import { readEnhanceLookState } from './enhance-looks-grade.js';
import type { LookGradeAssignment, LookTargetScope } from './look-lut-controller.js';

const LazyLooksPanel = lazy(() =>
  import('./LooksPanel.js').then((module) => ({ default: module.LooksPanel })),
);

export interface EnhanceLooksHostProps {
  readonly project: JoyProjectV1;
  readonly revisionId: string;
  readonly selectedClipId?: string;
  readonly selectedClipLabel?: string;
  readonly onApplied: (assignment: LookGradeAssignment) => void;
  readonly onToggleBypass: (scope: LookTargetScope, nextBypassed: boolean) => void;
  readonly onOpenColorInspector: () => void;
  readonly compareStore?: ColorGradeBypassStore;
}

export function EnhanceLooksHost({
  project,
  revisionId,
  selectedClipId,
  selectedClipLabel,
  onApplied,
  onToggleBypass,
  onOpenColorInspector,
  compareStore = colorGradeBypass,
}: EnhanceLooksHostProps) {
  const [targetScope, setTargetScope] = useState<LookTargetScope>(
    selectedClipId !== undefined ? 'clip' : 'output',
  );
  const comparing = useColorGradeBypass(compareStore);
  const compareOwnedByHostRef = useRef(false);
  const committed = readEnhanceLookState(project, targetScope, selectedClipId);

  useEffect(
    () => () => {
      if (compareOwnedByHostRef.current) {
        compareOwnedByHostRef.current = false;
        compareStore.set(false);
      }
    },
    [compareStore],
  );

  return (
    <Suspense fallback={null}>
      <LazyLooksPanel
        targetScope={targetScope}
        {...(selectedClipId === undefined ? {} : { selectedClipId })}
        {...(selectedClipLabel === undefined ? {} : { selectedClipLabel })}
        revisionId={revisionId}
        activeLookId={committed.activeLookId}
        intensity={committed.intensity}
        bypassed={committed.bypassed}
        comparing={comparing}
        onChangeTargetScope={setTargetScope}
        onApplyLook={(assignment) => {
          onApplied(assignment);
        }}
        onToggleBypass={() => onToggleBypass(targetScope, !committed.bypassed)}
        onToggleCompare={() => {
          const next = !comparing;
          compareOwnedByHostRef.current = next;
          compareStore.set(next);
        }}
        onOpenColorInspector={onOpenColorInspector}
      />
    </Suspense>
  );
}
