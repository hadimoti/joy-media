import {
  preparedPlanImportMessage,
  type DesktopProjectSaveStatus,
} from './desktop-project-open.js';

type ImportPlan = NonNullable<DesktopProjectSaveStatus['pairedTitle']>['importPlan'];

export async function runApplyCliEditPlan({
  importPlan,
  revision,
  readDraft,
  projection,
  setStatus,
}: {
  importPlan: ImportPlan;
  revision: Parameters<ImportPlan>[0];
  readDraft: Parameters<ImportPlan>[1];
  projection: Parameters<ImportPlan>[2];
  setStatus: (status: string | undefined) => void;
}): Promise<void> {
  setStatus(undefined);
  try {
    setStatus(preparedPlanImportMessage(await importPlan(revision, readDraft, projection)));
  } catch {
    setStatus('Edit plan import is unavailable.');
  }
}

export function EditPlanStatus({ status }: { status: string | undefined }) {
  return status === undefined ? null : <span role="status">{status}</span>;
}
