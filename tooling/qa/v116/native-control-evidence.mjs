import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const read = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));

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

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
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
