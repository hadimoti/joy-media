import type { ReactElement } from 'react';

const svgProps = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.65,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true as const,
};

/**
 * Crisp monochrome outline SVG icons for the Media left category rail
 * (3D, Images, Audio, Video). Icons are displayed without text labels;
 * full category names appear on hover via the button's `title`.
 */
export function renderCategoryRailIcon(slug: string): ReactElement {
  switch (slug) {
    case 'all':
    case 'browse':
      return (
        <svg {...svgProps}>
          <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
          <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
          <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
          <rect x="13.5" y="13.5" width="7" height="7" rx="1.5" />
        </svg>
      );

    // ─── 3D Categories ───
    case 'props-and-packs':
      return (
        <svg {...svgProps}>
          <path d="M12 3 4 7.5v9L12 21l8-4.5v-9L12 3Z" />
          <path d="M4 7.5 12 12l8-4.5" />
          <path d="M12 12v9" />
        </svg>
      );
    case 'environments-and-architecture':
      return (
        <svg {...svgProps}>
          <path d="M4 20h16" />
          <path d="M6 20V7l6-3v16" />
          <path d="M12 10h6v10" />
          <path d="M9 10h.01M9 13h.01M9 16h.01M15 13h.01M15 16h.01" />
        </svg>
      );
    case 'props-and-kits':
      return (
        <svg {...svgProps}>
          <path d="M14.7 6.3a4 4 0 0 0-5.4 5.4l-5.3 5.3a1.5 1.5 0 0 0 2.1 2.1l5.3-5.3a4 4 0 0 0 5.4-5.4l-2.2 2.2-2.1-2.1 2.2-2.2Z" />
        </svg>
      );
    case 'environments-and-worlds':
      return (
        <svg {...svgProps}>
          <circle cx="12" cy="12" r="8.5" />
          <ellipse cx="12" cy="12" rx="4" ry="8.5" />
          <path d="M3.8 12h16.4" />
        </svg>
      );
    case 'vehicles':
      return (
        <svg {...svgProps}>
          <path d="M5 15v-2.5L7.2 8h9.6L19 12.5V15" />
          <rect x="4" y="12.5" width="16" height="4.5" rx="1.5" />
          <circle cx="7.5" cy="17.5" r="1.5" />
          <circle cx="16.5" cy="17.5" r="1.5" />
        </svg>
      );
    case 'interiors':
      return (
        <svg {...svgProps}>
          <path d="M5 11V7a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v4" />
          <path d="M4 11h16a1 1 0 0 1 1 1v4H3v-4a1 1 0 0 1 1-1Z" />
          <path d="M5 16v3M19 16v3" />
        </svg>
      );
    case 'kenney-kits':
      return (
        <svg {...svgProps}>
          <path d="M9 4h6v3a2 2 0 1 0 0 4v3H9v-3a2 2 0 1 1 0-4V4Z" />
          <path d="M4 14h16v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-5Z" />
        </svg>
      );
    case 'characters':
      return (
        <svg {...svgProps}>
          <circle cx="12" cy="7.5" r="3.5" />
          <path d="M5.5 20a6.5 6.5 0 0 1 13 0" />
        </svg>
      );
    case 'characters-and-animations':
      return (
        <svg {...svgProps}>
          <circle cx="13.5" cy="5.5" r="2.2" />
          <path d="M7.5 11.5 11 9.5l3 2 3-1.5" />
          <path d="m11 9.5-1.5 5 4 2 1.5 4" />
          <path d="m9.5 14.5-3.5 3.5" />
        </svg>
      );

    // ─── Image Categories ───
    case 'icon':
      return (
        <svg {...svgProps}>
          <path d="m12 3.5 2.4 5 5.6.8-4 3.9.9 5.5-4.9-2.6-4.9 2.6.9-5.5-4-3.9 5.6-.8L12 3.5Z" />
        </svg>
      );
    case 'texture':
      return (
        <svg {...svgProps}>
          <rect x="4" y="4" width="16" height="16" rx="2" />
          <path d="M4 10h16M4 15h16M10 4v6M14 10v5M9 15v5" />
        </svg>
      );
    case 'sprite':
      return (
        <svg {...svgProps}>
          <rect x="3.5" y="6.5" width="17" height="11" rx="3" />
          <path d="M8.5 10v4M6.5 12h4" />
          <circle cx="15.5" cy="11" r="0.8" fill="currentColor" />
          <circle cx="17.5" cy="13" r="0.8" fill="currentColor" />
        </svg>
      );
    case 'ui':
      return (
        <svg {...svgProps}>
          <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
          <path d="M3.5 9h17" />
          <path d="M8 13h8M8 16h5" />
        </svg>
      );
    case 'effects':
      return (
        <svg {...svgProps}>
          <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" />
          <circle cx="12" cy="12" r="2.8" />
        </svg>
      );
    case 'illustration':
      return (
        <svg {...svgProps}>
          <path d="m12 19 7-7 2 2-7 7-3 .8.8-2.8Z" />
          <path d="M18 13 15 4 4 15l9 3" />
          <circle cx="11" cy="11" r="1.5" />
        </svg>
      );
    case 'background':
      return (
        <svg {...svgProps}>
          <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
          <path d="m5 16.5 4.5-4.5 3.5 3.5 2.5-2.5 3.5 3.5" />
          <circle cx="9" cy="8.5" r="1.2" />
        </svg>
      );
    case 'shape':
      return (
        <svg {...svgProps}>
          <circle cx="8" cy="8.5" r="3.5" />
          <path d="m16.5 5 3.5 6.5h-7L16.5 5Z" />
          <rect x="12.5" y="14" width="6.5" height="6" rx="1" />
        </svg>
      );
    case 'photo':
      return (
        <svg {...svgProps}>
          <path d="M4 8.5h3l1.5-2.5h7L17 8.5h3a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 20 19.5H4A1.5 1.5 0 0 1 2.5 18v-8A1.5 1.5 0 0 1 4 8.5Z" />
          <circle cx="12" cy="14" r="3" />
        </svg>
      );
    case 'text':
      return (
        <svg {...svgProps}>
          <path d="M5 6.5h14" />
          <path d="M12 6.5V19" />
          <path d="M9 19h6" />
        </svg>
      );
    case 'cursor':
      return (
        <svg {...svgProps}>
          <path d="m5.5 4 5.2 15.5 2.6-5.7 5.7-2.6L5.5 4Z" />
        </svg>
      );
    case 'pattern':
      return (
        <svg {...svgProps}>
          <path d="m12 4 4 4-4 4-4-4 4-4Z" />
          <path d="m6 10 4 4-4 4-4-4 4-4Z" />
          <path d="m18 10 4 4-4 4-4-4 4-4Z" />
          <path d="m12 12 4 4-4 4-4-4 4-4Z" />
        </svg>
      );
    case 'arrow':
      return (
        <svg {...svgProps}>
          <path d="M6 18 18 6" />
          <path d="M9 6h9v9" />
        </svg>
      );
    case 'logo':
      return (
        <svg {...svgProps}>
          <path d="M12 3.5 19.5 6.5v5.5c0 4.5-3.2 7.5-7.5 8.8-4.3-1.3-7.5-4.3-7.5-8.8V6.5L12 3.5Z" />
          <path d="m9.5 12 1.8 1.8 3.5-3.8" />
        </svg>
      );

    // ─── Audio Categories ───
    case 'sfx':
      return (
        <svg {...svgProps}>
          <path d="M13 3.5 5.5 13h6l-1 7.5L18.5 11h-6L13 3.5Z" />
        </svg>
      );
    case 'ambience':
      return (
        <svg {...svgProps}>
          <path d="M3.5 9.5c2-2 4.5-2 6.5 0s4.5 2 6.5 0 2.5-1.5 4 0" />
          <path d="M3.5 14.5c2-2 4.5-2 6.5 0s4.5 2 6.5 0 2.5-1.5 4 0" />
        </svg>
      );
    case 'music':
      return (
        <svg {...svgProps}>
          <path d="M9 17.5V6.5l10-2v11" />
          <circle cx="6.5" cy="17.5" r="2.5" />
          <circle cx="16.5" cy="15.5" r="2.5" />
        </svg>
      );
    case 'voice':
      return (
        <svg {...svgProps}>
          <rect x="9" y="3.5" width="6" height="10" rx="3" />
          <path d="M6 11a6 6 0 0 0 12 0" />
          <path d="M12 17v3.5M9 20.5h6" />
        </svg>
      );

    // ─── Video Categories ───
    case 'clips':
      return (
        <svg {...svgProps}>
          <rect x="3.5" y="5" width="17" height="14" rx="2" />
          <path d="M8 5v14M16 5v14M3.5 9.5H8M3.5 14.5H8M16 9.5h4.5M16 14.5h4.5" />
        </svg>
      );

    // ─── Fallback ───
    default:
      return (
        <svg {...svgProps}>
          <path d="M12 4 3.5 8.5 12 13l8.5-4.5L12 4Z" />
          <path d="M3.5 12.5 12 17l8.5-4.5" />
          <path d="M3.5 16.5 12 21l8.5-4.5" />
        </svg>
      );
  }
}
