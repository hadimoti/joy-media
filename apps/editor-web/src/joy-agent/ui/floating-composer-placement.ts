/**
 * Badge-anchored floating composer geometry & collision placement (`CI-3-02`).
 *
 * - Physical region (left / center / right) is derived strictly from visible
 *   badge geometry, independent of UI locale.
 * - Prefers an 8px vertical gap below the badge and 320px width capped by
 *   available space with at least an 8px viewport inset.
 * - Flips above when below overflows, freezes arrangement during typing unless
 *   a collision forces change, supports popout document coordinate spaces, and
 *   falls back to a verified parent or live-turn anchor on target loss.
 */

export type FloatingComposerRegion = 'left' | 'center' | 'right';
export type FloatingComposerVerticalPlacement = 'below' | 'above';

export interface ViewportBounds {
  readonly width: number;
  readonly height: number;
  readonly ownerDocumentId?: string | undefined;
}

export interface AnchorBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly ownerDocumentId?: string | undefined;
}

export interface FloatingComposerPlacementInput {
  readonly badge: AnchorBox | null | undefined;
  readonly parentFallback?: AnchorBox | null | undefined;
  readonly liveTurnFallback?: AnchorBox | null | undefined;
  readonly viewport: ViewportBounds;
  readonly composerHeightPx?: number | undefined;
  readonly preferredWidthPx?: number | undefined;
  readonly gapPx?: number | undefined;
  readonly insetPx?: number | undefined;
  /** While typing, keep the current arrangement unless viewport collision requires a change. */
  readonly isTyping?: boolean | undefined;
  readonly frozenRegion?: FloatingComposerRegion | undefined;
}

export interface FloatingComposerPlacement {
  readonly visible: boolean;
  readonly anchorSource: 'badge' | 'parent-fallback' | 'live-turn-fallback' | 'none';
  readonly region: FloatingComposerRegion;
  readonly arrangementDir: 'ltr' | 'rtl' | 'center';
  readonly vertical: FloatingComposerVerticalPlacement;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly crossWindowRejected: boolean;
}

export const FLOATING_COMPOSER_DEFAULTS = Object.freeze({
  preferredWidthPx: 320,
  minWidthPx: 220,
  estimatedHeightPx: 112,
  gapPx: 8,
  insetPx: 8,
});

function isValidAnchorBox(box: AnchorBox | null | undefined): box is AnchorBox {
  return (
    box !== null &&
    box !== undefined &&
    Number.isFinite(box.left) &&
    Number.isFinite(box.top) &&
    Number.isFinite(box.width) &&
    Number.isFinite(box.height) &&
    box.width > 0 &&
    box.height > 0
  );
}

function sameDocumentSpace(anchor: AnchorBox, viewport: ViewportBounds): boolean {
  if (anchor.ownerDocumentId === undefined || viewport.ownerDocumentId === undefined) {
    return true;
  }
  return anchor.ownerDocumentId === viewport.ownerDocumentId;
}

function classifyPhysicalRegion(badgeCenterX: number, viewportWidth: number): FloatingComposerRegion {
  const ratio = viewportWidth > 0 ? badgeCenterX / viewportWidth : 0.5;
  if (ratio <= 0.34) return 'left';
  if (ratio >= 0.66) return 'right';
  return 'center';
}

export function computeFloatingComposerPlacement(
  input: FloatingComposerPlacementInput,
): FloatingComposerPlacement {
  const inset = input.insetPx ?? FLOATING_COMPOSER_DEFAULTS.insetPx;
  const gap = input.gapPx ?? FLOATING_COMPOSER_DEFAULTS.gapPx;
  const height = input.composerHeightPx ?? FLOATING_COMPOSER_DEFAULTS.estimatedHeightPx;
  const preferredWidth = input.preferredWidthPx ?? FLOATING_COMPOSER_DEFAULTS.preferredWidthPx;
  const maxUsableWidth = Math.max(120, input.viewport.width - inset * 2);
  const width = Math.min(preferredWidth, maxUsableWidth);

  let resolved: AnchorBox | undefined;
  let anchorSource: FloatingComposerPlacement['anchorSource'] = 'none';
  let crossWindowRejected = false;

  if (isValidAnchorBox(input.badge)) {
    if (sameDocumentSpace(input.badge, input.viewport)) {
      resolved = input.badge;
      anchorSource = 'badge';
    } else {
      crossWindowRejected = true;
    }
  }
  if (resolved === undefined && isValidAnchorBox(input.parentFallback)) {
    if (sameDocumentSpace(input.parentFallback, input.viewport)) {
      resolved = input.parentFallback;
      anchorSource = 'parent-fallback';
    } else {
      crossWindowRejected = true;
    }
  }
  if (resolved === undefined && isValidAnchorBox(input.liveTurnFallback)) {
    if (sameDocumentSpace(input.liveTurnFallback, input.viewport)) {
      resolved = input.liveTurnFallback;
      anchorSource = 'live-turn-fallback';
    } else {
      crossWindowRejected = true;
    }
  }

  if (resolved === undefined) {
    return Object.freeze({
      visible: false,
      anchorSource: 'none',
      region: input.frozenRegion ?? 'center',
      arrangementDir:
        input.frozenRegion === 'right'
          ? 'rtl'
          : input.frozenRegion === 'left'
            ? 'ltr'
            : 'center',
      vertical: 'below',
      left: inset,
      top: inset,
      width,
      crossWindowRejected,
    });
  }

  const badgeCenterX = resolved.left + resolved.width / 2;
  const geometricRegion = classifyPhysicalRegion(badgeCenterX, input.viewport.width);

  const computeLeftForRegion = (region: FloatingComposerRegion): number => {
    if (region === 'left') return resolved!.left;
    if (region === 'right') return resolved!.left + resolved!.width - width;
    return badgeCenterX - width / 2;
  };

  let region = geometricRegion;
  if (input.isTyping && input.frozenRegion !== undefined) {
    const frozenLeft = computeLeftForRegion(input.frozenRegion);
    const fitsWithoutSevereCollision =
      frozenLeft >= inset - 16 && frozenLeft + width <= input.viewport.width - inset + 16;
    if (fitsWithoutSevereCollision) {
      region = input.frozenRegion;
    }
  }

  const rawLeft = computeLeftForRegion(region);
  const clampedLeft = Math.max(inset, Math.min(input.viewport.width - inset - width, rawLeft));

  const belowTop = resolved.top + resolved.height + gap;
  const aboveTop = resolved.top - gap - height;
  const fitsBelow = belowTop + height <= input.viewport.height - inset;
  const fitsAbove = aboveTop >= inset;
  const vertical: FloatingComposerVerticalPlacement =
    fitsBelow || !fitsAbove ? 'below' : 'above';
  const rawTop = vertical === 'below' ? belowTop : aboveTop;
  const clampedTop = Math.max(inset, Math.min(input.viewport.height - inset - height, rawTop));

  return Object.freeze({
    visible: true,
    anchorSource,
    region,
    arrangementDir: region === 'right' ? 'rtl' : region === 'left' ? 'ltr' : 'center',
    vertical,
    left: Math.round(clampedLeft),
    top: Math.round(clampedTop),
    width: Math.round(width),
    crossWindowRejected,
  });
}
