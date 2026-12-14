import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect } from 'vitest';

const output = process.env.JOY_V116_CONTRACT_OUTPUT;
const observations = [];
afterAll(() => {
  if (output && observations.length > 0) {
    writeFileSync(join(output, `worker-${randomUUID()}.ndjson`), observations.join('\n') + '\n');
  }
});

export function recordContract(category, target, result, input) {
  const { currentTestName, testPath } = expect.getState();
  if (!output || !currentTestName || !testPath || typeof target !== 'string') return result;
  const evidence =
    category === 'document-command'
      ? result.project === undefined
        ? { accepted: false, code: result.code }
        : { accepted: true, changed: result.project !== input, inverse: result.inverse.type }
      : category === 'look-pack'
        ? { accepted: result.ok, format: input, operations: result.operations.length }
        : { accepted: result.ok };
  observations.push(JSON.stringify({ category, target, testPath, currentTestName, ...evidence }));
  return result;
}

export function observeMediaHandlers(handlers) {
  for (const [channel, handler] of Object.entries(handlers)) {
    handlers[channel] = (...args) => {
      const result = handler.apply(handlers, args);
      return result instanceof Promise
        ? result.then((value) => recordContract('ipc', channel, value))
        : recordContract('ipc', channel, result);
    };
  }
  return handlers;
}
