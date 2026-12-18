import { useId, type ReactNode, type Ref } from 'react';

export interface SectionAccordionProps {
  readonly title: string;
  readonly summary?: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly anchorId?: string;
  readonly anchorRef?: Ref<HTMLElement>;
  readonly children: ReactNode;
}

/** Controlled independently by its owner; hidden content stays mounted to preserve drafts. */
export function SectionAccordion({
  title,
  summary,
  open,
  onOpenChange,
  anchorId,
  anchorRef,
  children,
}: SectionAccordionProps) {
  const contentId = useId();
  return (
    <section
      aria-label={title}
      className="section-accordion"
      id={anchorId}
      data-section-anchor={anchorId}
      ref={anchorRef}
    >
      <h3 className="section-accordion-heading">
        <button
          type="button"
          className="section-accordion-trigger"
          aria-expanded={open}
          aria-controls={contentId}
          onClick={() => onOpenChange(!open)}
        >
          <svg
            className="section-accordion-chevron"
            viewBox="0 0 16 16"
            width="12"
            height="12"
            aria-hidden="true"
            focusable="false"
          >
            <path d="m5 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.5" />
          </svg>
          <span className="section-accordion-title">{title}</span>
          {summary && <span className="section-accordion-summary">{summary}</span>}
        </button>
      </h3>
      <div id={contentId} className="section-accordion-content" hidden={!open}>
        {children}
      </div>
    </section>
  );
}
