import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';

// Fixed X.509 leaf profile (RFC 5280 and RFC 5758). Node supplies the
// key generation, SubjectPublicKeyInfo encoding, and ECDSA signature.
function der(tag: number, ...fields: Buffer[]): Buffer {
  const body = Buffer.concat(fields);
  const length =
    body.length < 128
      ? [body.length]
      : body.length < 256
        ? [0x81, body.length]
        : [0x82, body.length >>> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

const sequence = (...fields: Buffer[]) => der(0x30, ...fields);
const oid = (hex: string) => der(0x06, Buffer.from(hex, 'hex'));

function certificateTime(milliseconds: number): Buffer {
  const iso = new Date(milliseconds).toISOString();
  const digits = iso.slice(0, 19).replace(/\D/gu, '');
  const year = Number(digits.slice(0, 4));
  return year >= 1950 && year < 2050
    ? der(0x17, Buffer.from(digits.slice(2) + 'Z', 'ascii'))
    : der(0x18, Buffer.from(digits + 'Z', 'ascii'));
}

/** Generates a fresh loopback-only TLS identity entirely inside the worker. */
export function createPairedEditCertificate(): { cert: string; key: Buffer } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const serial = randomBytes(16);
  // Keep the DER INTEGER positive and exactly 16 bytes.
  serial[0] = (serial[0]! & 0x3f) | 0x40;
  const algorithm = sequence(oid('2a8648ce3d040302')); // ecdsa-with-SHA256
  const name = sequence(der(0x31, sequence(oid('550403'), der(0x0c, Buffer.from('JOY Pairing')))));
  const now = Date.now();
  const extensions = der(
    0xa3,
    sequence(
      sequence(oid('551d11'), der(0x04, sequence(der(0x87, Buffer.from([127, 0, 0, 1]))))),
      sequence(oid('551d25'), der(0x04, sequence(oid('2b06010505070301')))), // serverAuth
    ),
  );
  const leaf = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))), // version 3
    der(0x02, serial),
    algorithm,
    name,
    sequence(certificateTime(now - 5_000), certificateTime(now + 120_000)),
    name,
    publicKey.export({ format: 'der', type: 'spki' }),
    extensions,
  );
  const signed = sequence(
    leaf,
    algorithm,
    der(0x03, Buffer.from([0]), sign('sha256', leaf, privateKey)),
  );
  const base64 = signed.toString('base64').replace(/.{64}/gu, '$&\n').trimEnd();
  return {
    cert: '-----BEGIN CERTIFICATE-----\n' + base64 + '\n-----END CERTIFICATE-----\n',
    // A mutable PEM buffer can be cleared once TLS has copied the key into its context.
    key: Buffer.from(privateKey.export({ format: 'pem', type: 'pkcs8' })),
  };
}
