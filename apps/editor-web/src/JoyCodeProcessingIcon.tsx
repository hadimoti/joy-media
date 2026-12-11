import processingIconUrl from './brand-assets/joy-code-processing.png';

/** Public JOY brand mark copied into dist/assets/logo.png by Vite. */
export const JOY_LOGO_ASSET_PATH = '/assets/logo.png';

export function JoyCodeProcessingIcon() {
  return (
    <img
      className="joy-code-processing-icon"
      src={processingIconUrl}
      alt=""
      aria-hidden="true"
      draggable={false}
    />
  );
}

export function JoyMovingLogoMark({
  className,
}: {
  readonly className?: string;
}) {
  return (
    <img
      className={className ? `joy-moving-logo-img ${className}` : 'joy-moving-logo-img'}
      src={JOY_LOGO_ASSET_PATH}
      alt=""
      aria-hidden="true"
      draggable={false}
    />
  );
}
