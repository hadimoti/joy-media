import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { isSourceAction } from './control-source-evidence.mjs';

const classes = new Set([
  'interactive',
  'registration',
  'catalog',
  'wiring',
  'delegated',
  'noninteractive',
  'retired',
]);
const sha256 = /^[a-f0-9]{64}$/u;
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const sameSet = (left, right) =>
  Array.isArray(left) &&
  Array.isArray(right) &&
  new Set(left).size === left.length &&
  new Set(right).size === right.length &&
  isDeepStrictEqual([...left].sort(), [...right].sort());

// Freeze the independently collected inputs, not just HEAD: two dirty trees or
// two different required-case lists at one commit are not interchangeable.
export function evidenceDigest(value) {
  const canonical = (item) =>
    Array.isArray(item)
      ? item.map(canonical)
      : item && typeof item === 'object'
        ? Object.fromEntries(
            Object.keys(item)
              .sort()
              .map((key) => [key, canonical(item[key])]),
          )
        : item;
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)) ?? 'undefined')
    .digest('hex');
}

export function sourceInventoryDigest(inventory) {
  return evidenceDigest({
    sha: inventory.sha,
    sourceFiles: inventory.sourceFiles,
    rows: inventory.rows,
  });
}

export function matrixQualification({
  inventory,
  catalog,
  expected,
  buildIdentity,
  requiredCaseManifest,
}) {
  return {
    version: 3,
    candidate_sha: inventory.sha,
    build_identity: buildIdentity,
    source_inventory_sha256: sourceInventoryDigest(inventory),
    catalog_sha256: evidenceDigest(catalog),
    expected_cases_sha256: evidenceDigest(expected),
    required_cases_sha256: evidenceDigest(requiredCaseManifest),
  };
}

export function observedCaseContent(result) {
  return Object.fromEntries(
    [
      'id',
      'status',
      'observed',
      'witnessVersion',
      'witnesses',
      'sourceProofs',
      'documentCommandJournal',
    ]
      .filter((key) => result[key] !== undefined)
      .map((key) => [key, result[key]]),
  );
}

function unique(items, key, label) {
  const map = new Map();
  for (const item of items) {
    const id = key(item);
    assert(text(id) && !map.has(id), `Missing or duplicate ${label}: ${id}`);
    map.set(id, item);
  }
  return map;
}

/**
 * Deduplicate shared evidence artifacts referenced by multiple runs/dispositions
 * only when every metadata field agrees; conflicting records for one ID fail closed.
 */
export function dedupeEvidenceRecords(records) {
  const byId = new Map();
  for (const record of records) {
    assert(text(record?.id), `Missing or duplicate evidence artifact: ${record?.id}`);
    const existing = byId.get(record.id);
    if (existing === undefined) {
      byId.set(record.id, record);
      continue;
    }
    assert.deepEqual(
      existing,
      record,
      `Conflicting duplicate evidence artifact: ${record.id}`,
    );
  }
  return [...byId.values()];
}

function reviewed(review) {
  return (
    text(review?.by) &&
    text(review?.reason) &&
    text(review?.at) &&
    Number.isFinite(Date.parse(review.at))
  );
}

function potentiallyInteractive(row) {
  return (
    (row.handlers?.length ?? 0) > 0 ||
    ['button', 'input', 'textarea', 'select', 'option', 'summary'].includes(row.tag) ||
    /(?:Button|Checkbox|Combobox|Dropdown|Field|Input|Link|MenuItem|Popover|Radio|Select|Slider|Spinbutton|Switch|Tab|Toggle|ToolbarAction|Trigger)$/u.test(
      row.tag ?? '',
    ) ||
    (row.tag === 'a' && !!row.props?.href) ||
    /(?:button|checkbox|combobox|link|listbox|menuitem|menuitemcheckbox|menuitemradio|option|radio|searchbox|slider|spinbutton|switch|tab|textbox|treeitem)["']?$/u.test(
      row.props?.role ?? '',
    ) ||
    (row.props?.tabIndex !== undefined && row.props.tabIndex !== '{-1}') ||
    (row.props?.contentEditable !== undefined &&
      !/^(?:false|["']false["']|\{false\})$/u.test(row.props.contentEditable))
  );
}

function nativeCaseVerified(payload, item, result, stage) {
  const context = payload.nativeContext;
  if (
    !Number.isSafeInteger(context?.processId) ||
    context.processId <= 0 ||
    !/^w-\d+$/u.test(context.windowId ?? '') ||
    !text(context.isolatedProfile) ||
    context.rendererSha256 !== stage?.entry ||
    context.build_identity !== payload.build_identity ||
    !['executableSha256', 'rendererSha256', 'mainSha256', 'preloadSha256', 'workerSha256'].every(
      (key) => sha256.test(context[key]),
    )
  )
    return false;
  const receipts = (payload.nativeReceipts ?? []).filter(({ caseId }) => caseId === item.id);
  if (receipts.length !== 1) return false;
  const receipt = receipts[0];
  const { before, after, action, request } = receipt;
  return (
    receipt.processId === context.processId &&
    receipt.windowId === context.windowId &&
    text(before?.snapshotId) &&
    before.processId === context.processId &&
    before.windowId === context.windowId &&
    before.targetMatches === 1 &&
    before?.targetRef?.startsWith(`@${before.snapshotId}:`) &&
    text(item.nativeCommand) &&
    request?.command === item.nativeCommand &&
    request.targetRef === before.targetRef &&
    request.processId === context.processId &&
    request.windowId === context.windowId &&
    action?.ok === true &&
    action.command === request.command &&
    ['delivered_verified', 'delivered_unverified'].includes(action.data?.disposition?.delivery) &&
    action.data?.surfaces?.some(({ id, type }) => id === context.windowId && type === 'window') &&
    text(after?.snapshotId) &&
    after.processId === context.processId &&
    after.windowId === context.windowId &&
    after.snapshotId !== before.snapshotId &&
    after.inspected === true &&
    isDeepStrictEqual(after.observed, result.observed)
  );
}

/**
 * Source references have one disposition each. Contract evidence may resolve a
 * registration or catalog; it can never stand in for an interactive control.
 * Missing records are diagnostic, while duplicate/stale/unknown claims fail.
 */
export function reconcileSourceDispositions({
  inventory,
  catalog,
  expected,
  observations,
  states,
  runtimeControls,
  qualification,
  requiredCaseManifest,
  sourceDispositions = [],
  evidenceRecords = [],
  evidencePayloads = {},
  failedWitnesses = [],
}) {
  const rows = new Map(inventory.rows.map((row) => [row.id, row]));
  const actions = new Map(catalog.rows.map((row) => [row.id, row]));
  const cases = new Map(expected.map((item) => [item.id, item]));
  const results = new Map(observations.map((item) => [item.id, item]));
  const stateMap = new Map(states.map((state) => [state.id, state]));
  const dispositions = unique(sourceDispositions, ({ source }) => source, 'source disposition');
  const artifacts = unique(evidenceRecords, ({ id }) => id, 'evidence artifact');
  const declarations = unique(
    catalog.declarations ?? [],
    ({ source }) => source,
    'catalog declaration',
  );
  const identityIssues = [];
  if (!qualification) identityIssues.push('No version 3 candidate qualification');
  else {
    assert.equal(qualification.version, 3, 'Unsupported source qualification version');
    assert(sha256.test(qualification.build_identity), 'Missing candidate build identity');
    assert.equal(
      catalog.sourceInventorySha256,
      sourceInventoryDigest(inventory),
      'Catalog was collected from a different source tree',
    );
    const files = unique(inventory.sourceFiles ?? [], ({ path }) => path, 'source file');
    assert(files.size > 0, 'Missing source file manifest');
    for (const row of rows.values())
      assert.equal(
        files.get(row.path)?.sha256,
        row.sourceSha256,
        `Unbound source file hash: ${row.path}`,
      );
    assert.deepEqual(
      qualification,
      matrixQualification({
        inventory,
        catalog,
        expected,
        buildIdentity: qualification.build_identity,
        requiredCaseManifest,
      }),
      'Stale source, catalog or required-case qualification',
    );
    assert(
      requiredCaseManifest?.origin === 'independent-preflight' &&
        reviewed(requiredCaseManifest.review),
      'Missing reviewed independent required-case manifest',
    );
    assert.equal(
      requiredCaseManifest.candidate_sha,
      qualification.candidate_sha,
      'Stale required-case source',
    );
    assert.equal(
      requiredCaseManifest.build_identity,
      qualification.build_identity,
      'Stale required-case build',
    );
    assert.equal(
      requiredCaseManifest.source_inventory_sha256,
      qualification.source_inventory_sha256,
      'Stale required-case inventory',
    );
    assert.equal(
      requiredCaseManifest.catalog_sha256,
      qualification.catalog_sha256,
      'Stale required-case catalog',
    );
    assert.equal(
      evidenceDigest(requiredCaseManifest.cases),
      evidenceDigest(expected),
      'Expected cases differ from the independently required case manifest',
    );
  }
  for (const declaration of declarations.values()) {
    const row = rows.get(declaration.source);
    assert(row?.kind === 'catalog', `Unknown catalog declaration source: ${declaration.source}`);
    assert.equal(declaration.target, row.target, 'Wrong catalog declaration target');
    assert(
      Array.isArray(declaration.variants) &&
        declaration.variants.length > 0 &&
        new Set(declaration.variants.map(({ id }) => id)).size === declaration.variants.length &&
        declaration.variants.every(({ id, action }) => text(id) && actions.has(action)),
      `Invalid independently collected catalog variants: ${declaration.source}`,
    );
  }
  for (const [source, disposition] of dispositions) {
    const row = rows.get(source);
    assert(row, `Unknown disposition source: ${source}`);
    assert(classes.has(disposition.class), `Unknown source evidence class: ${disposition.class}`);
    assert(
      sha256.test(row.sourceSha256) &&
        sha256.test(row.referenceSha256) &&
        disposition.sourceSha256 === row.sourceSha256 &&
        disposition.referenceSha256 === row.referenceSha256,
      `Stale source/reference hash: ${source}`,
    );
    assert(
      Array.isArray(disposition.caseIds) &&
        disposition.caseIds.length > 0 &&
        new Set(disposition.caseIds).size === disposition.caseIds.length,
      `Missing or duplicate disposition cases: ${source}`,
    );
    for (const id of disposition.caseIds) assert(cases.has(id), `Unknown disposition case: ${id}`);
  }
  for (const artifact of artifacts.values()) {
    assert(
      ['native', 'browser', 'contract', 'review'].includes(artifact.kind) &&
        text(artifact.path) &&
        sha256.test(artifact.sha256),
      `Invalid evidence artifact: ${artifact.id}`,
    );
    if (qualification) {
      assert.equal(artifact.candidate_sha, qualification.candidate_sha, 'Stale artifact source');
      assert.equal(artifact.build_identity, qualification.build_identity, 'Stale artifact build');
      if (artifact.kind !== 'review') {
        const payload = evidencePayloads[artifact.id];
        assert(payload, `Missing linked receipt payload: ${artifact.id}`);
        assert.equal(payload.candidate_sha, qualification.candidate_sha, 'Stale receipt source');
        assert.equal(payload.build_identity, qualification.build_identity, 'Stale receipt build');
        assert.equal(
          payload.source_inventory_sha256,
          qualification.source_inventory_sha256,
          'Stale receipt source inventory',
        );
        assert(
          Array.isArray(payload.expected) &&
            Array.isArray(payload.observations) &&
            Array.isArray(payload.states),
          `Invalid receipt case/state lists: ${artifact.id}`,
        );
        const receiptCases = unique(payload.expected, ({ id }) => id, 'receipt expected case');
        const receiptResults = unique(
          payload.observations,
          ({ id }) => id,
          'receipt observed case',
        );
        unique(payload.states, ({ id }) => id, 'receipt state');
        for (const item of receiptCases.values())
          assert.equal(
            evidenceDigest(cases.get(item.id)),
            evidenceDigest(item),
            `Required receipt case missing or changed: ${item.id}`,
          );
        for (const result of receiptResults.values()) {
          assert(receiptCases.has(result.id), `Unexpected receipt observation: ${result.id}`);
          assert(results.has(result.id), `Dropped receipt attempt: ${result.id}`);
          assert.equal(
            evidenceDigest(observedCaseContent(results.get(result.id))),
            evidenceDigest(observedCaseContent(result)),
            `Observed receipt case missing or changed: ${result.id}`,
          );
        }
        for (const state of payload.states)
          assert.equal(
            evidenceDigest(stateMap.get(state.id)),
            evidenceDigest(state),
            `Observed receipt state missing or changed: ${state.id}`,
          );
        for (const failed of payload.failedWitnesses ?? [])
          assert(
            failedWitnesses.some((entry) => evidenceDigest(entry) === evidenceDigest(failed)),
            `Dropped failed receipt witness: ${artifact.id}`,
          );
        if (payload.finished !== true) identityIssues.push(`Unfinished receipt: ${artifact.id}`);
      }
    }
  }

  // Every expected case needs inspected outcome evidence, including supplemental
  // native cases that have no JSX sourceRefs or disposition case binding.
  const hasOutcomeEvidence = (item, result, allowedIds, kinds) => {
    const allowedKinds =
      item.input === 'agent-desktop-mcp' ? kinds.filter((kind) => kind === 'native') : kinds;
    const links = result?.evidenceIds ?? [];
    return (
      links.length > 0 &&
      new Set(links).size === links.length &&
      links.some(
        (key) =>
          allowedIds.includes(key) &&
          artifacts.get(key)?.inspected === true &&
          allowedKinds.includes(artifacts.get(key)?.kind) &&
          evidencePayloads[key]?.expected?.some((entry) => entry.id === item.id) &&
          evidencePayloads[key]?.observations?.some((entry) => entry.id === item.id) &&
          evidencePayloads[key]?.states?.some((entry) => entry.id === item.state) &&
          (artifacts.get(key).kind !== 'native' ||
            nativeCaseVerified(evidencePayloads[key], item, result, catalog.stage)),
      )
    );
  };
  const outcomeUnresolved = expected
    .filter((item) => {
      const result = results.get(item.id);
      const kinds =
        item.input === 'contract' ? ['native', 'browser', 'contract'] : ['native', 'browser'];
      return (
        result?.status !== 'passed' ||
        !isDeepStrictEqual(result.observed, item.expected) ||
        !hasOutcomeEvidence(item, result, [...artifacts.keys()], kinds)
      );
    })
    .map(({ id }) => id);
  const records = new Map();
  const visiting = new Set();
  const resolveSource = (source) => {
    if (records.has(source)) return records.get(source);
    assert(!visiting.has(source), `Cyclic delegated source ownership: ${source}`);
    visiting.add(source);
    const row = rows.get(source);
    const disposition = dispositions.get(source);
    const issues = [...identityIssues];
    const require = (condition, message) => {
      if (!condition) issues.push(message);
      return !!condition;
    };
    if (!disposition) require(false, 'No witnessed source disposition');
    else {
      const evidenceIds = disposition.evidenceIds ?? [];
      require(evidenceIds.length > 0 &&
        new Set(evidenceIds).size === evidenceIds.length, 'Missing or duplicate evidence links');
      for (const id of evidenceIds) {
        assert(artifacts.has(id), `Unknown evidence artifact: ${id}`);
        require(artifacts.get(id).inspected === true, `Uninspected artifact: ${id}`);
      }
      const pass = (id, kinds) => {
        const item = cases.get(id);
        const result = results.get(id);
        if (
          !require(result?.status === 'passed' &&
            isDeepStrictEqual(result.observed, item.expected), `Required case not passed: ${id}`)
        )
          return undefined;
        require(hasOutcomeEvidence(
          item,
          result,
          evidenceIds,
          kinds,
        ), `Missing inspected ${item.input === 'agent-desktop-mcp' ? 'native' : kinds.join('/')} outcome evidence: ${id}`);
        return { item, result };
      };
      const proof = (id, kind, kinds = ['native', 'contract']) => {
        const passed = pass(id, kinds);
        if (!passed) return undefined;
        const matches = (passed.result.sourceProofs ?? []).filter(
          (entry) => entry.source === source && entry.kind === kind,
        );
        if (!require(matches.length === 1, `Missing or duplicate ${kind} proof: ${id}`))
          return undefined;
        const witness = matches[0];
        require(witness.trusted === true &&
          witness.sourceSha256 === row.sourceSha256 &&
          witness.referenceSha256 === row.referenceSha256 &&
          witness.action === passed.item.action &&
          isDeepStrictEqual(
            witness.observed,
            passed.result.observed,
          ), `Untrusted or mismatched ${kind} proof: ${id}`);
        return witness;
      };
      const casesForSource = expected.filter((item) => item.sourceRefs?.includes(source));
      for (const item of casesForSource)
        require(disposition.caseIds.includes(item.id), `Omitted required source case: ${item.id}`);

      switch (disposition.class) {
        case 'interactive':
          require(row.kind === 'jsx', 'Interactive evidence requires a JSX control');
          require(Array.isArray(disposition.instances) &&
            disposition.instances.length > 0, 'No rendered interactive instance');
          for (const instance of disposition.instances ?? [])
            require(runtimeControls.some(
              (control) =>
                control.state === instance.state &&
                control.index === instance.index &&
                control.marker === source &&
                control.status === 'source-witnessed',
            ), 'Rendered instance does not match the source inventory');
          for (const id of disposition.caseIds) {
            const passed = pass(id, ['native', 'browser']);
            if (!passed) continue;
            const { item, result } = passed;
            require(item.input !== 'contract', `A contract cannot replace a control input: ${id}`);
            require(item.sourceRefs?.includes(source) &&
              result.witnessVersion === 2 &&
              result.witnesses?.some(
                (entry) =>
                  entry.match === 'semantic-action' &&
                  isSourceAction(actions.get(item.action), row, entry, item.variant),
              ), `No trusted control action and resulting state: ${id}`);
          }
          break;
        case 'registration':
          require(row.kind === 'call', 'Registration evidence requires a call reference');
          require(!row.target?.endsWith(
            '.addEventListener',
          ), 'Listener calls require lifecycle ownership evidence');
          for (const id of disposition.caseIds) {
            const witness = proof(id, 'registration');
            require(witness?.target === row.target &&
              isDeepStrictEqual(witness?.arguments, row.arguments) &&
              text(witness?.receiver) &&
              text(witness?.invocationId), `No correlated registration invocation/receiver: ${id}`);
          }
          break;
        case 'catalog': {
          require(row.kind === 'catalog', 'Catalog evidence requires a declaration');
          const variants = disposition.variants ?? [];
          const declaration = declarations.get(source);
          require(declaration &&
            sameSet(
              variants.map(({ id, action }) => JSON.stringify([id, action])),
              declaration.variants.map(({ id, action }) => JSON.stringify([id, action])),
            ), 'Catalog variants differ from the independently collected manifest');
          require(variants.length > 0, 'Catalog has no shipped variant manifest');
          require(new Set(variants.map(({ id }) => id)).size === variants.length &&
            variants.every(
              ({ id, action }) => text(id) && actions.has(action),
            ), 'Unknown or duplicate shipped catalog variant/action');
          for (const id of disposition.caseIds) {
            const witness = proof(id, 'catalog');
            require(witness?.target === row.target &&
              sameSet(witness?.declaredValues, row.values) &&
              sameSet(
                witness?.variantIds,
                variants.map(({ id }) => id),
              ), `Catalog declaration/runtime variant sets differ: ${id}`);
          }
          for (const variant of variants) {
            require(Array.isArray(variant.caseIds) &&
              variant.caseIds.length > 0 &&
              new Set(variant.caseIds).size ===
                variant.caseIds.length, `Missing variant outcomes: ${variant.id}`);
            for (const id of variant.caseIds ?? []) {
              assert(cases.has(id), `Unknown catalog variant case: ${id}`);
              const passed = pass(id, ['native', 'browser', 'contract']);
              require(passed?.item.action === variant.action &&
                passed.item.catalogVariant ===
                  variant.id, `Variant has no matching action/outcome: ${variant.id}`);
            }
          }
          break;
        }
        case 'wiring':
          require(row.kind === 'call', 'Wiring evidence requires a call reference');
          require(actions.has(disposition.ownerAction), 'Unknown wiring owner');
          for (const id of disposition.caseIds) {
            const witness = proof(id, 'wiring');
            const lifecycle = witness?.lifecycle;
            require(witness?.target === row.target &&
              isDeepStrictEqual(witness?.arguments, row.arguments) &&
              witness?.ownerAction === disposition.ownerAction &&
              cases.get(id).action === disposition.ownerAction &&
              text(witness?.dispatchId) &&
              witness?.dispatched === true &&
              Number.isSafeInteger(lifecycle?.attached) &&
              lifecycle.attached > 0 &&
              lifecycle.attached === lifecycle.detached &&
              lifecycle.remaining === 0 &&
              witness?.duplicateDispatches === 0 &&
              witness?.staleCallbacks ===
                0, `No balanced ownership/lifecycle/dispatch witness: ${id}`);
          }
          break;
        case 'delegated': {
          require(row.kind === 'jsx', 'Delegation requires a JSX wrapper');
          assert(
            rows.has(disposition.ownerSource),
            `Unknown delegated owner: ${disposition.ownerSource}`,
          );
          const owner = resolveSource(disposition.ownerSource);
          require(owner.resolved &&
            ['interactive', 'delegated'].includes(
              owner.class,
            ), 'Delegated owner is unresolved or noninteractive');
          for (const id of disposition.caseIds) {
            const witness = proof(id, 'delegated', ['native', 'browser']);
            require(witness?.ownerSource === disposition.ownerSource &&
              text(witness?.instance) &&
              witness?.rendered === true &&
              cases
                .get(id)
                .sourceRefs?.includes(
                  disposition.ownerSource,
                ), `No rendered instance/dispatch to delegated owner: ${id}`);
          }
          break;
        }
        case 'noninteractive':
          require(['jsx', 'catalog'].includes(
            row.kind,
          ), 'A call requires registration, wiring or retirement evidence');
          require(!declarations.has(
            source,
          ), 'A shipped variant catalog cannot be classified as passive data');
          require(!potentiallyInteractive(
            row,
          ), 'An interactive control cannot be classified as data');
          require(reviewed(disposition.review), 'Missing audited noninteractive classification');
          require(actions.has(disposition.ownerAction), 'Unknown retained-data dependency owner');
          for (const id of disposition.caseIds) {
            const witness = proof(id, 'dependency');
            require(witness?.ownerAction === disposition.ownerAction &&
              cases.get(id).action === disposition.ownerAction &&
              witness?.retained === true, `No retained dependency witness: ${id}`);
          }
          break;
        case 'retired':
          require(reviewed(disposition.review), 'Missing audited retirement reason');
          for (const id of disposition.caseIds) {
            const witness = proof(id, 'retirement');
            require(witness?.negativePassed === true &&
              (witness.mode === 'unreachable' ||
                (witness.mode === 'redirect' &&
                  actions.has(witness.destinationAction) &&
                  cases.get(id).action ===
                    witness.destinationAction)), `No negative/destination test for retirement: ${id}`);
          }
          break;
      }
    }
    const record = {
      source,
      class: disposition?.class ?? 'unresolved',
      caseIds: disposition?.caseIds ?? [],
      issues,
      resolved: issues.length === 0,
    };
    visiting.delete(source);
    records.set(source, record);
    return record;
  };
  for (const source of rows.keys()) resolveSource(source);

  const resolveDelegatedOwnerRoot = (source) => {
    const seen = new Set();
    let current = source;
    while (current && !seen.has(current)) {
      seen.add(current);
      const next = dispositions.get(current);
      if (next?.class !== 'delegated') return current;
      current = next.ownerSource;
    }
    return undefined;
  };

  // A rendered marker is an identity hint, not an exercised instance. Each
  // visible occurrence needs its own case binding, even when labels repeat.
  const runtimeUnresolved = [];
  for (const control of runtimeControls) {
    const disposition = dispositions.get(control.marker);
    const record = records.get(control.marker);
    const instance = disposition?.instances?.find(
      ({ state, index }) => state === control.state && index === control.index,
    );
    const unresolved = (reason) => runtimeUnresolved.push({ ...control, reason });
    if (control.status !== 'source-witnessed') unresolved('Unresolved or stale runtime identity');
    else if (!record?.resolved) unresolved('Runtime source has no resolved disposition');
    else if (
      disposition.class === 'noninteractive' &&
      !potentiallyInteractive(rows.get(control.marker)) &&
      !potentiallyInteractive({ tag: control.tag, props: { role: control.role } })
    ) {
      // Reviewed passive landmarks/data are not fabricated click obligations.
    } else if (disposition.class === 'delegated') {
      const ownerRoot = resolveDelegatedOwnerRoot(disposition.ownerSource);
      if (
        !ownerRoot ||
        !instance ||
        !Array.isArray(instance.caseIds) ||
        instance.caseIds.length === 0 ||
        !instance.caseIds.every((id) => {
          if (!disposition.caseIds.includes(id)) return false;
          const result = results.get(id);
          return (
            result?.status === 'passed' &&
            result.sourceProofs?.some(
              (entry) =>
                entry.source === control.marker &&
                entry.kind === 'delegated' &&
                entry.trusted === true &&
                entry.ownerSource === disposition.ownerSource &&
                entry.rendered === true &&
                (entry.state === undefined || entry.state === control.state) &&
                (entry.index === undefined || entry.index === control.index),
            ) &&
            result.witnesses?.some(
              (entry) =>
                entry.match === 'semantic-action' &&
                entry.trusted === true &&
                entry.source === ownerRoot &&
                entry.state === control.state &&
                entry.unique === true,
            )
          );
        })
      )
        unresolved('No unique trusted delegated dispatch for this rendered wrapper instance');
    } else if (
      !instance ||
      !Array.isArray(instance.caseIds) ||
      instance.caseIds.length === 0 ||
      !instance.caseIds.every((id) => {
        if (!disposition.caseIds.includes(id)) return false;
        const result = results.get(id);
        if (
          disposition.class === 'retired' &&
          !result?.sourceProofs?.some(
            (proof) =>
              proof.source === control.marker &&
              proof.kind === 'retirement' &&
              proof.mode === 'redirect',
          )
        )
          return false;
        return (
          result?.status === 'passed' &&
          result.witnesses?.some(
            (entry) =>
              entry.match === 'semantic-action' &&
              entry.trusted === true &&
              entry.source === control.marker &&
              entry.state === control.state &&
              entry.index === control.index &&
              entry.unique === true,
          )
        );
      })
    )
      unresolved('No unique trusted action/outcome for this rendered instance');
  }
  const resolved = [...records.values()];
  const unresolvedRecords = resolved.filter(({ resolved: isResolved }) => !isResolved);
  const unresolvedByKind = Object.fromEntries(
    ['jsx', 'catalog', 'call'].map((kind) => [
      kind,
      unresolvedRecords.filter(({ source }) => rows.get(source)?.kind === kind).length,
    ]),
  );
  return {
    qualified: identityIssues.length === 0,
    identityIssues,
    records: resolved,
    unresolved: unresolvedRecords.map(({ source }) => source),
    unresolvedByKind,
    runtimeUnresolved,
    outcomeUnresolved,
    classCounts: Object.fromEntries(
      [...classes, 'unresolved'].map((kind) => [
        kind,
        resolved.filter((row) => row.class === kind).length,
      ]),
    ),
  };
}
