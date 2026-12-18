import { FolderIcon, ShieldIcon } from './icons.js';

export function ProjectLifecycleRecovery({ onBackToLibrary }: { onBackToLibrary: () => void }) {
  return (
    <main className="project-recovery-page">
      <section className="project-recovery-card" aria-labelledby="project-recovery-title">
        <div className="project-recovery-head">
          <div className="project-recovery-mark" aria-hidden="true">
            <ShieldIcon />
          </div>
          <div className="project-recovery-heading">
            <p className="project-recovery-eyebrow">PROJECT RECOVERY</p>
            <h1 id="project-recovery-title">Unable to verify this project</h1>
          </div>
        </div>
        <div role="alert">
          <p className="project-recovery-description">
            The saved project state could not be verified. Its editor remains closed; return to the
            Library and refresh or recover the saved project.
          </p>
        </div>
        <div className="project-recovery-actions">
          <button className="project-recovery-action" type="button" onClick={onBackToLibrary}>
            <FolderIcon />
            <span>Back to Library</span>
          </button>
        </div>
      </section>
    </main>
  );
}
