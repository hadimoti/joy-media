# PORT-02 browser fixture capture evidence

## Boundary

`legacy-browser-capture.ts` accepts supplied in-memory fixtures only. It does not
open a browser, SQLite database, OPFS directory, or a user profile, and it is not
connected to migration. It retains every supplied localStorage string and OPFS
file, including unknown values and orphan records. It computes SHA-256 over
UTF-16LE code units for localStorage strings and over OPFS file bytes. Its
provenance identifies a fixture and the **declared** origin; neither the source
origin nor enumeration completeness is independently established.

Its validation is limited to the six known project-log envelopes, the catalog
identity shapes, FNV checksums and snapshot IDs/schema versions, plus the
reported checks for recognized references and fixture file bytes. These checks
do not validate every document's domain schema, replay transactions, interpret
every possible reference, prove a consistent snapshot, or verify a backup. Raw
values are retained even when an issue is reported. The `references` list is an
index of recognized fields, not proof that no other reference exists: for
example, the released project schema contains `inputAssetHashes`, and the
released Joy Code OPFS `index.json` is not interpreted by this component.

## Released format evidence

The local v1.1.3 handoff identifies release commit
`2f8a793f6fc8e5b49c1b0a71c34aa61b4361665f` as the shipped v1.1.2 baseline
(`docs/qa/v1.1.3/HANDOFF.md`). That commit exists locally. No release tag is
present in this checkout. The following paths refer to files at that commit;
inspect with `git show <commit>:<path>`:

- `packages/project-persistence/src/browser-store.ts` stores a JSON object
  containing a project map, each row holding snapshot and transaction arrays.
  `persistence.ts` writes FNV checksums and recovers from a snapshot plus later
  transactions.
- `apps/editor-web/src/editor-session.ts` names separate timeline, visual,
  workflow-graph, creative-artifact and look-instance logs; its compound-write
  journal may contain rollback records serialized as JSON strings. The journal
  is retained and flagged by the fixture capture, never replayed or cleared.
- `apps/editor-web/src/project-catalog.ts` records separate timeline and visual
  IDs. `motion-scene-catalog.ts` has its own catalog, document log and published
  document map. `audio-session.ts` and `creative-brief-storage.ts` show
  additional per-project storage keys. Capture retains the supplied key space
  rather than discarding keys absent from an allowlist.
- `opfs-original-asset-cache.ts` uses `joy-media-assets/<assetId>.bin`;
  `opfs-asset-cache.ts` uses `joy-media-derivatives/<derivativeId>.bin`;
  `joycode-opfs-assets.ts` uses `joy-media-assets/joycode/` with an index; and
  `three-d-source-cache.ts` uses
  `joy-media-assets/joycode-3d/<sceneId>/<index>.bin`. An absent OPFS original
  does not establish that no other source exists.

## Current Desktop source paths

These are source-code rules, not observations of any real profile. The packaged
renderer origin is `joy-media-app://renderer`; the development origin is
`http://localhost:5173` (`apps/desktop/src/main/window.ts`). Desktop derives
`joy-media.sqlite3` and `media` from Electron's `app.getPath('userData')`
(`apps/desktop/src/store/paths.ts` and `apps/desktop/src/main/electron-entry.ts`).
The folder catalog uses that database. The project-folder root is selected from
the configured root, a development-only override, or the OS Documents/home
policy (`apps/desktop/src/store/project-folder-location.ts` and
`packages/project-persistence/src/project-folder-location.ts`). Current
editor code also has IndexedDB pending records in
`native-folder-package-import-client.ts` and `project-head-client.ts`; this
fixture component does not capture them.

## Fixture-only document replay

`apps/editor-web/src/legacy-browser-fixture-recovery.ts` accepts the supplied
in-memory capture, retains it as the source, and does not open a browser or
write to storage. It uses the editor and Motion Studio persistence adapters to
validate and replay the six known document logs. The reader validates retained
snapshots, checks all supplied entry checksums, rejects unsupported released
schema versions and ambiguous or gapped revision sequences, and replays
transactions after each retained snapshot. A snapshot at a transaction's
revision must match the replayed result. Corrupt histories are reported as
invalid rather than silently returned as a complete result. Unknown visual and
motion commands are refused because the released adapters can otherwise treat
them as no-ops; motion command envelopes also receive basic shape checks. A
supplied compound-write journal is flagged and left uninterpreted.

Replay uses the current working-tree adapters, not the release binaries. The
current code differs from `2f8a793f` for timeline asset replacement and visual
property-animation key edits, and it adds timeline solo commands. The fixture
reader reports `unsupported` for those commands when they would need replay;
it also refuses lock commands without the boolean required by the release.
Unsupported does not mean the captured document is corrupt. Other historical
behavior has not been exhaustively compared against the released application.
The fixtures are synthetic logs produced with the current persistence code,
not captures from a shipped installation.

Transactions at or before the earliest retained snapshot have no available
starting document; their count is reported as `unreplayedEarlierTransactions`.
Their checksums are checked, but their semantics cannot be established. Domain
validation is limited to the existing adapters and validators; it is not a
complete schema, command-payload, reference, media, or cross-document integrity
proof. Motion validation in particular is shallow, and the released motion
adapter accepts some missing-target commands as no-ops. Catalogs, sidecars and
published scenes are retained but not semantically replayed here. Unknown
fields and all raw captured values remain available in the original capture;
replay does not rewrite it. Neither the fixture's provenance nor its inventory
is independently verified, and the result always reports `migrationEligible:
false`. This component is not connected to migration, restore, or fence
installation and does not establish a backup.

## What remains before cutover

1. Establish a complete, read-only, origin/profile-bound inventory of every
   applicable store and media source, including journal state, IndexedDB and
   native media bindings. Validate each domain's schema, recover/replay each
   applicable log and reconcile all reference forms without discarding unknown
   fields. The current fixture list cannot prove enumeration completeness.
2. Create and verify the SQLite/WAL backup **before** installing any durable
   SQLite fence. After fence installation, verify that the fenced source still
   matches the verified backup; a change in the interval requires a safe abort
   and a fresh backup, not a reordered fence.
3. Prove durable exclusion or safe reconciliation for released browser and
   native writers across every relevant store, then prove source/backup binding,
   interrupted-operation recovery and catalog cutover on disposable fixtures.
   A SQLite trigger alone cannot fence a localStorage writer: the existing
   `legacy-migration-fence.evidence.test.ts` exercises that released-writer gap.
4. Keep the existing migration and restore guards in place until those conditions
   are proven. This fixture component does not grant migration authority.

## Bounded read-only capability adapter

`browser-source-capture.ts` accepts Storage and OPFS directory capabilities
supplied by its caller; it does not open globals or discover a browser profile.
The tests use synthetic stores and media only. It keeps Storage strings as the
same JavaScript UTF-16 code units and copies OPFS bytes without decoding them.
It includes empty directories and rejects unsupported entries, missing read
capabilities, malformed streams and exceeded limits. Diagnostics contain fixed
codes only. A successful result contains raw source data and caller-declared
provenance: callers must not log or disclose it.

The adapter brackets the existing two-pass inventory and two OPFS content
passes with Storage reads, comparing bytes, metadata and entry identity. The hard default limits
are 10,000 entries per source, depth 32, 16 Mi UTF-16 storage code units, 1 Mi
OPFS path code units, 64 MiB total OPFS content, 16 MiB per file, and 65,536
chunks per file per pass. Callers may lower these limits, not raise them. A
source can still stall an asynchronous call or allocate a value or chunk before
the adapter receives it; these limits are not a sandbox or a timeout.

Two equal observations do not prove atomicity: transient changes restored
between reads, changes after an entry's final read, and dishonest capabilities
may remain undetected. The caller's origin and profile identifier are unverified;
IndexedDB, native media, other browser stores and writer exclusion are out of
scope. The returned arrays contain potentially sensitive data and mutable byte
buffers. Results are always marked untrusted, completeness unproven, not a
backup and ineligible for migration. For synthetic fixtures only, a test
explicitly passes the captured data through `captureLegacyBrowserFixture` and
then fixture recovery; the adapter itself never labels a source as a fixture.
SQLite/WAL backup verification must still precede any durable fence, and none
of this component changes that ordering or enables migration or restore.

During validation of this adapter, earlier runs of the existing fence evidence
suite committed test triggers in disposable databases before verifying backups.
The three affected fixture scenarios now create and verify backups before their
triggers, including a fresh backup after an intervening fixture write. The
corrected evidence suite passed on rerun. No real profile or project was used.

## Comparison of supplied captures

`compareBrowserCaptures` accepts two supplied capture results; it opens no
browser capabilities and performs no migration, restore or fence action. For
compatible successful inputs it compares all localStorage keys and values as
exact UTF-16 code units and all OPFS file paths and bytes exactly. The result
reports only boolean added, removed and modified categories for storage and
files, plus added and removed directories; direction is from the first capture
to the second. It returns fixed diagnostics for incomplete, malformed or
incompatible inputs, without returning names, paths, values, file contents,
provenance strings or exception messages. The source arrays themselves remain
sensitive and must not be logged.

The comparison validates the untrusted capture shape, hard capture limits,
unique entries and OPFS directory structure, rejects shared or detached byte
buffers, and compares private byte copies without modifying either input. It
may hold up to 64 MiB of copied OPFS bytes per input, in addition to the supplied
captures and other working memory. These checks do not authenticate the
caller-supplied provenance or prove that omitted entries never existed.
JavaScript getters or proxies supplied as input can themselves execute code;
this function is not a sandbox for hostile JavaScript objects.

A match does not prove atomicity, writer exclusion, a backup, source identity,
completeness, or migration eligibility. Transient changes between observations,
later writes, IndexedDB, native media and other omitted stores remain outside
the comparison. Results always retain `backup: false` and
`migrationEligible: false`; migration and restore guards remain in place. A
verified SQLite/WAL backup must still precede any durable legacy fence.

## Synthetic comparison-manifest building block

`createSyntheticBrowserManifest` and `compareSyntheticBrowserManifest` operate
only on supplied captures and an in-memory manifest object; they open no browser,
profile, database, or file and write nothing. They accept only the exact declared
fixture origin `synthetic://port-02` and profile `synthetic-port-02`, with the
capture adapter's `caller-supplied-unverified` label. Other origins, profiles,
malformed and incomplete captures are refused with fixed diagnostics. These
labels are declarations, not proof that the supplied capabilities are synthetic
or that enumeration was complete. The caller is responsible for supplying only
synthetic fixtures. No real-profile provenance is supported.

The manifest contains only a fixed format identifier and one SHA-256 digest; it
contains no names, paths, localStorage strings, provider information or file
bytes. Canonical input begins with ASCII `JOY-PORT02-SYNTHETIC-CAPTURE-V1`
and a zero byte. It then contains storage, directory and file sections in that
order, each prefixed by a little-endian unsigned 32-bit entry count. Entries
within each section are sorted by their full JavaScript UTF-16 code-unit names.
Each name or storage value is prefixed by its unsigned 32-bit code-unit length
and encoded as UTF-16LE without normalization. Each file has a similarly encoded
path, followed by its unsigned 32-bit byte length and exact bytes. Empty
directories and unknown entries in the supplied capture are included. Capture
validation enforces existing size, entry, path, buffer and hierarchy limits, and
the hashing path works on copied file bytes without changing its inputs.

The fixture comparison can detect a changed supplied observation between calls;
it cannot detect an omitted source, a later write, transient ABA changes or
forged capabilities. A matching hash is not evidence of atomic capture, writer
exclusion, source identity, a backup, or migration eligibility. The manifest is
not authenticated, can be replaced, and its unkeyed digest can reveal equality
or permit guessing of low-entropy content. **Do not persist or use it for real
profiles.** Safe persistent binding still needs authenticated origin/profile
identity, complete source coverage, a privacy-preserving keyed design and key
custody, integrity and rollback protection for the stored baseline, and a
validated writer-exclusion or reconciliation protocol. It also needs explicit
handling of IndexedDB, native media, source-to-backup binding and crashes.

No migration or restore guard consumes this result. A verified SQLite/WAL backup
must precede any durable SQLite fence, followed by source-to-backup validation;
none of these fixture comparisons authorizes a fence or cutover.

During this building-block validation, the two existing fence suites were
mistakenly run despite the in-memory-only constraint. Their 22 tests passed, but
they created temporary synthetic on-disk SQLite and media fixtures. Their cleanup
hooks ran, and no matching run fixture directories were found afterward. No real
profile or project was accessed. The final browser-focused run used in-memory
fixtures only.
