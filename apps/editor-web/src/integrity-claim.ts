/**
 * What one source (the project's own record, or the catalog) says an original's checksum and size
 * are. The checksum is the identity: a claim proves bytes only with a valid SHA-256. The size is
 * checked only when it is stated. A stated value that is malformed (a checksum that is not 64 hex
 * digits, a size that is not a whole number of bytes) is kept as `malformed`, so it blocks rather
 * than being read as "not stated".
 */
export interface IntegrityClaim {
  /** Lowercase hex SHA-256, when one is stated and well-formed. */
  readonly sha256?: string;
  /** Byte length, when one is stated and is a whole number of bytes, at least 1. */
  readonly bytes?: number;
  /** A checksum or size was stated but is not well-formed; such a claim proves nothing. */
  readonly malformed?: true;
}

const SHA256_HEX = /^[a-f0-9]{64}$/;

function claimFrom(
  sha256: string | undefined,
  bytes: number | undefined,
  zeroBytesIsUnstated: boolean,
): IntegrityClaim {
  // An empty checksum is how a descriptor built from a record without one writes "not stated".
  const hex = sha256 === undefined || sha256 === '' ? undefined : sha256.toLowerCase();
  const shaMalformed = hex !== undefined && !SHA256_HEX.test(hex);
  const unstatedBytes = bytes === undefined || (zeroBytesIsUnstated && bytes === 0);
  const bytesMalformed = !unstatedBytes && (!Number.isSafeInteger(bytes) || bytes! < 1);
  return {
    ...(hex !== undefined && !shaMalformed ? { sha256: hex } : {}),
    ...(!unstatedBytes && !bytesMalformed ? { bytes: bytes! } : {}),
    ...(shaMalformed || bytesMalformed ? { malformed: true as const } : {}),
  };
}

/**
 * The claim of a project's own asset record. The project schema requires a stated size to be a
 * whole number of bytes, at least 1, so a size of 0 (or any other invalid size) is malformed and
 * blocks: it proves nothing and is never embedded. A record without a size is SHA-only.
 */
export function recordIntegrityClaim(
  sha256: string | undefined,
  bytes: number | undefined,
): IntegrityClaim {
  return claimFrom(sha256, bytes, false);
}

/**
 * The claim of a catalog descriptor (or a descriptor built from a record), which writes '' and 0
 * for a checksum or size it does not know: only here is a size of 0 read as "not stated".
 */
export function catalogIntegrityClaim(
  sha256: string | undefined,
  bytes: number | undefined,
): IntegrityClaim {
  return claimFrom(sha256, bytes, true);
}
