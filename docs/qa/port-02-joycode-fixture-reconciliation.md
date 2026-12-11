# PORT-02 Joy Code fixture reconciliation

## Scope

`reconcileJoyCodeFixture` inspects only caller-supplied, in-memory synthetic
OPFS fixture files. It opens no browser, profile, file, database or network
connection; it is not connected to migration, restore, or a fence. Fixture
provenance is a caller assertion, not something this function authenticates.

The checked format is from the local released v1.1.2 baseline at commit
`2f8a793f6fc8e5b49c1b0a71c34aa61b4361665f`,
`apps/editor-web/src/joycode-opfs-assets.ts`: an array in
`joy-media-assets/joycode/index.json` and a sibling `<assetId>.bin` for each
attachment. The released code computes SHA-256 and byte length when writing
each index entry. A different or future format is not established by this work.

## What the fixture check reports

For each supplied index row, the result reports only its numeric position and
whether its identity is invalid or duplicated, required metadata is malformed,
the corresponding file is missing, its bytes disagree with the row, or its
actual bytes match the row's SHA-256 and length. It computes the hash again; it
does not trust the hash recorded by the earlier fixture capture. Matching bytes
do not authenticate the index, source, capture, or the rest of the metadata.
Unknown index fields are not interpreted. The supplied capture is not modified.

With unambiguous identities, `unindexedFileCount` counts supplied files under
the Joy Code directory whose paths are not named by those rows, including files
with unknown names and extensions. It is null for an invalid or repeated
identity. A file absent from this index is not necessarily an orphan: an unknown
field or another store may reference it. A missing index, invalid UTF-8, invalid
JSON, non-array index, unavailable OPFS, malformed fixture, or exceeded limits
returns `incomplete`; a missing or corrupt index is never treated as an empty
one. Diagnostics and successful row reports do not include names, paths,
hashes, metadata, file contents, or exception text. Counts and statuses may
still reveal information and must be handled accordingly.

The check accepts at most 10,000 supplied files and 10,000 index rows, 1 Mi
UTF-16 code units of aggregate file paths, 64 MiB of supplied file bytes, and a
1 MiB index. A row must declare a positive attachment length at most 20 MiB,
the release's write limit. Larger fixtures are refused rather than silently
truncated. Shared, detached and resizable buffers and duplicate paths are
refused. These limits may reject a legitimate large source; they are not proof
that enumeration was complete. As with the existing fixture components, this
is not a sandbox for hostile JavaScript getters or proxies, and the source byte
arrays remain mutable. No real profile is supported by this fixture-only
contract.

## Safety and remaining work

Every result states `backup: false` and `migrationEligible: false`. Existing
migration and restore guards remain in place. This work does not identify which
project owns an attachment, reconcile `inputAssetHashes`, inspect IndexedDB or
native media, prove complete enumeration, establish a consistent snapshot, or
prevent a released writer from reopening and changing browser storage. A future
durable SQLite fence still requires a verified SQLite/WAL backup **before** the
fence and source-to-backup revalidation after it; a SQLite fence alone does not
protect localStorage or OPFS.

## Synthetic verification

On 2026-12-03, a focused run executed six in-memory test files and passed 80
tests, including 14 tests for this component. They cover matching bytes, changed
and missing files, stale capture hashes, malformed or ambiguous entries,
unavailable or corrupt indexes, size and entry limits, and detached, shared and
resizable buffers. The persistence package typechecked with no emit, and focused
ESLint and Prettier checks passed on the two new TypeScript files. A custom forced
TypeScript solution-builder run also checked all 44 workspace projects with
9,285 generated outputs held in memory; it did not write over existing build
artifacts. That run was not the literal `pnpm typecheck` command. The checks used
synthetic strings and byte arrays only; no Electron UI, real media, installed
profile, migration, or restore was exercised. The existing disk-backed fence and
folder tests were not run because they contain recursive cleanup requiring
additional safety validation. This is not PORT-02 acceptance or Batch A review.

The working-tree HEAD was `52424656eaf7d3f2fa725fe4994bf147414f840c`; the
fixture work and substantial earlier changes remain uncommitted. SHA-256 of
the two files tested:

| File                                                                      | SHA-256                                                            |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `packages/project-persistence/src/joycode-fixture-reconciliation.ts`      | `2b93124bb84a578419b3f54f3e4b00d3a23ccdb537f696d57a8960ac0c9a8f36` |
| `packages/project-persistence/src/joycode-fixture-reconciliation.test.ts` | `1054b94f8563d2fc00e6aa907fab34394ab96944a2d3a28ee2ad800afc777c44` |

The focused checks ran from the checkout root, using installed dependencies
directly to avoid a package-manager download:

```powershell
node node_modules/vitest/vitest.mjs run packages/project-persistence/src/joycode-fixture-reconciliation.test.ts packages/project-persistence/src/legacy-browser-capture.test.ts packages/project-persistence/src/browser-source-inventory.test.ts packages/project-persistence/src/browser-source-capture.test.ts packages/project-persistence/src/browser-source-comparison.test.ts packages/project-persistence/src/synthetic-browser-manifest.test.ts --maxWorkers=2 --no-file-parallelism
node node_modules/typescript/bin/tsc -p packages/project-persistence --noEmit --composite false --incremental false
node node_modules/eslint/bin/eslint.js packages/project-persistence/src/joycode-fixture-reconciliation.ts packages/project-persistence/src/joycode-fixture-reconciliation.test.ts
```
