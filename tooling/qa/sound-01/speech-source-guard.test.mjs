import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runWithSpeechSourceGuards } from '../../../apps/cli/src/commands/speech-source-guard.ts';

test('checks the binding immediately before and after worker completion', async () => {
  const events = [];
  const result = await runWithSpeechSourceGuards(
    { revalidate: () => events.push('check') },
    async () => {
      events.push('worker');
      return 'transcript';
    },
  );
  assert.equal(result, 'transcript');
  assert.deepEqual(events, ['check', 'worker', 'check']);
});

test('refuses to start the worker if the saved revision or original changed', async () => {
  let ran = false;
  await assert.rejects(
    runWithSpeechSourceGuards(
      {
        revalidate: () => {
          throw new Error('stale source');
        },
      },
      async () => {
        ran = true;
      },
    ),
    /stale source/,
  );
  assert.equal(ran, false);
});

test('discards the result when the binding changes during the worker call', async () => {
  let checks = 0;
  await assert.rejects(
    runWithSpeechSourceGuards(
      {
        revalidate: () => {
          if (++checks === 2) throw new Error('changed source');
        },
      },
      async () => 'transcript',
    ),
    /changed source/,
  );
  assert.equal(checks, 2);
});

test('permits source-free synthesis and propagates worker failure', async () => {
  assert.equal(await runWithSpeechSourceGuards(undefined, async () => 'voice'), 'voice');
  await assert.rejects(
    runWithSpeechSourceGuards({ revalidate: () => {} }, async () => {
      throw new Error('worker failed');
    }),
    /worker failed/,
  );
});
