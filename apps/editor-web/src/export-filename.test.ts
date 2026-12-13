import { describe, expect, it } from 'vitest';
import { exportProjectFilenameStem } from './export-filename.js';

describe('exportProjectFilenameStem', () => {
  it.each([
    'CON',
    'prn.txt',
    'AUX .mp4',
    'nul',
    'COM1',
    'com².mov',
    'LPT9',
    'lpt³.png',
    'CONIN$',
    'conout$.mp4',
  ])('prefixes reserved Windows device name %s', (name) =>
    expect(exportProjectFilenameStem(name)).toBe(`_${name}`),
  );

  it.each([
    'CONIN',
    'CONOUT',
    'CONIN$-edit.mp4',
    'COM0',
    'COM10.mp4',
    'LPT4 draft',
    'My film.mp4',
    'فیلم',
  ])('preserves valid name %s', (name) => expect(exportProjectFilenameStem(name)).toBe(name));
});
