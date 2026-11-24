# C02 project session foundation

This slice adds a project-scoped v2 browser record behind the existing Joy Code
composer load/save functions. It migrates the valid v1 conversation and legacy
thread history with deterministic session IDs, retains legacy thread IDs,
deduplicates matching IDs, preserves source records, and limits retained
sessions to 20 and serialized storage to 512 KiB. A malformed or future schema
is preserved and read through the existing v1/legacy fallback. Project purge
removes the target project's history and session records while preserving other
projects.

## Remaining C02 gaps

- The composer still exposes one active conversation. New/switch/rename/archive
  session actions and per-session deletion are not implemented.
- Session events, run IDs, revisions, safe tool summaries and artifact
  references are not modeled in the v2 record.
- Session persistence is browser storage only; B01's local store adapter and
  cross-window compare-and-swap are not available in this slice.
- Attachments are not scoped or marked unavailable after reload.
- There is no retention/clear UI, redacted export, visible quota/corruption
  recovery state, or user-facing explanation of retained content.
- Migration retry is covered after a failed write, but process termination at
  each migration write boundary and two-window races have no fixture yet.
- This slice does not provide packaged candidate acceptance evidence for
  restart, storage denial, or cross-window behavior.
