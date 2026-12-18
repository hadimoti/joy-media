import { rational, type Rational } from '@joy-media/project-schema';
import type { EditorSession } from './editor-session.js';

export const timelineRates = [
  rational(12, 1),
  rational(15, 1),
  rational(24000, 1001),
  rational(24, 1),
  rational(25, 1),
  rational(30000, 1001),
  rational(30, 1),
  rational(48, 1),
  rational(50, 1),
  rational(60000, 1001),
  rational(60, 1),
  rational(100, 1),
  rational(120000, 1001),
  rational(120, 1),
];

export function frameRateLabel(rate: Rational): string {
  return String(Number((rate.num / rate.den).toFixed(3))) + ' fps';
}

/** Change both saved representations together. All authored times stay in microseconds. */
export function applyCompositionFrameRate(
  session: EditorSession,
  compositionId: string,
  rate: Rational,
): boolean {
  const timeline = session.timelineProject;
  const composition = timeline.compositions[compositionId];
  if (!composition) throw new Error('The active composition is no longer available.');
  const frameRate = rational(rate.num, rate.den);
  const same = (r: Rational) => r.num === frameRate.num && r.den === frameRate.den;
  const project = session.visualProject;
  const id =
    compositionId === timeline.rootCompositionId ? project.rootCompositionId : compositionId;
  const visual = project.compositions[id];
  const changeDocument = visual !== undefined && !same(visual.frameRate);
  if (!changeDocument && same(composition.frameRate)) return false;
  const label = 'Composition frame rate · ' + frameRateLabel(frameRate);
  session.dispatchCompound(label, {
    ...(changeDocument
      ? {
          document: {
            ...project,
            updatedAt: new Date().toISOString(),
            compositions: { ...project.compositions, [id]: { ...visual, frameRate } },
          },
        }
      : {}),
    ...(!same(composition.frameRate)
      ? {
          timeline: {
            label,
            commands: [
              { type: 'timeline.setCompositionFrameRate', payload: { compositionId, frameRate } },
            ],
          },
        }
      : {}),
  });
  return true;
}
