// The Desktop and native hosts use one pure instance/override implementation.
export {
  buildLookInstanceRecord,
  upsertLookInstance,
  detachLookInstance,
  lookInstanceUpdateCompileInput,
  markLookBindingOverridden,
  lookBindingKeyIndex,
  markOverridesFromCommittedKeys,
  orphanedLookInstanceIds,
} from '@joy-media/motion-core';
