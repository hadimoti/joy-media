import { existsSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { CommandEnvelope } from '@joy-media/commands';
import { executeSqliteProjectCommand } from './command-head-writer.js';
import { SqliteProjectHeadStore, StaleProjectHeadError } from './project-head-store.js';

const [filePath, serialized, readyPath, releasePath] = process.argv.slice(2);
if (!filePath || !serialized || !readyPath || !releasePath) {
  throw new Error('Missing CAS fixture arguments');
}

const command = JSON.parse(serialized) as CommandEnvelope;
const database = new DatabaseSync(filePath);

try {
  database.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = MEMORY');
  const store = new SqliteProjectHeadStore({ database });
  let observedRevision: string | null | undefined;
  const racingStore = {
    readHead(projectId: string) {
      const head = store.readHead(projectId);
      if (observedRevision === undefined) observedRevision = head?.revision ?? null;
      return head;
    },
    commitWithUndo(...args: Parameters<SqliteProjectHeadStore['commitWithUndo']>) {
      if (observedRevision === undefined) throw new Error('CAS fixture did not read a head');
      writeFileSync(
        readyPath!,
        JSON.stringify({
          pid: process.pid,
          requestId: command.requestId,
          revision: observedRevision,
          expectedRevision: args[0].expectedRevision,
          journalMode: database.prepare('PRAGMA journal_mode').get()?.['journal_mode'],
        }),
        { flag: 'wx' },
      );
      const deadline = Date.now() + 25_000;
      const wait = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(releasePath!)) {
        if (Date.now() > deadline) throw new Error('CAS fixture barrier timed out');
        Atomics.wait(wait, 0, 0, 20);
      }
      return store.commitWithUndo(...args);
    },
    readGuardedOperationReceipt: store.readGuardedOperationReceipt.bind(store),
    readCommandHistory: store.readCommandHistory.bind(store),
    readUndoHead: store.readUndoHead.bind(store),
    adoptLegacyCommandHistory: store.adoptLegacyCommandHistory.bind(store),
  };

  try {
    const receipt = executeSqliteProjectCommand(racingStore, command);
    process.stdout.write(
      `${JSON.stringify({ kind: 'committed', pid: process.pid, requestId: command.requestId, receipt })}\n`,
    );
  } catch (error) {
    if (!(error instanceof StaleProjectHeadError)) throw error;
    process.stdout.write(
      `${JSON.stringify({
        kind: 'stale',
        pid: process.pid,
        requestId: command.requestId,
        currentRevision: error.currentRevision,
      })}\n`,
    );
  }
} finally {
  database.close();
}
