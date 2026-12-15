import { describe, expect, it } from 'vitest';
import { ProviderSseDecoder } from './provider-sse.js';
import { PrivateToolAssembly } from './private-tool-assembly.js';

const policy = {
  validate: (_tool: string, value: unknown) => value,
  permitted: () => true,
  current: () => true,
};
const start = { type: 'tool-start', index: 0, callId: 'call', toolId: 'edit' } as const;

describe('stream boundaries', () => {
  it('accepts exact byte and line limits and rejects overflow permanently', () => {
    const bytes = new TextEncoder().encode('data: سلام\n\n');
    const exact = new ProviderSseDecoder(bytes.length, 10);
    expect(exact.push(bytes)).toEqual([{ event: 'message', data: 'سلام' }]);
    expect(exact.end()).toEqual([]);
    expect(() => exact.push(new Uint8Array())).toThrow();
    const small = new ProviderSseDecoder(bytes.length - 1);
    expect(() => small.push(bytes)).toThrow();
    expect(() => small.end()).toThrow();
    const line = new ProviderSseDecoder(100, 4);
    expect(() => line.push(new TextEncoder().encode('data:'))).toThrow();
    expect(() => line.push(new Uint8Array())).toThrow();
  });

  it('rejects invalid limits and malformed UTF-8 across chunks', () => {
    expect(() => new ProviderSseDecoder(0)).toThrow();
    expect(() => new ProviderSseDecoder(10, 1.5)).toThrow();
    const parser = new ProviderSseDecoder();
    parser.push(Uint8Array.of(0xd8));
    expect(() => parser.push(Uint8Array.of(0x20))).toThrow();
    expect(() => parser.end()).toThrow();
  });

  it.each(['id: 42', 'retry: 1000', 'event: pending'])(
    'rejects unfinished %s after CR-only delimiters',
    (field) => {
      const parser = new ProviderSseDecoder();
      expect(parser.push(new TextEncoder().encode('data: a\r\r'))).toEqual([
        { event: 'message', data: 'a' },
      ]);
      parser.push(new TextEncoder().encode(field + '\n'));
      expect(() => parser.end()).toThrow();
    },
  );

  it('poisons an attempt after invalid sequence even if success was received', () => {
    const a = new PrivateToolAssembly();
    a.accept(start);
    a.accept({ type: 'tool-arguments', index: 0, fragment: '{}' });
    a.accept({ type: 'tool-end', index: 0 });
    a.accept({ type: 'finish', reason: 'success' });
    expect(() => a.accept({ type: 'text', index: 1, text: 'late' })).toThrow();
    a.close();
    expect(() => a.admit(policy)).toThrow();
  });

  it('rejects duplicate IDs, out-of-range indices and byte overflow', () => {
    const duplicate = new PrivateToolAssembly();
    duplicate.accept(start);
    expect(() => duplicate.accept({ ...start, index: 1 })).toThrow();
    const index = new PrivateToolAssembly(10, 1);
    expect(() => index.accept({ ...start, index: 1 })).toThrow();
    const bytes = new PrivateToolAssembly(3);
    bytes.accept(start);
    bytes.accept({ type: 'tool-arguments', index: 0, fragment: 'آ' });
    expect(() => bytes.accept({ type: 'tool-arguments', index: 0, fragment: 'آ' })).toThrow();
    bytes.close();
    expect(() => bytes.admit(policy)).toThrow();
  });

  it('rejects unfinished calls and revision changes during validation', () => {
    const unfinished = new PrivateToolAssembly();
    unfinished.accept(start);
    unfinished.accept({ type: 'finish', reason: 'success' });
    unfinished.close();
    expect(() => unfinished.admit(policy)).toThrow();
    const a = new PrivateToolAssembly();
    a.accept(start);
    a.accept({ type: 'tool-arguments', index: 0, fragment: '{}' });
    a.accept({ type: 'tool-end', index: 0 });
    a.accept({ type: 'finish', reason: 'success' });
    a.close();
    let current = true;
    expect(() =>
      a.admit({
        ...policy,
        current: () => current,
        validate: (_tool, value) => {
          current = false;
          return value;
        },
      }),
    ).toThrow();
    expect(() => a.admit(policy)).toThrow();
  });
});
