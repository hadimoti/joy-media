import './JoyCodeEmptyEmblem.css';

/**
 * 4x4 ordered Bayer threshold matrix (0..15) for deterministic halftone stepping.
 */
const BAYER_4X4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5] as const;

const COLS = 25;
const ROWS = 15;
const PITCH = 6.5;
const CX_CELL = 12;
const CY_CELL = 7;
const ORIGIN_X = 100 - CX_CELL * PITCH; // 22
const ORIGIN_Y = 54 - CY_CELL * PITCH; // 8.5

export interface JoyCodeEmblemTierPaths {
  readonly tier1Dot: string;
  readonly tier2Colon: string;
  readonly tier3Equals: string;
  readonly tier4Plus: string;
  readonly tier5Asterisk: string;
  readonly tier6Hash: string;
  readonly activeCellCount: number;
}

const round1 = (value: number): number => Math.round(value * 10) / 10;

function appendAsciiGlyphPath(tier: number, x: number, y: number): string {
  const px = round1(x);
  const py = round1(y);
  switch (tier) {
    case 1: // .
      return `M${px} ${py}h.01`;
    case 2: // :
      return `M${px} ${round1(py - 1.45)}h.01M${px} ${round1(py + 1.45)}h.01`;
    case 3: // =
      return `M${round1(px - 1.65)} ${round1(py - 0.95)}h3.3M${round1(px - 1.65)} ${round1(py + 0.95)}h3.3`;
    case 4: // +
      return `M${round1(px - 1.95)} ${py}h3.9M${px} ${round1(py - 1.95)}v3.9`;
    case 5: // *
      return `M${px} ${round1(py - 2.15)}v4.3M${round1(px - 1.85)} ${round1(py - 1.08)}l3.7 2.16M${round1(px - 1.85)} ${round1(py + 1.08)}l3.7-2.16`;
    default: // #
      return `M${round1(px - 2.05)} ${round1(py - 0.88)}h4.1M${round1(px - 2.05)} ${round1(py + 0.88)}h4.1M${round1(px - 0.88)} ${round1(py - 2.05)}v4.1M${round1(px + 0.88)} ${round1(py - 2.05)}v4.1`;
  }
}

let cachedTierPaths: JoyCodeEmblemTierPaths | undefined;

/**
 * Computes the 6 compound vector-ASCII glyph tier paths once lazily on first empty-state mount.
 * Zero runtime allocations on subsequent renders; zero DOM text-metric variance across platforms.
 */
export function getJoyCodeEmblemTierPaths(): JoyCodeEmblemTierPaths {
  if (cachedTierPaths !== undefined) return cachedTierPaths;

  const tiers: [string, string, string, string, string, string] = ['', '', '', '', '', ''];
  let activeCellCount = 0;

  for (let row = 0; row < ROWS; row += 1) {
    for (let col = 0; col < COLS; col += 1) {
      const dx = col - CX_CELL;
      const dy = row - CY_CELL;
      const dist = Math.hypot(dx, dy);
      const x = ORIGIN_X + col * PITCH;
      const y = ORIGIN_Y + row * PITCH;

      // Optical iris annulus centered at R = 5.15 cells, half-thickness = 1.65 cells.
      const normalizedRadial = Math.abs(dist - 5.15) / 1.65;
      if (normalizedRadial >= 1) {
        // Horizontal anamorphic optical-axis registration dots between lens barrel and crop gate.
        if (row === CY_CELL && (Math.abs(dx) === 9 || Math.abs(dx) === 11)) {
          tiers[0] += appendAsciiGlyphPath(1, x, y);
        }
        continue;
      }

      const lensProfile = Math.cos(normalizedRadial * Math.PI * 0.5);
      const angle = Math.atan2(dy, dx);
      // Primary 10:30 (-132 deg) specular crest + secondary 4:30 (+48 deg) rim bounce.
      const primaryCrest = Math.pow(Math.max(0, Math.cos(angle + 2.3)), 1.55);
      const rimBounce = 0.42 * Math.pow(Math.max(0, Math.cos(angle - 0.84)), 2.1);
      const bayerOffset = ((BAYER_4X4[((row & 3) << 2) | (col & 3)] ?? 0) / 16 - 0.5) * 0.22;

      const luminance = Math.max(
        0.08,
        Math.min(1, lensProfile * (0.28 + 0.82 * primaryCrest + rimBounce) + bayerOffset),
      );
      const tier = Math.max(1, Math.min(6, Math.round(luminance * 6)));
      tiers[tier - 1] += appendAsciiGlyphPath(tier, x, y);
      activeCellCount += 1;
    }
  }

  cachedTierPaths = Object.freeze({
    tier1Dot: tiers[0],
    tier2Colon: tiers[1],
    tier3Equals: tiers[2],
    tier4Plus: tiers[3],
    tier5Asterisk: tiers[4],
    tier6Hash: tiers[5],
    activeCellCount,
  });
  return cachedTierPaths;
}

export function JoyCodeEmptyEmblem() {
  const paths = getJoyCodeEmblemTierPaths();

  return (
    <div className="joy-code-emblem" data-testid="joy-code-empty-emblem" aria-hidden="true">
      <svg
        className="joy-code-emblem-svg"
        viewBox="0 0 200 108"
        fill="none"
        aria-hidden="true"
        focusable="false"
      >
        {/* 16:9 Anamorphic Cinema Viewfinder Gate L-Brackets + Center Optical Reticle Ticks */}
        <path
          className="joy-code-emblem-gate"
          d="M14 17V8h9M177 8h9v9M14 91v9h9M177 100h9v-9M100 4.5v3M100 100.5v3M14 54h3.5M182.5 54H186"
          strokeWidth="1"
          strokeLinecap="round"
          strokeLinejoin="round"
        />

        {/* Recessed #191919 Machined Optical Lens Barrel + #323232 Rim */}
        <circle className="joy-code-emblem-barrel" cx="100" cy="54" r="46" strokeWidth="1" />

        {/* 6-Tier Ordered-Bayer Vector-ASCII Optical Iris (. : = + * #) */}
        <g className="joy-code-emblem-glyphs" strokeWidth="1.15" strokeLinecap="round">
          <path className="joy-code-emblem-t1" d={paths.tier1Dot} />
          <path className="joy-code-emblem-t2" d={paths.tier2Colon} />
          <path className="joy-code-emblem-t3" d={paths.tier3Equals} />
          <path className="joy-code-emblem-t4" d={paths.tier4Plus} />
          <path className="joy-code-emblem-t5" d={paths.tier5Asterisk} />
          <path className="joy-code-emblem-t6" d={paths.tier6Hash} />
        </g>

        {/* Pure-Black #000000 Inner Optical Pupil */}
        <circle className="joy-code-emblem-pupil" cx="100" cy="54" r="18.5" strokeWidth="1" />

        {/* Central 1.5px Vector JOY Folded Play-J Optical Prism */}
        <g
          className="joy-code-emblem-core"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path className="joy-code-emblem-core-under" d="M106.8 54.4 97.6 60.4" />
          <path
            className="joy-code-emblem-core-main"
            d="M92.8 55.6v2.2a3.3 3.3 0 0 0 6.6 0V47.2l8.8 5.6-6.2 4"
          />
        </g>
      </svg>
    </div>
  );
}
