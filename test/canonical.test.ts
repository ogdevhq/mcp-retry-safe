import { describe, expect, it } from 'vitest';
import { canonicalJson, digest } from '../src/index.js';

describe('canonicalJson (RFC 8785)', () => {
  it('sorts object keys and drops whitespace', () => {
    expect(canonicalJson({ b: 1, a: { d: true, c: null } })).toBe('{"a":{"c":null,"d":true},"b":1}');
  });

  it('sorts keys by UTF-16 code units', () => {
    // RFC 8785 §3.2.3 example ordering: "\r" < "1" < "\u0080" < "ö" < "€" < "😀" < "ﬁ"
    const input = { '€': 0, '\r': 0, 'ﬁ': 0, '1': 0, '\u{1f600}': 0, '\u0080': 0, 'ö': 0 };
    // Compare the string itself: reading it back with Object.keys would list "1" first,
    // because JavaScript orders integer-like keys before all others.
    const expected = ['\r', '1', '\u0080', 'ö', '€', '\u{1f600}', 'ﬁ'];
    expect(canonicalJson(input)).toBe(`{${expected.map((k) => `${JSON.stringify(k)}:0`).join(',')}}`);
  });

  it('formats numbers the ECMAScript way', () => {
    expect(canonicalJson([1e21, 1e-7, -0, 0.1, 100, 333333333.3333333])).toBe('[1e+21,1e-7,0,0.1,100,333333333.3333333]');
  });

  it('follows JSON.stringify for undefined and toJSON', () => {
    expect(canonicalJson({ a: undefined, b: [undefined], c: new Date(0) })).toBe('{"b":[null],"c":"1970-01-01T00:00:00.000Z"}');
  });

  it('throws on values that would collapse into null', () => {
    expect(() => canonicalJson({ a: Number.NaN })).toThrow(TypeError);
    expect(() => canonicalJson([Number.POSITIVE_INFINITY])).toThrow(TypeError);
    expect(() => canonicalJson(1n)).toThrow(TypeError);
    expect(() => canonicalJson(undefined)).toThrow(TypeError);
  });

  it('gives equal digests for equal values regardless of key order', () => {
    expect(digest({ a: 1, b: [1, 2] })).toBe(digest({ b: [1, 2], a: 1 }));
    expect(digest({ a: 1 })).not.toBe(digest({ a: 2 }));
    expect(digest({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });
});
