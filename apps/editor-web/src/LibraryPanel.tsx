import type { SeededContentTemplate } from './content-template-types.js';
import { TemplatesPanel } from './TemplatesPanel.js';
import type { BrowserKeyValueStore } from '@joy-media/project-persistence';

export interface LibraryPanelProps {
  readonly onApplyTemplate: (seeded: SeededContentTemplate) => void;
  readonly showToast: (message: string, kind: 'info' | 'success' | 'error') => void;
  readonly openMotionStudio: (sceneId: string) => void;
  /**
   * The root writer gate supplies this guarded adapter. Authored templates are
   * project data, so this panel must never reach for raw browser storage after
   * a tab has lost writer authority.
   */
  readonly storage: BrowserKeyValueStore;
}

/** Direct Templates panel mount (Templates / My Motions sub-tabs removed). */
export function LibraryPanel({
  onApplyTemplate,
  showToast,
  openMotionStudio: _openMotionStudio,
  storage,
}: LibraryPanelProps) {
  return (
    <TemplatesPanel onApplyTemplate={onApplyTemplate} showToast={showToast} storage={storage} />
  );
}
