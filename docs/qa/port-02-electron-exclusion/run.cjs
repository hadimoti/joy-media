'use strict';

// Windows-only, synthetic Electron/localStorage experiment. No JOY code is run.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ORIGIN = 'joy-media-app://renderer';
const EXPECTED_RUNTIME = 'e048632e03fabc96de5e10afbebc0aa31f4e1674155ea3d270597fe7523f9d80';
const source = path.resolve(__dirname, '../../../apps/desktop/node_modules/electron/dist');
const fixture = path.join(__dirname, 'fixture.cjs');
const packaged = process.argv.slice(2).includes('--packaged');
if (process.argv.slice(2).some((arg) => arg !== '--packaged'))
  throw new Error('Only --packaged is supported');
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const mkdir = (directory) => fs.mkdirSync(directory, { recursive: true });

async function waitFor(description, fn, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = fn();
    if (result) return result;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function main() {
  if (process.platform !== 'win32') throw new Error('This experiment requires Windows');
  if (
    sha256(path.join(source, 'electron.exe')) !== EXPECTED_RUNTIME ||
    fs.readFileSync(path.join(source, 'version'), 'utf8').trim() !== '44.3.0'
  ) {
    throw new Error('Expected pinned Electron 44.3.0 runtime is absent or does not match');
  }
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'joy-port02-electron-probe-')));
  if (
    path.dirname(root).toLowerCase() !== parent.toLowerCase() ||
    !path.basename(root).startsWith('joy-port02-electron-probe-')
  ) {
    throw new Error('Disposable root is not a new direct child of the temporary directory');
  }
  const children = new Set();
  let counter = 0;
  const result = {
    schema: 'joy-port02-electron-exclusion/v1',
    startedAt: new Date().toISOString(),
    host: { platform: process.platform, release: os.release(), node: process.version },
    runtime: {
      electron: '44.3.0',
      inputExeSha256: EXPECTED_RUNTIME,
      source: 'candidate pinned Electron distribution',
    },
    harness: { runnerSha256: sha256(__filename), fixtureSha256: sha256(fixture) },
    launchMode: packaged
      ? 'synthetic resources/app, default_app.asar removed'
      : 'synthetic app directory passed to Electron default app',
    scope: 'Synthetic apps, one temporary userData per case, synthetic localStorage only',
    cases: [],
  };
  const rel = (value) => (typeof value === 'string' ? value.split(root).join('<TEMP>') : value);
  const sanitize = (value) => JSON.parse(JSON.stringify(value, (_key, current) => rel(current)));
  const events = (instance) => {
    try {
      return fs
        .readFileSync(instance.eventFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  };
  const childExit = (instance) =>
    instance.child.exitCode !== null || instance.child.signalCode !== null;
  const event = (instance, predicate, description) =>
    waitFor(description, () => {
      const found = events(instance).find(predicate);
      if (found) return found;
      if (childExit(instance))
        throw new Error(
          `${description}: process exited ${instance.child.exitCode}; events=${JSON.stringify(events(instance))}`,
        );
      return null;
    });

  try {
    const home = path.join(root, 'home');
    for (const directory of [
      home,
      path.join(home, 'roaming'),
      path.join(home, 'local'),
      path.join(home, 'temp'),
    ])
      mkdir(directory);
    const env = {};
    for (const key of [
      'SystemRoot',
      'WINDIR',
      'ComSpec',
      'PATH',
      'PATHEXT',
      'NUMBER_OF_PROCESSORS',
      'PROCESSOR_ARCHITECTURE',
    ]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'roaming'),
      LOCALAPPDATA: path.join(home, 'local'),
      TEMP: path.join(home, 'temp'),
      TMP: path.join(home, 'temp'),
    });

    process.stderr.write('Copying pinned Electron into two disposable runtime directories...\n');
    const runtimeA = path.join(root, 'runtime-A');
    const runtimeB = path.join(root, 'runtime-B');
    fs.cpSync(source, runtimeA, { recursive: true, errorOnExist: true });
    fs.cpSync(source, runtimeB, { recursive: true, errorOnExist: true });
    fs.renameSync(path.join(runtimeA, 'electron.exe'), path.join(runtimeA, 'joy-media.exe'));
    fs.renameSync(path.join(runtimeB, 'electron.exe'), path.join(runtimeB, 'joy-media.exe'));
    fs.copyFileSync(path.join(runtimeB, 'joy-media.exe'), path.join(runtimeB, 'new-writer.exe'));
    if (packaged) {
      fs.unlinkSync(path.join(runtimeA, 'resources', 'default_app.asar'));
      fs.unlinkSync(path.join(runtimeB, 'resources', 'default_app.asar'));
    }
    const executables = {
      legacy: path.join(runtimeA, 'joy-media.exe'),
      current: path.join(runtimeB, 'joy-media.exe'),
      renamed: path.join(runtimeB, 'new-writer.exe'),
    };
    for (const executable of Object.values(executables)) {
      if (sha256(executable) !== EXPECTED_RUNTIME)
        throw new Error('A synthetic runtime copy did not match');
    }
    const apps = {};
    function writeApp(directory, role, identity) {
      mkdir(directory);
      const appName =
        identity === 'joy-package'
          ? '@joy-media/desktop'
          : identity === 'shared'
            ? 'synthetic-shared'
            : `synthetic-${role}`;
      const manifest = {
        name: appName,
        version: role === 'legacy' ? '1.1.2' : '1.1.4',
        main: 'main.cjs',
      };
      if (identity === 'joy-package') Object.assign(manifest, { private: true, type: 'module' });
      else manifest.productName = appName;
      fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify(manifest));
      fs.copyFileSync(fixture, path.join(directory, 'main.cjs'));
    }
    for (const role of ['legacy', 'current'])
      for (const identity of ['shared', 'different', 'joy-package']) {
        const directory = path.join(root, `app-${role}-${identity}`);
        writeApp(directory, role, identity);
        apps[`${role}-${identity}`] = directory;
      }
    function preparePackagedApps(identity) {
      if (!packaged) return;
      writeApp(path.join(runtimeA, 'resources', 'app'), 'legacy', identity);
      writeApp(path.join(runtimeB, 'resources', 'app'), 'current', identity);
    }

    async function start(role, identity, executable, profile, name, requestLock = true) {
      const control = path.join(root, 'control', `${++counter}-${name}`);
      mkdir(control);
      mkdir(profile);
      const config = {
        root,
        profile,
        control,
        instance: name,
        requestLock,
        appId:
          identity === 'joy-package'
            ? null
            : identity === 'shared'
              ? 'synthetic.shared.probe'
              : `synthetic.${role}.probe`,
      };
      const configPath = path.join(control, 'config.json');
      fs.writeFileSync(configPath, JSON.stringify(config));
      const args = packaged
        ? [`--user-data-dir=${profile}`]
        : [apps[`${role}-${identity}`], `--user-data-dir=${profile}`];
      const child = spawn(executable, args, {
        cwd: control,
        env: { ...env, JOY_PROBE_CONFIG: configPath },
        windowsHide: true,
        stdio: 'ignore',
      });
      children.add(child);
      child.once('exit', () => children.delete(child));
      const instance = { child, control, eventFile: path.join(control, 'events.jsonl'), seq: 0 };
      const lock = await event(instance, (item) => item.type === 'lock', `${name} lock`);
      const relativeAppPath = path.relative(root, lock.appPath);
      if (
        lock.isPackaged !== packaged ||
        relativeAppPath === '' ||
        relativeAppPath === '..' ||
        relativeAppPath.startsWith('..' + path.sep) ||
        path.isAbsolute(relativeAppPath)
      ) {
        throw new Error(`${name} did not load the expected disposable app mode/path`);
      }
      let ready;
      if (lock.acquired || !lock.requested) {
        ready = await event(
          instance,
          (item) => item.type === 'ready' || item.type === 'fatal',
          `${name} ready`,
        );
        if (ready.type !== 'ready') throw new Error(`${name} failed: ${ready.message}`);
        if (
          ready.origin !== ORIGIN ||
          lock.userData.toLowerCase() !== profile.toLowerCase() ||
          lock.sessionData.toLowerCase() !== profile.toLowerCase() ||
          ready.storagePath.toLowerCase() !== profile.toLowerCase()
        ) {
          throw new Error(
            `${name} did not use the expected synthetic origin and profile: ${JSON.stringify({ lock, ready })}`,
          );
        }
      } else {
        await waitFor(`${name} rejected process exit`, () => childExit(instance));
      }
      return { instance, lock, ready };
    }

    async function command(instance, op, key, value) {
      if (childExit(instance)) throw new Error('Cannot command an exited synthetic instance');
      const seq = ++instance.seq;
      const temp = path.join(instance.control, 'command.tmp');
      fs.writeFileSync(temp, JSON.stringify({ seq, op, key, value }));
      fs.renameSync(temp, path.join(instance.control, 'command.json'));
      if (op === 'quit') {
        await event(
          instance,
          (item) => item.type === 'quit' && item.seq === seq,
          'quit acknowledgement',
        );
        await waitFor('synthetic process exit', () => childExit(instance));
        if (instance.child.exitCode !== 0)
          throw new Error(`Synthetic process exited ${instance.child.exitCode}`);
        return;
      }
      const reply = await event(
        instance,
        (item) => (item.type === 'response' || item.type === 'error') && item.seq === seq,
        `${op} response`,
      );
      if (reply.type === 'error') throw new Error(reply.message);
      if (op === 'release') return reply.value;
      if (reply.value.origin !== ORIGIN || (op === 'write' && reply.value.values[key] !== value)) {
        throw new Error(`Renderer ${op} did not observe its own synthetic value`);
      }
      return reply.value.values;
    }

    async function runCase(spec) {
      process.stderr.write(`Running ${spec.id}...\n`);
      preparePackagedApps(spec.identity);
      const profile = path.join(root, 'profiles', spec.id);
      const entry = { id: spec.id, firstRole: spec.first, secondRole: spec.second, steps: [] };
      const run = (role, name, requestLock = true) =>
        start(
          role,
          spec.identity,
          executables[role === 'current' && spec.renamed ? 'renamed' : role],
          profile,
          name,
          requestLock,
        );
      const first = await run(spec.first, `${spec.id}-first`);
      if (!first.lock.acquired) throw new Error('First synthetic app failed to acquire its lock');
      entry.first = { lock: first.lock, ready: first.ready };
      entry.steps.push({
        actor: 'first',
        action: 'write seed',
        values: await command(first.instance, 'write', 'seed', 'first-seed'),
      });
      if (spec.releaseFirst) {
        const released = await command(first.instance, 'release');
        entry.steps.push({ actor: 'first', action: 'release lock while running', ...released });
        if (released.holdingLock) throw new Error('First fixture did not release its lock');
      }
      const second = await run(spec.second, `${spec.id}-second`, !spec.secondBypassesLock);
      entry.second = { lock: second.lock, ready: second.ready ?? null };
      entry.firstSecondInstanceEvent = events(first.instance).some(
        (item) => item.type === 'second-instance',
      );
      if (second.lock.acquired || !second.lock.requested) {
        entry.simultaneous =
          !childExit(first.instance) &&
          !childExit(second.instance) &&
          first.instance.child.pid !== second.instance.child.pid;
        entry.steps.push({
          actor: 'second',
          action: 'read while both alive',
          values: await command(second.instance, 'read'),
        });
        entry.steps.push({
          actor: 'second',
          action: 'write while both alive',
          values: await command(second.instance, 'write', 'second', 'concurrent-second'),
        });
        entry.steps.push({
          actor: 'first',
          action: 'read second write while both alive',
          values: await command(first.instance, 'read'),
        });
        entry.steps.push({
          actor: 'first',
          action: 'write while both alive',
          values: await command(first.instance, 'write', 'first', 'concurrent-first'),
        });
        entry.steps.push({
          actor: 'second',
          action: 'read first write while both alive',
          values: await command(second.instance, 'read'),
        });
        if (spec.firstExitsBeforeSecond) {
          await command(first.instance, 'quit');
          entry.steps.push({
            actor: 'second',
            action: 'read after first exit',
            values: await command(second.instance, 'read'),
          });
          entry.steps.push({
            actor: 'second',
            action: 'write after first exit',
            values: await command(
              second.instance,
              'write',
              'after-first-exit',
              'second-still-running',
            ),
          });
          await command(second.instance, 'quit');
        } else {
          await command(second.instance, 'quit');
          entry.steps.push({
            actor: 'first',
            action: 'read after second exit',
            values: await command(first.instance, 'read'),
          });
          await command(first.instance, 'quit');
        }
      } else {
        entry.simultaneous = false;
        await command(first.instance, 'quit');
        const secondAfterExit = await run(spec.second, `${spec.id}-second-after-first-exit`);
        if (!secondAfterExit.lock.acquired)
          throw new Error('Second synthetic app could not start after first exited');
        entry.steps.push({
          actor: 'second',
          action: 'read after first exit',
          values: await command(secondAfterExit.instance, 'read'),
        });
        entry.steps.push({
          actor: 'second',
          action: 'write after first exit',
          values: await command(secondAfterExit.instance, 'write', 'second', 'serial-second'),
        });
        await command(secondAfterExit.instance, 'quit');
      }
      // Always prove whether the legacy fixture can start and write after the current one is gone.
      const legacy = await run('legacy', `${spec.id}-legacy-reopen`);
      if (!legacy.lock.acquired)
        throw new Error('Legacy fixture failed to reopen after current fixture exited');
      entry.steps.push({
        actor: 'legacy',
        action: 'read on reopen',
        values: await command(legacy.instance, 'read'),
      });
      entry.steps.push({
        actor: 'legacy',
        action: 'write on reopen',
        values: await command(
          legacy.instance,
          'write',
          'legacy-reopened',
          'legacy-wrote-after-current-exit',
        ),
      });
      await command(legacy.instance, 'quit');
      const current = await run('current', `${spec.id}-current-reopen`);
      if (!current.lock.acquired) throw new Error('Current fixture failed to reopen');
      const after = await command(current.instance, 'read');
      entry.steps.push({ actor: 'current', action: 'read after legacy reopen', values: after });
      entry.legacyWriteSurvivedRestart =
        after['legacy-reopened'] === 'legacy-wrote-after-current-exit';
      await command(current.instance, 'quit');
      if (!entry.legacyWriteSurvivedRestart)
        throw new Error('Serial synthetic legacy write did not survive restart');
      result.cases.push(sanitize(entry));
    }

    for (const spec of [
      {
        id: 'joy-package-identity-current-first',
        first: 'current',
        second: 'legacy',
        identity: 'joy-package',
      },
      {
        id: 'joy-package-identity-legacy-first',
        first: 'legacy',
        second: 'current',
        identity: 'joy-package',
      },
      {
        id: 'same-name-shared-identity-current-first',
        first: 'current',
        second: 'legacy',
        identity: 'shared',
      },
      {
        id: 'same-name-shared-identity-legacy-first',
        first: 'legacy',
        second: 'current',
        identity: 'shared',
      },
      {
        id: 'same-name-different-identities',
        first: 'current',
        second: 'legacy',
        identity: 'different',
      },
      {
        id: 'different-names-shared-identity',
        first: 'current',
        second: 'legacy',
        identity: 'shared',
        renamed: true,
      },
      {
        id: 'different-names-different-identities',
        first: 'current',
        second: 'legacy',
        identity: 'different',
        renamed: true,
      },
      {
        id: 'same-name-first-releases-lock',
        first: 'current',
        second: 'legacy',
        identity: 'shared',
        releaseFirst: true,
      },
      {
        id: 'different-names-first-releases-lock',
        first: 'current',
        second: 'legacy',
        identity: 'different',
        renamed: true,
        releaseFirst: true,
      },
      {
        id: 'different-names-second-bypasses-lock',
        first: 'current',
        second: 'legacy',
        identity: 'different',
        renamed: true,
        secondBypassesLock: true,
      },
      {
        id: 'different-names-first-exits-while-second-runs',
        first: 'current',
        second: 'legacy',
        identity: 'different',
        renamed: true,
        releaseFirst: true,
        firstExitsBeforeSecond: true,
      },
    ])
      await runCase(spec);
    process.stderr.write('Running different-profile control...\n');
    preparePackagedApps('shared');
    const controlFirst = await start(
      'current',
      'shared',
      executables.current,
      path.join(root, 'profiles', 'control-current'),
      'different-profile-current',
    );
    const controlSecond = await start(
      'legacy',
      'shared',
      executables.legacy,
      path.join(root, 'profiles', 'control-legacy'),
      'different-profile-legacy',
    );
    if (!controlFirst.lock.acquired || !controlSecond.lock.acquired)
      throw new Error('Independent-profile control could not acquire both locks');
    const controlWrite = await command(
      controlFirst.instance,
      'write',
      'profile-marker',
      'current-only',
    );
    const controlRead = await command(controlSecond.instance, 'read');
    if (controlRead['profile-marker'] !== undefined)
      throw new Error('Independent-profile control unexpectedly shared storage');
    result.differentProfileControl = sanitize({
      first: { lock: controlFirst.lock, ready: controlFirst.ready },
      second: { lock: controlSecond.lock, ready: controlSecond.ready },
      simultaneous: !childExit(controlFirst.instance) && !childExit(controlSecond.instance),
      firstValues: controlWrite,
      secondValues: controlRead,
    });
    await command(controlSecond.instance, 'quit');
    await command(controlFirst.instance, 'quit');
    result.completedAt = new Date().toISOString();
    result.status = 'complete';
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } finally {
    // Only children started above are stopped; never enumerate or terminate other processes.
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null) child.kill();
    if (children.size)
      await waitFor('owned child exit', () => children.size === 0, 10000).catch(() => {});
    if (children.size !== 0) {
      process.stderr.write(
        `Owned synthetic processes still running; leaving temporary root ${root}\n`,
      );
    } else {
      const real = fs.realpathSync(root);
      if (
        real.toLowerCase() !== root.toLowerCase() ||
        path.dirname(real).toLowerCase() !== parent.toLowerCase() ||
        !path.basename(real).startsWith('joy-port02-electron-probe-')
      ) {
        process.stderr.write('Refusing to remove an unexpected temporary directory\n');
        process.exitCode = 1;
      } else {
        fs.rmSync(real, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
        process.stderr.write('Removed the verified disposable probe root.\n');
      }
    }
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error}\n`);
  process.exitCode = 1;
});
