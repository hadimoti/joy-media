import { existsSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { CommandEnvelope } from '@joy-media/commands';
import {
  executeSqliteProjectCommand,
  readExactSqliteProjectCommandReceipt,
  undoSqliteProjectCommand,
} from './command-head-writer.js';
import { SqliteProjectHeadStore } from './project-head-store.js';

const [mode, filePath, serialized, marker, peerMarker] = process.argv.slice(2);
if (!mode || !filePath || !serialized) throw new Error('Missing fixture arguments');
const command = JSON.parse(serialized) as CommandEnvelope;

if (mode === 'commit-drop-reply') {
  const store = new SqliteProjectHeadStore(filePath);
  executeSqliteProjectCommand(store, command);
  // Deliberately die after SQLite commit without sending a receipt or closing the store.
  process.exit(74);
} else if (mode === 'recover-readonly') {
  const database = new DatabaseSync(filePath, { readOnly: true });
  try {
    process.stdout.write(
      JSON.stringify(readExactSqliteProjectCommandReceipt(database, command)) + '\n',
    );
  } finally {
    database.close();
  }
} else if (mode === 'crash-apply' || mode === 'crash-undo') {
  const database = new DatabaseSync(filePath);
  database.function('fixture_crash', () => {
    process.exit(73);
  });
  const store = new SqliteProjectHeadStore({ database });
  if (mode === 'crash-undo') undoSqliteProjectCommand(store, command);
  else executeSqliteProjectCommand(store, command);
  throw new Error('The fixture fault did not terminate the process');
} else {
  if (!marker || !peerMarker) throw new Error('Missing fixture barrier');
  const store = new SqliteProjectHeadStore(filePath);
  try {
    const racingStore = {
      readHead(projectId: string) {
        const head = store.readHead(projectId);
        writeFileSync(marker!, 'ready');
        const deadline = Date.now() + 15_000;
        const wait = new Int32Array(new SharedArrayBuffer(4));
        while (!existsSync(peerMarker!)) {
          if (Date.now() > deadline) throw new Error('Fixture barrier timed out');
          Atomics.wait(wait, 0, 0, 20);
        }
        return head;
      },
      commitWithUndo: store.commitWithUndo.bind(store),
      readGuardedOperationReceipt: store.readGuardedOperationReceipt.bind(store),
      readCommandHistory: store.readCommandHistory.bind(store),
      readUndoHead: store.readUndoHead.bind(store),
      adoptLegacyCommandHistory: store.adoptLegacyCommandHistory.bind(store),
    };
    const receipt =
      mode === 'undo'
        ? undoSqliteProjectCommand(racingStore, command)
        : executeSqliteProjectCommand(racingStore, command);
    process.stdout.write(`${JSON.stringify(receipt)}\n`);
  } finally {
    store.close();
  }
}
