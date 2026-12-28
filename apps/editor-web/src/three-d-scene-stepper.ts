import { rational, type Rational, type VideoClip } from '@joy-media/project-schema';
import { AnimationMixer, type AnimationClip, type Object3D } from 'three';

/**
 * An isolated, absolute-time sampler for a scene's looping animations. The
 * existing timeline still displays an image; a live renderer must own and
 * dispose this sampler and render the root after a successful seek.
 */
export function createThreeDSceneStepper(root: Object3D, animations: readonly AnimationClip[]) {
  const mixer = new AnimationMixer(root);
  const actions = animations.map((animation) => mixer.clipAction(animation));
  return {
    seek(clip: VideoClip, frameIndex: number, frameRate: Rational): boolean {
      rational(frameRate.num, frameRate.den);
      for (const [label, value] of Object.entries({
        frameIndex,
        startUs: clip.startUs,
        durationUs: clip.durationUs,
        sourceInUs: clip.sourceInUs,
      })) {
        if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`Invalid ${label}`);
      }
      if (clip.durationUs === 0 || !Number.isSafeInteger(clip.startUs + clip.durationUs)) {
        throw new RangeError('Invalid clip range');
      }
      if (
        (clip.playbackRate !== undefined && clip.playbackRate !== 1) ||
        clip.reversed ||
        clip.timeRemap !== undefined
      ) {
        throw new RangeError('Scene stepping supports only forward 1x clips');
      }
      // Compare exact rational sequence time with the end-exclusive clip range.
      const den = BigInt(frameRate.num);
      const sequenceUsNumerator = BigInt(frameIndex) * 1_000_000n * BigInt(frameRate.den);
      const start = BigInt(clip.startUs) * den;
      const end = BigInt(clip.startUs + clip.durationUs) * den;
      if (sequenceUsNumerator < start || sequenceUsNumerator >= end) return false;
      const sourceUsNumerator = sequenceUsNumerator - start + BigInt(clip.sourceInUs) * den;
      const seconds = Number(sourceUsNumerator) / Number(den) / 1_000_000;
      // Reset action state as well as mixer time, so seeks after loops are independent.
      actions.forEach((action) => action.reset().play());
      mixer.setTime(seconds);
      return true;
    },
    dispose(): void {
      mixer.stopAllAction();
      mixer.uncacheRoot(root);
    },
  };
}
