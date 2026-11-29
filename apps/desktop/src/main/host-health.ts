import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, parse, resolve, sep } from 'node:path';

type HealthEvent =
  | 'worker-spawned'
  | 'worker-interrupted'
  | 'worker-restart-scheduled'
  | 'worker-hello'
  | 'worker-unavailable'
  | 'renderer-gone'
  | 'renderer-loaded';
type Health = { record(event: HealthEvent): void; readonly ready: Promise<void> };

const object = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const count = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? Math.min(value, 9999)
    : 0;
const version = (value: unknown): string =>
  typeof value === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/u.test(value) ? value : 'unknown';
const time = (value: unknown): string | null =>
  typeof value === 'string' &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value) &&
  Number.isFinite(Date.parse(value))
    ? value
    : null;
const increment = (n: number): number => Math.min(n + 1, 9999);

/** Buffer events immediately; never inspect or write userData unless the drive is confirmed local. */
export function createHostHealth(
  userData: string,
  appVersion: string,
  classifyLocal: () => Promise<boolean>,
): Health {
  const directory = join(userData, 'diagnostics');
  const file = join(directory, 'host-health-v1.json');
  const state = {
    schemaVersion: 1,
    observation: 'last-sample-not-live',
    sampledAt: new Date().toISOString(),
    app: { id: 'joy-media-desktop', version: version(appVersion) },
    renderer: {
      state: 'starting' as 'starting' | 'gone' | 'loaded',
      failures: 0,
      lastFailureAt: null as string | null,
      loadedAfterFailure: false,
    },
    worker: {
      state: 'unknown' as 'unknown' | 'starting' | 'unavailable' | 'connected',
      failures: 0,
      restartSchedules: 0,
      reconnected: false,
    },
    versions: {
      electron: version(process.versions.electron),
      node: version(process.versions.node),
    },
  };
  let workerInterrupted = false;
  let replacementSpawned = false;
  let activeSpawn = false;
  let rendererInterrupted = false;
  let local = false;

  // Refuse linked ancestors, including the Desktop userData directory itself.
  const safeAncestors = (path: string): boolean => {
    const absolute = resolve(path);
    let current = parse(absolute).root;
    for (const part of absolute.slice(current.length).split(sep)) {
      if (!part) continue;
      current = join(current, part);
      const info = lstatSync(current, { throwIfNoEntry: false });
      if (info?.isSymbolicLink()) return false;
    }
    return true;
  };
  const persist = (): void => {
    if (!local) return;
    let temporary: string | undefined;
    try {
      if (!safeAncestors(userData) || !safeAncestors(directory)) return;
      mkdirSync(directory, { recursive: true });
      if (!safeAncestors(directory)) return;
      const leaf = lstatSync(file, { throwIfNoEntry: false });
      if (leaf !== undefined && (!leaf.isFile() || leaf.isSymbolicLink())) return;
      temporary = join(directory, `.host-health-${randomUUID()}.tmp`);
      state.sampledAt = new Date().toISOString();
      writeFileSync(temporary, `${JSON.stringify(state)}\n`, { flag: 'wx', mode: 0o600 });
      renameSync(temporary, file);
      temporary = undefined;
    } catch {
      /* Diagnostics cannot disrupt the app. */
    } finally {
      if (temporary !== undefined) {
        try {
          rmSync(temporary, { force: true });
        } catch {
          /* best effort */
        }
      }
    }
  };
  const loadHistory = (): void => {
    try {
      if (!safeAncestors(file)) return;
      const leaf = lstatSync(file);
      if (!leaf.isFile() || leaf.isSymbolicLink() || leaf.size > 8192) return;
      const fd = openSync(
        file,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      try {
        const info = fstatSync(fd);
        if (!info.isFile() || info.size > 8192 || info.dev !== leaf.dev || info.ino !== leaf.ino)
          return;
        const buffer = Buffer.alloc(8193);
        const bytes = readSync(fd, buffer, 0, buffer.length, 0);
        if (bytes > 8192) return;
        const previous = object(JSON.parse(buffer.subarray(0, bytes).toString('utf8')));
        if (
          previous.schemaVersion !== 1 ||
          previous.observation !== 'last-sample-not-live' ||
          object(previous.app).id !== 'joy-media-desktop' ||
          time(previous.sampledAt) === null
        )
          return;
        const renderer = object(previous.renderer);
        const worker = object(previous.worker);
        const validCount = (value: unknown): boolean =>
          typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 9999;
        if (
          ![renderer.failures, worker.failures, worker.restartSchedules].every(validCount) ||
          typeof renderer.state !== 'string' ||
          !['starting', 'gone', 'loaded'].includes(renderer.state) ||
          typeof worker.state !== 'string' ||
          !['unknown', 'starting', 'unavailable', 'connected'].includes(worker.state) ||
          typeof renderer.loadedAfterFailure !== 'boolean' ||
          typeof worker.reconnected !== 'boolean' ||
          (renderer.failures !== 0 && time(renderer.lastFailureAt) === null) ||
          (renderer.failures === 0 && renderer.lastFailureAt !== null) ||
          (renderer.state === 'gone' && renderer.failures === 0) ||
          (renderer.loadedAfterFailure === true &&
            (renderer.failures === 0 || renderer.state !== 'loaded')) ||
          (worker.reconnected === true && (worker.failures === 0 || worker.state !== 'connected'))
        )
          return;
        state.renderer.failures = Math.min(
          9999,
          state.renderer.failures + count(renderer.failures),
        );
        state.worker.failures = Math.min(9999, state.worker.failures + count(worker.failures));
        state.worker.restartSchedules = Math.min(
          9999,
          state.worker.restartSchedules + count(worker.restartSchedules),
        );
        state.renderer.lastFailureAt ??= time(renderer.lastFailureAt);
      } finally {
        closeSync(fd);
      }
    } catch {
      /* Missing or invalid prior history stays unknown. */
    }
  };
  const ready = (async () => {
    try {
      if (/^[\\/]{2}/u.test(userData) || !(await classifyLocal())) return;
      loadHistory();
      local = true;
      persist();
    } catch {
      /* A failed classification never touches diagnostic files. */
    }
  })();
  return {
    ready,
    record(event) {
      if (event === 'worker-spawned') {
        activeSpawn = true;
        state.worker.state = 'starting';
        state.worker.reconnected = false;
        if (workerInterrupted) replacementSpawned = true;
      } else if (event === 'worker-interrupted') {
        state.worker.failures = increment(state.worker.failures);
        state.worker.state = 'unavailable';
        state.worker.reconnected = false;
        workerInterrupted = true;
        replacementSpawned = false;
        activeSpawn = false;
      } else if (event === 'worker-unavailable') {
        state.worker.state = 'unavailable';
        activeSpawn = false;
      } else if (event === 'worker-restart-scheduled')
        state.worker.restartSchedules = increment(state.worker.restartSchedules);
      else if (event === 'worker-hello' && activeSpawn) {
        state.worker.state = 'connected';
        if (workerInterrupted && replacementSpawned) state.worker.reconnected = true;
      } else if (event === 'renderer-gone') {
        state.renderer.failures = increment(state.renderer.failures);
        state.renderer.lastFailureAt = new Date().toISOString();
        state.renderer.loadedAfterFailure = false;
        state.renderer.state = 'gone';
        rendererInterrupted = true;
      } else if (event === 'renderer-loaded') {
        state.renderer.state = 'loaded';
        if (rendererInterrupted) state.renderer.loadedAfterFailure = true;
      }
      persist();
    },
  };
}
