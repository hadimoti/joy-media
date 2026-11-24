import { usageFailure } from './project-loader.js';

interface QueryCursor {
  readonly revision: string;
  readonly filter: string;
  readonly offset: number;
}

export function decodeCursor(input: string | undefined, filter: string): QueryCursor | undefined {
  if (input === undefined) return undefined;
  try {
    if (!/^[A-Za-z0-9_-]{1,768}$/u.test(input)) throw new Error();
    const decoded: unknown = JSON.parse(Buffer.from(input, 'base64url').toString('utf8'));
    if (
      !Array.isArray(decoded) ||
      decoded.length !== 3 ||
      typeof decoded[0] !== 'string' ||
      decoded[0].length > 256 ||
      decoded[1] !== filter ||
      !Number.isSafeInteger(decoded[2]) ||
      decoded[2] <= 0
    )
      throw new Error();
    return { revision: decoded[0], filter, offset: decoded[2] };
  } catch {
    throw usageFailure('Use the cursor returned for this same project query.');
  }
}

export function encodeCursor(revision: string, filter: string, offset: number): string {
  return Buffer.from(JSON.stringify([revision, filter, offset])).toString('base64url');
}
