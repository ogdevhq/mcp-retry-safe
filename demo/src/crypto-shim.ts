// Browser stand-in for the two `node:crypto` functions the library uses. The
// demo build aliases `node:crypto` to this file; the published package is
// unchanged. SHA-256 comes from @noble/hashes, so digests match Node's exactly.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

export function createHash(algorithm: string) {
  if (algorithm !== 'sha256') throw new Error(`crypto shim: only sha256 is supported, not ${algorithm}`);
  const hash = sha256.create();
  const api = {
    update(data: string) {
      hash.update(utf8ToBytes(data));
      return api;
    },
    digest(encoding: string) {
      if (encoding !== 'hex') throw new Error('crypto shim: only hex digests are supported');
      return bytesToHex(hash.digest());
    },
  };
  return api;
}

export function randomUUID(): string {
  return globalThis.crypto.randomUUID();
}
