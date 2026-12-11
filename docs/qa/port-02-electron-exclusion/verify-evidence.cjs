'use strict';

// Checks these recorded runs and their harness binding; it is not a migration gate.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const read = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, name), 'utf8'));
const hash = (name) =>
  crypto
    .createHash('sha256')
    .update(fs.readFileSync(path.join(__dirname, name)))
    .digest('hex');
const runtimeHash = 'e048632e03fabc96de5e10afbebc0aa31f4e1674155ea3d270597fe7523f9d80';
const release = read('released-v1.1.2-inspection.json');
assert.equal(
  release.archiveSha256,
  'ff4a34dae07fc2ef9b814930bf98e74a36c9acde6c7052b9117eace4014f9801',
);
assert.equal(release.files['resources/app/package.json'].manifest.name, '@joy-media/desktop');
assert.equal(release.files['resources/app/package.json'].manifest.version, '1.1.2');
assert(
  release.files['resources/app/dist/main/electron-entry.js'].lockExcerpt.some((line) =>
    line.text.includes('requestSingleInstanceLock'),
  ),
);

for (const filename of ['windows-packaged-final-1.json', 'windows-packaged-final-2.json']) {
  const run = read(filename);
  assert.equal(run.status, 'complete');
  assert.equal(run.runtime.electron, '44.3.0');
  assert.equal(run.runtime.inputExeSha256, runtimeHash);
  assert.equal(run.harness.runnerSha256, hash('run.cjs'));
  assert.equal(run.harness.fixtureSha256, hash('fixture.cjs'));
  assert.match(run.launchMode, /resources\/app/);
  assert.equal(run.cases.length, 11);
  const byId = new Map(run.cases.map((item) => [item.id, item]));
  for (const item of run.cases) {
    assert.equal(item.first.lock.isPackaged, true);
    assert.equal(item.second.lock.isPackaged, true);
    assert.equal(item.first.lock.acquired, true);
    assert.equal(item.first.lock.holdingLock, true);
    assert.equal(item.first.ready.origin, 'joy-media-app://renderer');
    assert.equal(item.first.lock.userData, item.first.lock.sessionData);
    assert.equal(item.first.lock.userData, item.first.ready.storagePath);
    assert.equal(item.first.lock.userData, item.second.lock.userData);
    assert.equal(item.second.lock.userData, item.second.lock.sessionData);
    assert.notEqual(item.first.lock.pid, item.second.lock.pid);
    assert.notEqual(
      path.win32.dirname(item.first.lock.executable),
      path.win32.dirname(item.second.lock.executable),
    );
    const firstExe = path.win32.basename(item.first.lock.executable);
    const secondExe = path.win32.basename(item.second.lock.executable);
    if (item.id.startsWith('different-names-')) {
      assert.equal(firstExe, 'new-writer.exe');
      assert.equal(secondExe, 'joy-media.exe');
    } else {
      assert.equal(firstExe, 'joy-media.exe');
      assert.equal(secondExe, 'joy-media.exe');
    }
    if (item.id.startsWith('joy-package-identity-')) {
      assert.equal(item.first.lock.name, '@joy-media/desktop');
      assert.equal(item.second.lock.name, '@joy-media/desktop');
      assert.equal(item.first.lock.appId, null);
      assert.equal(item.second.lock.appId, null);
      assert.deepEqual([item.first.lock.version, item.second.lock.version].sort(), [
        '1.1.2',
        '1.1.4',
      ]);
    }
    if (
      [
        'same-name-different-identities',
        'different-names-different-identities',
        'different-names-first-releases-lock',
        'different-names-second-bypasses-lock',
        'different-names-first-exits-while-second-runs',
      ].includes(item.id)
    ) {
      assert.notEqual(item.first.lock.name, item.second.lock.name);
      assert.notEqual(item.first.lock.appId, item.second.lock.appId);
    }
    assert.equal(item.legacyWriteSurvivedRestart, true);
    assert.equal(
      item.steps.find((step) => step.action === 'read after legacy reopen').values[
        'legacy-reopened'
      ],
      'legacy-wrote-after-current-exit',
    );
  }
  for (const id of [
    'joy-package-identity-current-first',
    'joy-package-identity-legacy-first',
    'same-name-shared-identity-current-first',
    'same-name-shared-identity-legacy-first',
    'same-name-different-identities',
    'different-names-shared-identity',
    'different-names-different-identities',
  ]) {
    const item = byId.get(id);
    assert.equal(item.second.lock.requested, true);
    assert.equal(item.second.lock.acquired, false);
    assert.equal(item.second.lock.holdingLock, false);
    assert.equal(item.simultaneous, false);
    assert.equal(
      item.steps.find((step) => step.action === 'read after first exit').values.seed,
      'first-seed',
    );
  }
  for (const id of [
    'same-name-first-releases-lock',
    'different-names-first-releases-lock',
    'different-names-second-bypasses-lock',
    'different-names-first-exits-while-second-runs',
  ]) {
    const item = byId.get(id);
    assert.equal(item.simultaneous, true);
    assert.equal(item.second.ready.origin, 'joy-media-app://renderer');
    assert.equal(item.second.ready.storagePath, item.first.ready.storagePath);
    assert.equal(
      item.steps.find((step) => step.action === 'read while both alive').values.seed,
      undefined,
    );
    assert.equal(
      item.steps.find((step) => step.action === 'write while both alive' && step.actor === 'second')
        .values.second,
      'concurrent-second',
    );
    assert.equal(
      item.steps.find((step) => step.action === 'read second write while both alive').values.second,
      undefined,
    );
    assert.equal(
      item.steps.find((step) => step.action === 'read on reopen').values.second,
      undefined,
    );
    if (id.includes('bypasses')) assert.equal(item.second.lock.requested, false);
    else assert.equal(item.second.lock.acquired, true);
  }
  const linger = byId.get('different-names-first-exits-while-second-runs');
  assert.equal(
    linger.steps.find((step) => step.action === 'write after first exit').values[
      'after-first-exit'
    ],
    'second-still-running',
  );
  assert.equal(
    linger.steps.find((step) => step.action === 'read on reopen').values['after-first-exit'],
    undefined,
  );
  assert.equal(run.differentProfileControl.simultaneous, true);
  assert.equal(run.differentProfileControl.first.lock.acquired, true);
  assert.equal(run.differentProfileControl.second.lock.acquired, true);
  assert.notEqual(
    run.differentProfileControl.first.lock.userData,
    run.differentProfileControl.second.lock.userData,
  );
  assert.equal(
    path.win32.basename(run.differentProfileControl.first.lock.executable),
    'joy-media.exe',
  );
  assert.equal(
    path.win32.basename(run.differentProfileControl.second.lock.executable),
    'joy-media.exe',
  );
  assert.equal(run.differentProfileControl.secondValues['profile-marker'], undefined);
}
console.log(
  'Verified 2 bound packaged-run records: 22 case executions plus 2 different-profile controls.',
);
