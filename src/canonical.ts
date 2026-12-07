import { createHash } from 'node:crypto';

/**
 * Serializes a JSON value canonically, following RFC 8785 (JSON Canonicalization
 * Scheme): object keys sorted by UTF-16 code units, no insignificant whitespace,
 * and ECMAScript number formatting (which is what JCS specifies).
 *
 * Values JSON cannot represent are handled the way `JSON.stringify` handles them
 * (`undefined` properties are dropped, `undefined` array items become `null`,
 * `toJSON()` is honoured), except that non-finite numbers and bigints throw:
 * silently turning them into `null` would let two different arguments share one
 * fingerprint.
 */
export function canonicalJson(value: unknown): string {
  const out = serialize(value);
  if (out === undefined) {
    throw new TypeError('canonicalJson: value is not representable as JSON');
  }
  return out;
}

function serialize(value: unknown): string | undefined {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw new TypeError(`canonicalJson: non-finite number ${String(value)}`);
      }
      return JSON.stringify(value);
    case 'string':
      return JSON.stringify(value);
    case 'bigint':
      throw new TypeError('canonicalJson: bigint is not representable as JSON');
    case 'undefined':
    case 'function':
    case 'symbol':
      return undefined;
  }

  const withToJson = value as { toJSON?: () => unknown };
  if (typeof withToJson.toJSON === 'function') {
    return serialize(withToJson.toJSON());
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => serialize(item) ?? 'null').join(',')}]`;
  }

  const record = value as Record<string, unknown>;
  const parts: string[] = [];
  // Default sort compares UTF-16 code units, which is the order RFC 8785 requires.
  for (const key of Object.keys(record).sort()) {
    const serialized = serialize(record[key]);
    if (serialized !== undefined) parts.push(`${JSON.stringify(key)}:${serialized}`);
  }
  return `{${parts.join(',')}}`;
}

/** SHA-256 of the canonical JSON form, as lowercase hex. */
export function digest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}
