import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { evidenceDigest, sourceInventoryDigest } from './control-dispositions.mjs';

const read = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
const sha256 = /^[a-f0-9]{64}$/u;
const digest = (data) => createHash('sha256').update(data).digest('hex');
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const serialize = (value) => `${JSON.stringify(value, null, 2)}\n`;

function nativeBuildContext(catalog, inventory, requirements, binding) {
  const { candidate_sha, build_identity, source_inventory_sha256 } = requirements;
  assert.equal(requirements.origin, 'independent-preflight', 'Missing independent preflight');
  assert(
    text(requirements.review?.by) &&
      text(requirements.review?.reason) &&
      Number.isFinite(Date.parse(requirements.review?.at)),
    'Missing preflight review',
  );
  assert(/^[a-f0-9]{40}$/u.test(candidate_sha), 'Missing exact candidate SHA');
  assert.equal(candidate_sha, inventory.sha, 'Stale inventory source');
  assert.equal(candidate_sha, catalog.editorSource, 'Stale catalog source');
  assert.equal(candidate_sha, binding.candidateSha, 'Stale bound source');
  assert.equal(source_inventory_sha256, sourceInventoryDigest(inventory), 'Stale inventory digest');
  assert.equal(source_inventory_sha256, catalog.sourceInventorySha256, 'Stale catalog inventory');
  assert.equal(requirements.catalog_sha256, evidenceDigest(catalog), 'Stale catalog digest');
  assert(sha256.test(build_identity), 'Missing exact build identity');
  assert.equal(build_identity, binding.buildIdentity, 'Stale bound build');
  assert(
    [binding.manifestPath, binding.stageRoot, binding.profileRoot, binding.executablePath].every(
      (path) => text(path) && isAbsolute(path),
    ) &&
      Number.isSafeInteger(binding.mainPid) &&
      binding.mainPid > 0 &&
      /^w-\d+$/u.test(binding.nativeWindowId) &&
      binding.nativeWindowId === `w-${binding.hwnd}` &&
      /^windows-proc-v1:\d+:\d+$/u.test(binding.processInstance) &&
      binding.targetUrl === 'joy-media-app://renderer/index.html' &&
      Number.isFinite(Date.parse(binding.boundAt)),
    'Incomplete candidate process, window or isolated profile binding',
  );
  const manifestBytes = readFileSync(binding.manifestPath);
  assert.equal(digest(manifestBytes), build_identity, 'Changed build manifest');
  const manifest = JSON.parse(manifestBytes.toString('utf8').replace(/^\uFEFF/u, ''));
  assert.equal(manifest.schema, 'joy-v116-candidate/v1', 'Unknown build manifest schema');
  assert.equal(manifest.source?.head, candidate_sha, 'Stale build manifest source');
  assert.equal(manifest.stage, binding.stageRoot, 'Wrong bound stage');
  const verified = (leaf) => {
    const matches = manifest.artifacts.filter(({ path }) => path === leaf);
    assert.equal(matches.length, 1, `Missing or duplicate build artifact: ${leaf}`);
    const hash = digest(readFileSync(join(binding.stageRoot, leaf)));
    assert.equal(matches[0].sha256, hash, `Changed build artifact: ${leaf}`);
    return hash;
  };
  const executableSha256 = digest(readFileSync(binding.executablePath));
  assert.equal(binding.executableSha256, executableSha256, 'Changed bound executable');
  const rendererSha256 = verified('renderer/index.html');
  assert.equal(catalog.stage?.entry, rendererSha256, 'Stale catalog renderer');
  const rendererBindings = binding.artifacts?.filter(({ role }) => role === 'renderer');
  assert.equal(rendererBindings?.length, 1, 'Missing or duplicate running renderer binding');
  const [renderer] = rendererBindings;
  assert(isAbsolute(renderer.path), 'Missing exact running renderer path');
  const rendererEntry = relative(binding.stageRoot, renderer.path).replaceAll('\\', '/');
  assert(/^renderer\/assets\/[\w.-]+\.js$/u.test(rendererEntry), 'Foreign running renderer path');
  assert.equal(renderer.sha256, verified(rendererEntry), 'Changed running renderer module');
  const entryHtml = readFileSync(join(binding.stageRoot, 'renderer/index.html'), 'utf8');
  const rendererAsset = rendererEntry.slice('renderer/'.length);
  assert(
    entryHtml.includes(`src="/${rendererAsset}"`) || entryHtml.includes(`src="./${rendererAsset}"`),
    'Running renderer module is absent from the staged entry',
  );
  return {
    processId: binding.mainPid,
    processInstance: binding.processInstance,
    windowId: binding.nativeWindowId,
    isolatedProfile: binding.profileRoot,
    build_identity,
    executableSha256,
    rendererSha256,
    rendererModuleSha256: renderer.sha256,
    mainSha256: verified('dist/main/electron-entry.js'),
    preloadSha256: verified('dist/preload/preload.cjs'),
    workerSha256: verified('worker/index.js'),
  };
}

function snapshotFor(step, context, usedSnapshots) {
  const { snapshot, windows, at } = step;
  const info = snapshot?.data;
  assert(
    snapshot?.ok === true &&
      snapshot.command === 'snapshot' &&
      info?.complete === true &&
      info.window?.id === context.windowId &&
      text(info.snapshot_id) &&
      info.tree &&
      Number.isFinite(Date.parse(at)),
    'Missing complete scoped native snapshot',
  );
  assert(!usedSnapshots.has(info.snapshot_id), `Reused native snapshot: ${info.snapshot_id}`);
  usedSnapshots.add(info.snapshot_id);
  assert(windows?.ok === true && windows.command === 'list-windows', 'Missing native window list');
  const matches = windows.data.filter(({ id }) => id === context.windowId);
  assert(
    matches.length === 1 &&
      matches[0].pid === context.processId &&
      matches[0].process_instance === context.processInstance &&
      matches[0].title === info.window.title,
    'Wrong native window or process instance',
  );
  return info;
}

function nativeMatches(tree, target) {
  assert(text(target?.name) && text(target.role), 'Missing preflight native selector');
  assert(target.ancestor === undefined || text(target.ancestor), 'Invalid native ancestor');
  const matches = [];
  const visit = (node, scoped) => {
    if (
      scoped &&
      node.name === target.name &&
      node.role === target.role &&
      !node.states?.includes('offscreen')
    )
      matches.push(node);
    for (const child of node.children ?? []) visit(child, scoped || node.name === target.ancestor);
  };
  visit(tree, target.ancestor === undefined);
  return matches;
}

function inspectOutcome(tree, expected, projections) {
  assert(
    projections &&
      Object.keys(expected).length > 0 &&
      isDeepStrictEqual(Object.keys(projections).sort(), Object.keys(expected).sort()),
    'Preflight native outcome projections must cover every expected field',
  );
  return Object.fromEntries(
    Object.entries(projections).map(([field, { target, property, state }]) => {
      const nodes = nativeMatches(tree, target);
      assert(nodes.length <= 1, `Ambiguous native outcome: ${field}`);
      const [node] = nodes;
      if (property === 'exists') return [field, node !== undefined];
      assert(node, `Missing native outcome: ${field}`);
      if (property === 'state') {
        assert(text(state), `Missing native state name: ${field}`);
        return [field, node.states?.includes(state) === true];
      }
      assert(['name', 'role', 'value', 'description'].includes(property), 'Invalid native field');
      assert(typeof node[property] === 'string', `Missing native property: ${field}`);
      return [field, node[property]];
    }),
  );
}

/** Convert inspected Agent Desktop captures without changing the independent preflight cases. */
export function importNativeControlReceipts({
  catalog,
  inventory,
  requirements,
  binding,
  captures,
}) {
  const nativeContext = nativeBuildContext(catalog, inventory, requirements, binding);
  const { processId, windowId } = nativeContext;
  const required = new Map(requirements.cases.map((item) => [item.id, item]));
  assert.equal(required.size, requirements.cases.length, 'Duplicate preflight case');
  const registrations = new Set(catalog.rows.map(({ id }) => id));
  assert.equal(registrations.size, catalog.rows.length, 'Duplicate catalog action');
  assert(Array.isArray(captures) && captures.length > 0, 'No native attempts captured');
  const usedCases = new Set();
  const usedSnapshots = new Set();
  const states = new Set();
  const expected = [];
  const observations = [];
  const nativeReceipts = [];
  for (const capture of captures) {
    const item = required.get(capture.caseId);
    assert(
      item?.input === 'agent-desktop-mcp' &&
        registrations.has(item.action) &&
        text(item.state) &&
        text(item.nativeCommand),
      `Unknown or nonnative preflight case: ${capture.caseId}`,
    );
    assert(!usedCases.has(item.id), `Duplicate native attempt: ${item.id}`);
    assert(
      !item.sourceRefs?.length,
      `Native snapshot alone cannot attest JSX source execution: ${item.id}`,
    );
    usedCases.add(item.id);
    assert(
      Date.parse(binding.boundAt) <= Date.parse(capture.before?.at) &&
        Date.parse(capture.before.at) < Date.parse(capture.actionAt) &&
        Date.parse(capture.actionAt) < Date.parse(capture.after?.at),
      `Missing chronological before/action/after evidence: ${item.id}`,
    );
    const before = snapshotFor(capture.before, nativeContext, usedSnapshots);
    const after = snapshotFor(capture.after, nativeContext, usedSnapshots);
    const matches = nativeMatches(before.tree, item.nativeTarget);
    assert.equal(matches.length, 1, `Missing or ambiguous native action target: ${item.id}`);
    const targetRef = matches[0].ref_id;
    assert(
      typeof targetRef === 'string' &&
        targetRef.startsWith(`@${before.snapshot_id}:`) &&
        /^e\d+$/u.test(targetRef.slice(before.snapshot_id.length + 2)) &&
        capture.request?.command === item.nativeCommand &&
        capture.request.targetRef === targetRef,
      `Wrong native action request: ${item.id}`,
    );
    assert.equal(capture.action?.command, item.nativeCommand, `Wrong native action: ${item.id}`);
    const observed = inspectOutcome(after.tree, item.expected, item.nativeOutcome);
    const passed =
      delivered(capture.action, item.nativeCommand, before.window) &&
      isDeepStrictEqual(observed, item.expected);
    states.add(item.state);
    expected.push(item);
    observations.push({ id: item.id, status: passed ? 'passed' : 'failed', observed });
    nativeReceipts.push({
      caseId: item.id,
      processId,
      windowId,
      before: {
        snapshotId: before.snapshot_id,
        processId,
        windowId,
        targetRef,
        targetMatches: 1,
        at: capture.before.at,
        captureSha256: evidenceDigest(capture.before),
      },
      request: { command: item.nativeCommand, targetRef, processId, windowId },
      action: capture.action,
      actionAt: capture.actionAt,
      after: {
        snapshotId: after.snapshot_id,
        processId,
        windowId,
        inspected: true,
        observed,
        at: capture.after.at,
        captureSha256: evidenceDigest(capture.after),
      },
    });
  }
  return {
    source: requirements.candidate_sha,
    candidate_sha: requirements.candidate_sha,
    build_identity: requirements.build_identity,
    source_inventory_sha256: requirements.source_inventory_sha256,
    finished: true,
    states: [...states].map((id) => ({ id, dom: [] })),
    expected,
    observations,
    nativeContext,
    nativeReceipts,
    bindingSha256: evidenceDigest(binding),
  };
}

function delivered(result, command, window, verified = false) {
  return (
    result?.ok === true &&
    result.command === command &&
    (verified
      ? result.data?.disposition?.delivery === 'delivered_verified'
      : ['delivered_verified', 'delivered_unverified'].includes(
          result.data?.disposition?.delivery,
        )) &&
    result.data?.steps?.some(
      ({ mechanism, outcome }) => mechanism === 'semantic_api' && outcome === 'succeeded',
    ) &&
    result.data?.surfaces?.some(
      ({ id, title, type }) => type === 'window' && id === window.id && title === window.title,
    )
  );
}

function routeEvidence(route, registration, window) {
  const view = registration.category === 'menu';
  const hub = registration.hub;
  const tool = registration.target.split('/').at(-1);
  const scope = view ? 'Application menu' : hub === 'create' ? 'Create tools' : 'Enhance tools';
  const role = view ? 'menuitem' : 'tab';
  const match = ({ name, ancestors, ref }) =>
    name === registration.label &&
    ancestors.includes(scope) &&
    ancestors.includes(window.title) &&
    !!ref;
  const exact =
    route.id === registration.id &&
    route.label === registration.label &&
    route.kind === (view ? 'view' : 'feature') &&
    (view ? registration.menu === 'view' : route.hub === hub && route.tool === tool);
  return {
    exact,
    target: route.seen?.length === 1 && route.seen[0].role === role && match(route.seen[0]),
    invoked: delivered(route.action, 'click', window),
    trusted: route.after?.events?.some(
      (event) =>
        event.trusted === true &&
        event.role === role &&
        (view
          ? event.text === registration.label
          : event.label === registration.label && event.tool === tool),
    ),
    opened: !view || delivered(route.open, 'expand', window, true),
    closed: !view || route.menuClosed === true,
    selected:
      route.after?.id === route.id &&
      route.after.dom.filter(
        ({ shown, label, selected }) =>
          shown === true && label === registration.label && selected === 'true',
      ).length === 1,
    terminal:
      route.terminal?.filter(
        ({ role, name, ancestors, states }) =>
          role === 'tab' &&
          name === registration.label &&
          ancestors.includes(window.title) &&
          ancestors.includes(view ? registration.label : scope) &&
          states.includes('selected'),
      ).length === 1,
  };
}

export function importNativeControlRoutes(catalog, artifacts) {
  const source = catalog.editorSource;
  const registrations = new Map(catalog.rows.map((row) => [row.id, row]));
  assert(source && catalog.stage?.entry, 'Catalog lacks source or staged renderer identity');
  assert.equal(registrations.size, catalog.rows.length, 'Duplicate catalog action');
  const run = { source, finished: true, states: [], expected: [], observations: [] };
  const seen = new Set();

  const add = (action, state, sequence, outcome, artifact, passed) => {
    const id = `${action}@${state}/agent-desktop-mcp/${sequence}`;
    assert(!seen.has(id), `Duplicate native action receipt: ${id}`);
    seen.add(id);
    run.expected.push({
      id,
      action,
      state,
      input: 'agent-desktop-mcp',
      variant: 'semantic-uia',
      expected: Object.fromEntries(Object.keys(outcome).map((key) => [key, true])),
    });
    run.observations.push({
      id,
      status:
        passed === true && Object.values(outcome).every((value) => value === true)
          ? 'passed'
          : 'failed',
      observed: Object.fromEntries(
        Object.entries(outcome).map(([key, value]) => [key, value === true]),
      ),
      evidence: artifact,
    });
  };

  for (const { evidence, report, build } of artifacts) {
    assert.equal(build.commit, source, `Stale native source: ${evidence}`);
    assert.equal(build.renderer, catalog.stage.entry, `Stale native renderer: ${evidence}`);
    const reportSource = typeof report.source === 'string' ? report.source : report.source?.commit;
    assert.equal(reportSource, source, `Stale native report: ${evidence}`);
    if (typeof report.source === 'object') {
      assert.equal(
        report.source.renderer,
        build.renderer,
        `Stale native report renderer: ${evidence}`,
      );
    }
    assert(
      Array.isArray(report.rows) && report.rows.length > 0,
      `Empty native receipt: ${evidence}`,
    );
    const window = report.ready ?? report;
    assert(/^w-\d+$/u.test(window.id) && window.title, `Missing scoped native window: ${evidence}`);
    const first = report.rows[0]?.before?.sequence ?? 'fullscreen';
    const state = `native-mcp/${window.id}/${first}`;
    assert(!run.states.some(({ id }) => id === state), `Duplicate native state: ${state}`);
    run.states.push({ id: state, dom: [], evidence });

    if (report.ready && report.catalog) {
      const action = 'menu/view/view.fullscreen';
      const registration = registrations.get(action);
      assert(registration && report.rows.length === 2, 'Invalid fullscreen receipt');
      for (const [index, row] of report.rows.entries()) {
        const fullscreen = index === 0;
        const observed = row.observed;
        add(
          action,
          state,
          index + 1,
          {
            exact:
              row.fullscreen === fullscreen &&
              report.catalog.includes(registration.label) &&
              row.opener?.name === 'View' &&
              row.leaf?.name.split(' F11')[0] === registration.label,
            opened: delivered(row.open, 'expand', window, true),
            invoked: delivered(row.click, 'click', window),
            trusted:
              observed?.dom.clicks.filter(
                ({ trusted, label }) => trusted === true && label === registration.label,
              ).length ===
              index + 1,
            transitioned:
              observed?.id === window.id &&
              observed.title === window.title &&
              observed.fullscreen === fullscreen &&
              observed.windowEvents.includes(
                fullscreen ? 'enter-full-screen' : 'leave-full-screen',
              ),
            isolated:
              observed?.focused === false && observed.focusable === false && observed.opacity === 0,
          },
          evidence,
          row.passed,
        );
      }
    } else {
      for (const route of report.rows) {
        const registration = registrations.get(route.id);
        assert(
          registration && ['menu', 'feature'].includes(registration.category),
          `Unknown native route: ${route.id}`,
        );
        assert.equal(route.source, source, `Stale native route: ${route.id}`);
        assert(
          Number.isSafeInteger(route.before?.sequence),
          `Missing native attempt number: ${route.id}`,
        );
        add(
          route.id,
          state,
          route.before.sequence,
          routeEvidence(route, registration, window),
          evidence,
          route.passed,
        );
      }
    }
  }
  return run;
}

function writeQualifiedRun(paths) {
  const [inventory, catalog, requirements, binding, captures, receiptPath, outputPath] = paths;
  assert(
    paths.length === 7,
    'Usage: node native-control-evidence.mjs --v3 <inventory.json> <catalog.json> <requirements.json> <binding.json> <captures.json> <receipt.json> <run.json>',
  );
  assert.notEqual(resolve(receiptPath), resolve(outputPath), 'Use distinct receipt and run paths');
  const receipt = importNativeControlReceipts({
    inventory: read(inventory),
    catalog: read(catalog),
    requirements: read(requirements),
    binding: read(binding),
    captures: read(captures),
  });
  const bytes = serialize(receipt);
  const sha = digest(bytes);
  const evidenceId = `agent-desktop-mcp/${sha}`;
  const run = {
    source: receipt.source,
    finished: receipt.finished,
    states: receipt.states,
    expected: receipt.expected,
    observations: receipt.observations.map((observation) => ({
      ...observation,
      evidenceIds: [evidenceId],
    })),
    evidenceRecords: [
      {
        id: evidenceId,
        kind: 'native',
        path: relative(dirname(resolve(outputPath)), resolve(receiptPath)),
        sha256: sha,
        candidate_sha: receipt.candidate_sha,
        build_identity: receipt.build_identity,
        inspected: true,
      },
    ],
  };
  writeFileSync(receiptPath, bytes, { flag: 'wx' });
  writeFileSync(outputPath, serialize(run), { flag: 'wx' });
  if (receipt.observations.some(({ status }) => status !== 'passed')) process.exitCode = 1;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === import.meta.filename &&
  process.argv[2] === '--v3'
) {
  writeQualifiedRun(process.argv.slice(3));
} else if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [catalog, output, ...evidence] = process.argv.slice(2);
  if (!catalog || !output || !evidence.length) {
    throw Error(
      'Usage: node native-control-evidence.mjs <catalog.json> <output.json> <native receipt.json> [...]',
    );
  }
  const run = importNativeControlRoutes(
    read(catalog),
    evidence.map((file) => ({
      evidence: file,
      report: read(file),
      build: read(join(dirname(file), 'source.json')),
    })),
  );
  writeFileSync(output, `${JSON.stringify(run, null, 2)}\n`);
  console.log(
    `${run.observations.filter(({ status }) => status === 'passed').length} passed attempts, ${run.observations.length} total`,
  );
}
