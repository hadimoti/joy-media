# C02 project session foundation

The existing project-scoped v1 browser record remains the only authoritative
Joy Code write. The v2 session store is currently a bounded, read-only
projection for the future native/session adapter; ordinary browser saves do not
write a v2 mirror into shared `localStorage`. The projection can include the
valid v1 conversation and legacy thread history with exact deterministic thread
IDs, deduplicate matching identities, retain legacy IDs, and limit retained
sessions to 20 and serialized storage to 512 KiB. Existing valid v2 records are
still a project-scoped read fallback. Malformed, duplicate-ID, future-schema, or
unreadable v2 data falls back to v1/legacy data. Project purge removes only the
target project's v1 and v2 records after checking the embedded v2 project ID.

## Remaining C02 gaps

- The composer still exposes one active conversation. New/switch/rename/archive
  session actions and per-session deletion are not implemented.
- Session events, run IDs, revisions, safe tool summaries and artifact
  references are not modeled in the v2 record.
- The authoritative session adapter is pending; the v2 browser projection is
  not persisted until a project-scoped native/session adapter is available.
- Attachments are not scoped or marked unavailable after reload.
- There is no retention/clear UI, redacted export, visible quota/corruption
  recovery state, or user-facing explanation of retained content.
- No v2 migration write/retry occurs in this slice. Process termination at
  future adapter write boundaries and two-window races still need fixtures.
- This slice does not provide packaged candidate acceptance evidence for
  restart, storage denial, or cross-window behavior.
