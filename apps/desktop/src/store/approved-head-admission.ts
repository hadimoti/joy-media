import { ProjectHeadRequestRetiredError } from '@joy-media/project-persistence/desktop';

const open = 0;
const stopped = 1;
const committing = 2;

/** Shared only by desktop main and its private project-folder worker. */
export function createApprovedHeadAdmission(): Int32Array {
  return new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
}

export function stopApprovedHeadAdmission(admission: Int32Array): void {
  Atomics.compareExchange(admission, 0, open, stopped);
}

/** Invoked inside the write transaction immediately before SQLite COMMIT. */
export function claimApprovedHeadAdmission(admission: Int32Array): void {
  if (Atomics.compareExchange(admission, 0, open, committing) === stopped) {
    throw new ProjectHeadRequestRetiredError();
  }
}
