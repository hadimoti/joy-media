import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteProjectFolderCatalog } from './project-folder-catalog.js';

const binding = { version: 1 as const, scheme: 'win32-ntfs-dev-ino' as const, root: {dev:'1',ino:'2',birthtimeNs:'11'}, assets: {dev:'1',ino:'3',birthtimeNs:'12'}, database: {dev:'1',ino:'4',birthtimeNs:'13'}, anchor: {dev:'1',ino:'5',birthtimeNs:'14'} };
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('machine-local project folder catalog', () => {
  it('persists registrations and refuses identity or path rebinding', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-folder-catalog-'));
    roots.push(root);
    const database = join(root, 'catalog.sqlite');
    const first = { projectId: 'one', root: join(root, 'one.joyproj'), binding };
    const second = { projectId: 'two', root: join(root, 'two.joyproj'), binding };
    const catalog = new SqliteProjectFolderCatalog(database);
    try {
      expect(catalog.register(first)).toEqual({ kind: 'registered' });
      expect(catalog.register(first)).toEqual({ kind: 'existing' });
      expect(catalog.register({ ...first, root: second.root })).toEqual({ kind: 'conflict' });
      expect(catalog.register({ ...second, root: first.root })).toEqual({ kind: 'conflict' });
      expect(catalog.register(second)).toEqual({ kind: 'registered' });
      expect(catalog.list()).toEqual([first, second]);
    } finally { catalog.close(); }

    const reopened = new SqliteProjectFolderCatalog(database, { readOnly: true });
    try {
      expect(() => reopened.register(second)).toThrow('read-only');
      expect(reopened.get('one')).toEqual(first);
      expect(reopened.get('absent')).toBeUndefined();
      expect(reopened.list()).toEqual([first, second]);
    } finally { reopened.close(); }
  });

  it('rejects relative and noncanonical roots before changing the catalog', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-folder-catalog-'));
    roots.push(root);
    const catalog = new SqliteProjectFolderCatalog(join(root, 'catalog.sqlite'));
    try {
      expect(() => catalog.register({ projectId: 'one', root: 'relative.joyproj', binding })).toThrow();
      expect(() => catalog.register({ projectId: '', root, binding })).toThrow();
      expect(catalog.list()).toEqual([]);
    } finally { catalog.close(); }
  });
});

it('keeps create intents hidden, rejects conflicting bindings, and publishes receipt atomically', () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-folder-intent-'));
  roots.push(root);
  const path = join(root, 'catalog.sqlite');
  const intent = {
    projectId: 'p1', requestKeyDigest: 'request', operationDigest: 'operation',
    token: 'token', root: join(root, 'p1.joyproj'),
  };
  const catalog = new SqliteProjectFolderCatalog(path);
  try {
    expect(catalog.reserveCreate(intent)).toBe('reserved');
    expect(catalog.list()).toEqual([]);
    expect(catalog.register({ projectId: 'p1', root: intent.root })).toEqual({ kind: 'conflict' });
    expect(catalog.reserveCreate({ ...intent, token: 'retry' })).toBe('existing');
    expect(catalog.reserveCreate({ ...intent, operationDigest: 'different' })).toBe('conflict');
    expect(catalog.completeCreate({ ...intent, token: 'foreign' }, 'r1', binding)).toBe(false);
    expect(catalog.list()).toEqual([]);
  } finally { catalog.close(); }

  const reopened = new SqliteProjectFolderCatalog(path);
  try {
    expect(reopened.readCreateIntent('p1')).toEqual(intent);
    expect(reopened.completeCreate(intent, 'r1', binding)).toBe(false);
    expect(reopened.bindCreateIntent(intent, binding)).toBe(true);
    expect(reopened.bindCreateIntent(intent, { ...binding, root: { dev: '1', ino: '999', birthtimeNs: '11' } })).toBe(false);
    expect(reopened.completeCreate(intent, 'r1', binding)).toBe(true);
    expect(reopened.list()).toEqual([{ projectId: 'p1', root: intent.root, binding }]);
    expect(reopened.completeCreate(intent, 'different', binding)).toBe(false);
    expect(reopened.readCreateIntent('p1')?.revision).toBe('r1');
  } finally { reopened.close(); }
});

it('persists the first creation timestamp and rejects changed semantic inputs', () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-folder-seed-'));
  roots.push(root);
  const path = join(root, 'catalog.sqlite');
  const first = new SqliteProjectFolderCatalog(path);
  let createdAt = '';
  try {
    const seed = first.reserveCreateSeed('p1', 'a'.repeat(64), 'b'.repeat(64));
    expect(seed.kind).toBe('seed');
    if (seed.kind !== 'seed') return;
    createdAt = seed.createdAt;
    expect(Number.isFinite(Date.parse(createdAt))).toBe(true);
    expect(first.list()).toEqual([]);
    expect(first.register({ projectId: 'p1', root: join(root, 'p1.joyproj') })).toEqual({ kind: 'conflict' });
  } finally { first.close(); }
  const reopened = new SqliteProjectFolderCatalog(path);
  try {
    expect(reopened.reserveCreateSeed('p1', 'a'.repeat(64), 'b'.repeat(64)))
      .toEqual({ kind: 'seed', createdAt, replayed: true });
    expect(reopened.reserveCreateSeed('p1', 'a'.repeat(64), 'c'.repeat(64))).toEqual({ kind: 'conflict' });
    expect(reopened.reserveCreate({ projectId: 'p1', requestKeyDigest: 'c'.repeat(64),
      operationDigest: 'op', token: 't', root: join(root, 'p1.joyproj') })).toBe('conflict');
    expect(reopened.list()).toEqual([]);
  } finally { reopened.close(); }
});

it('persists an explicitly selected root without creating a project', () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-folder-root-'));
  roots.push(root);
  const database = join(root, 'profile.sqlite');
  const chosen = join(root, 'chosen');
  const catalog = new SqliteProjectFolderCatalog(database);
  try { expect(catalog.getProjectsRoot()).toBeUndefined(); catalog.setProjectsRoot(chosen); expect(catalog.list()).toEqual([]); }
  finally { catalog.close(); }
  const reopened = new SqliteProjectFolderCatalog(database, { readOnly: true });
  try { expect(reopened.getProjectsRoot()).toBe(chosen); expect(() => reopened.setProjectsRoot(chosen)).toThrow('read-only'); }
  finally { reopened.close(); }
});

it('distinguishes seed-only and incomplete creation from an unbound legacy ID', () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-folder-disposition-'));
  roots.push(root);
  const catalog = new SqliteProjectFolderCatalog(join(root, 'profile.sqlite'));
  try {
    expect(catalog.projectDisposition('unknown')).toEqual({ kind: 'unbound' });
    expect(catalog.reserveCreateSeed('seeded', 'a'.repeat(64), 'b'.repeat(64))).toMatchObject({ kind: 'seed' });
    expect(catalog.projectDisposition('seeded')).toEqual({ kind: 'pending' });
    const intent = { projectId: 'pending', requestKeyDigest: 'a', operationDigest: 'b', token: 't', root: join(root, 'pending.joyproj') };
    expect(catalog.reserveCreate(intent)).toBe('reserved');
    expect(catalog.projectDisposition('pending')).toEqual({ kind: 'pending' });
    expect(catalog.bindCreateIntent(intent, binding)).toBe(true);
    expect(catalog.completeCreate(intent, 'r1', binding)).toBe(true);
    expect(catalog.projectDisposition('pending')).toMatchObject({ kind: 'bound', record: { projectId: 'pending', binding } });
  } finally { catalog.close(); }
});
