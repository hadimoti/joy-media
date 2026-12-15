import { describe, it, expect } from 'vitest';
import { ProviderSseDecoder } from './provider-sse.js';
import { PrivateToolAssembly } from './private-tool-assembly.js';
const opts = {
  validate: (name: string, value: unknown) => {
    if (
      name !== 'edit' ||
      !value ||
      typeof value !== 'object' ||
      typeof (value as { x?: unknown }).x !== 'number'
    )
      throw Error('schema');
    return value as { x: number };
  },
  permitted: () => true,
  current: () => true,
};
describe('bounded stream', () => {
  it('decodes fragmented Persian, CRLF, comments and multiple events', () => {
    const input = new TextEncoder().encode(
      ': note\r\nevent: text\r\ndata: سلام\r\ndata: دنیا\r\n\r\ndata: second\n\n',
    );
    const parser = new ProviderSseDecoder();
    const events = [];
    for (const b of input) events.push(...parser.push(Uint8Array.of(b)));
    events.push(...parser.end());
    expect(events).toEqual([
      { event: 'text', data: 'سلام\nدنیا' },
      { event: 'message', data: 'second' },
    ]);
  });
  it('refuses oversized bytes, bad utf8 and unfinished event', () => {
    expect(() => new ProviderSseDecoder(2).push(new Uint8Array(3))).toThrow();
    const p = new ProviderSseDecoder();
    p.push(Uint8Array.of(0xd8));
    expect(() => p.end()).toThrow();
    const q = new ProviderSseDecoder();
    q.push(new TextEncoder().encode('data: partial'));
    expect(() => q.end()).toThrow();
  });
  it('holds interleaved calls until successful finish, clean EOF, schema, permission and current revision', () => {
    const a = new PrivateToolAssembly();
    a.accept({ type: 'text', index: 0, text: 'سلام' });
    a.accept({ type: 'tool-start', index: 2, callId: 'b', toolId: 'edit' });
    a.accept({ type: 'tool-start', index: 1, callId: 'a', toolId: 'edit' });
    a.accept({ type: 'tool-arguments', index: 1, fragment: '{"x":' });
    a.accept({ type: 'tool-arguments', index: 2, fragment: '{"x":2}' });
    a.accept({ type: 'tool-arguments', index: 1, fragment: '1}' });
    expect(() => a.admit(opts)).toThrow();
    a.accept({ type: 'tool-end', index: 1 });
    a.accept({ type: 'tool-end', index: 2 });
    a.accept({ type: 'finish', reason: 'success' });
    expect(() => a.admit(opts)).toThrow();
    a.close();
    expect(a.admit(opts)).toEqual([
      { callId: 'a', toolId: 'edit', arguments: { x: 1 } },
      { callId: 'b', toolId: 'edit', arguments: { x: 2 } },
    ]);
    expect(() => a.admit(opts)).toThrow();
  });
  it.each(['refusal', 'quota', 'truncated', 'error'] as const)(
    'never admits after %s',
    (reason) => {
      const a = new PrivateToolAssembly();
      a.accept({ type: 'tool-start', index: 0, callId: 'a', toolId: 'edit' });
      a.accept({ type: 'tool-arguments', index: 0, fragment: '{"x":1}' });
      a.accept({ type: 'tool-end', index: 0 });
      a.accept({ type: 'finish', reason });
      a.close();
      expect(() => a.admit(opts)).toThrow();
    },
  );
  it('refuses EOF, malformed finish, schema, permission, and stale revision', () => {
    function ready(json = '{"x":1}') {
      const a = new PrivateToolAssembly();
      a.accept({ type: 'tool-start', index: 0, callId: 'a', toolId: 'edit' });
      a.accept({ type: 'tool-arguments', index: 0, fragment: json });
      a.accept({ type: 'tool-end', index: 0 });
      return a;
    }
    const eof = ready();
    eof.close();
    expect(() => eof.admit(opts)).toThrow();
    const bad = ready();
    expect(() => bad.accept({ type: 'finish', reason: 'unknown' } as never)).toThrow();
    bad.close();
    expect(() => bad.admit(opts)).toThrow();
    for (const json of ['{', '{"x":"bad"}']) {
      const a = ready(json);
      a.accept({ type: 'finish', reason: 'success' });
      a.close();
      expect(() => a.admit(opts)).toThrow();
    }
    for (const policy of [
      { ...opts, permitted: () => false },
      { ...opts, current: () => false },
    ]) {
      const a = ready();
      a.accept({ type: 'finish', reason: 'success' });
      a.close();
      expect(() => a.admit(policy)).toThrow();
    }
  });
});
