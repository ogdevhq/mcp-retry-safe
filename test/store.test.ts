import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import type { IdempotencyStore } from '../src/index.js';
import { PostgresStore, createSchema, postgresSchema } from '../src/postgres.js';
import type { Queryable } from '../src/postgres.js';
import { storeFixtures } from './stores.js';
import type { StoreFixture } from './stores.js';

const T0 = 1_700_000_000_000;
const LEASE = 30_000;
const claimInput = (owner: string, now = T0, fingerprint = 'fp-1') => ({ key: 'k', fingerprint, owner, now, leaseMs: LEASE });
const result = {
  content: [{ type: 'text', text: 'Charged €19.99 ✓ "quoted" \\ back\nslash' }],
  structuredContent: { receipt: 'ch_1', amount: 1999, rate: 0.1, big: 1e21, nested: { z: [1, null, true], a: {} } },
};

for (const makeFixture of storeFixtures()) {
  const fixture: StoreFixture = makeFixture();

  describe(fixture.name, () => {
    let store: IdempotencyStore;
    afterEach(() => fixture.close());

    async function fresh() {
      store = await fixture.create();
      return store;
    }

    it('claims a free key once; a second claim sees the pending record', async () => {
      await fresh();
      expect(await store.claim(claimInput('a'))).toEqual({ outcome: 'claimed', takeover: false });
      const second = await store.claim(claimInput('b'));
      expect(second).toMatchObject({ outcome: 'existing', record: { state: 'pending', owner: 'a', fingerprint: 'fp-1', leaseExpiresAt: T0 + LEASE } });
    });

    it('lets exactly one of many concurrent claims win', async () => {
      await fresh();
      const outcomes = await Promise.all(Array.from({ length: 25 }, (_, i) => store.claim(claimInput(`owner-${i}`))));
      expect(outcomes.filter((o) => o.outcome === 'claimed')).toHaveLength(1);
    });

    it('completes only for the owner, and returns the result exactly', async () => {
      await fresh();
      await store.claim(claimInput('a'));
      const complete = { key: 'k', now: T0 + 5, retentionMs: 60_000, forgetMs: 120_000, result, resultDigest: 'd-1' };
      expect(await store.complete({ ...complete, owner: 'intruder' })).toBe(false);
      expect(await store.complete({ ...complete, owner: 'a' })).toBe(true);
      expect(await store.complete({ ...complete, owner: 'a' })).toBe(false);

      const record = await store.get({ key: 'k', now: T0 + 10 });
      expect(record).toEqual({
        state: 'completed', key: 'k', fingerprint: 'fp-1', createdAt: T0, completedAt: T0 + 5, expiresAt: T0 + 60_005, forgetAt: T0 + 120_005, result, resultDigest: 'd-1',
      });
      expect(await store.claim(claimInput('b', T0 + 10))).toMatchObject({ outcome: 'existing', record: { state: 'completed' } });
    });

    it('keeps a completed record past its retention, until forgetAt, then frees the key', async () => {
      await fresh();
      await store.claim(claimInput('a'));
      await store.complete({ key: 'k', owner: 'a', now: T0, retentionMs: 1_000, forgetMs: 5_000, result, resultDigest: 'd' });
      // Past retention: the record is still there, and the key is still taken.
      expect(await store.get({ key: 'k', now: T0 + 1_000 })).toMatchObject({ state: 'completed', expiresAt: T0 + 1_000, forgetAt: T0 + 5_000 });
      expect(await store.claim(claimInput('b', T0 + 4_999))).toMatchObject({ outcome: 'existing', record: { state: 'completed' } });
      // At forgetAt the key is free again.
      expect(await store.get({ key: 'k', now: T0 + 5_000 })).toBeUndefined();
      expect(await store.claim(claimInput('b', T0 + 5_000, 'fp-2'))).toEqual({ outcome: 'claimed', takeover: false });
    });

    it.skipIf(fixture.makeLegacy === undefined)('treats a completed record written before forgetAt existed as forgotten at its old expiry', async () => {
      await fresh();
      await store.claim(claimInput('a'));
      await store.complete({ key: 'k', owner: 'a', now: T0, retentionMs: 1_000, forgetMs: 5_000, result, resultDigest: 'd' });
      await fixture.makeLegacy?.('k');
      expect(await store.get({ key: 'k', now: T0 + 999 })).toMatchObject({ state: 'completed', expiresAt: T0 + 1_000, forgetAt: T0 + 1_000 });
      expect(await store.claim(claimInput('b', T0 + 999))).toMatchObject({ outcome: 'existing', record: { state: 'completed', forgetAt: T0 + 1_000 } });
      expect(await store.get({ key: 'k', now: T0 + 1_000 })).toBeUndefined();
      expect(await store.claim(claimInput('b', T0 + 1_000, 'fp-2'))).toEqual({ outcome: 'claimed', takeover: false });
    });

    it('hands an abandoned key over only after its lease runs out, and only for the same fingerprint', async () => {
      await fresh();
      await store.claim(claimInput('dead'));
      expect(await store.claim(claimInput('b', T0 + LEASE - 1))).toMatchObject({ outcome: 'existing' });
      expect(await store.claim(claimInput('b', T0 + LEASE, 'other-fp'))).toMatchObject({ outcome: 'existing', record: { owner: 'dead' } });
      expect(await store.claim(claimInput('b', T0 + LEASE))).toEqual({ outcome: 'claimed', takeover: true });
      // The dead owner can no longer finish or release it.
      expect(await store.complete({ key: 'k', owner: 'dead', now: T0 + LEASE, retentionMs: 1, forgetMs: 1, result, resultDigest: 'd' })).toBe(false);
      expect(await store.release({ key: 'k', owner: 'dead' })).toBe(false);
    });

    it('renews a lease only for its owner', async () => {
      await fresh();
      await store.claim(claimInput('a'));
      expect(await store.renew({ key: 'k', owner: 'b', now: T0 + 20_000, leaseMs: LEASE })).toBe(false);
      expect(await store.renew({ key: 'k', owner: 'a', now: T0 + 20_000, leaseMs: LEASE })).toBe(true);
      expect(await store.claim(claimInput('b', T0 + LEASE))).toMatchObject({ outcome: 'existing' });
      expect(await store.get({ key: 'k', now: T0 })).toMatchObject({ leaseExpiresAt: T0 + 20_000 + LEASE });
    });

    it('releases only for the owner, freeing the key', async () => {
      await fresh();
      await store.claim(claimInput('a'));
      expect(await store.release({ key: 'k', owner: 'b' })).toBe(false);
      expect(await store.release({ key: 'k', owner: 'a' })).toBe(true);
      expect(await store.get({ key: 'k', now: T0 })).toBeUndefined();
      expect(await store.claim(claimInput('b'))).toEqual({ outcome: 'claimed', takeover: false });
    });

    it('keeps records across a reopen, as after a restart', async () => {
      await fresh();
      await store.claim(claimInput('a'));
      await store.complete({ key: 'k', owner: 'a', now: T0, retentionMs: 60_000, forgetMs: 60_000, result, resultDigest: 'd' });
      const reopened = await fixture.reopen();
      expect(await reopened.get({ key: 'k', now: T0 + 1 })).toMatchObject({ state: 'completed', result });
    });
  });
}

describe('PostgresStore specifics', () => {
  let db: PGlite | undefined;
  afterEach(async () => {
    await db?.close();
    db = undefined;
  });

  it('prunes completed records past forgetAt and nothing else', async () => {
    db = new PGlite();
    await createSchema(db as Queryable);
    const store = new PostgresStore(db as Queryable);
    // 'expired' is past retention but not yet forgotten; 'forgotten' is past both.
    for (const [key, forgetMs] of [['forgotten', 1_000], ['expired', 60_000]] as const) {
      await store.claim({ key, fingerprint: 'f', owner: 'o', now: T0, leaseMs: LEASE });
      await store.complete({ key, owner: 'o', now: T0, retentionMs: 1_000, forgetMs, result, resultDigest: 'd' });
    }
    await store.claim({ key: 'running', fingerprint: 'f', owner: 'o', now: T0, leaseMs: LEASE });
    expect(await store.prune(T0 + 1_000)).toBe(1);
    expect(await store.get({ key: 'forgotten', now: T0 + 1_000 })).toBeUndefined();
    expect(await store.get({ key: 'expired', now: T0 + 1_000 })).toBeDefined();
    expect(await store.get({ key: 'running', now: T0 + 1_000 })).toBeDefined();
  });

  it('supports a custom, schema-qualified table', async () => {
    db = new PGlite();
    await db.query('CREATE SCHEMA billing');
    await createSchema(db as Queryable, { table: 'billing.tool_ops' });
    const store = new PostgresStore(db as Queryable, { table: 'billing.tool_ops' });
    expect(await store.claim({ key: 'k', fingerprint: 'f', owner: 'o', now: T0, leaseMs: LEASE })).toEqual({ outcome: 'claimed', takeover: false });
    expect(postgresSchema({ table: 'billing.tool_ops' })[2]).toContain('INDEX IF NOT EXISTS tool_ops_forget_at_idx ON billing.tool_ops');
  });

  it('refuses table names that are not plain identifiers', () => {
    expect(() => new PostgresStore({ query: async () => ({ rows: [] }) }, { table: 'ops; DROP TABLE users' })).toThrow(TypeError);
    expect(() => postgresSchema({ table: 'Ops' })).toThrow(TypeError);
  });

  it('adds forget_at to a table created before it existed, and keeps its rows usable', async () => {
    db = new PGlite();
    // The table as created by the first release, without forget_at.
    await db.query(`CREATE TABLE retry_safe_operations (
      key text PRIMARY KEY, fingerprint text NOT NULL,
      state text NOT NULL CHECK (state IN ('pending', 'completed')), owner text,
      created_at bigint NOT NULL, lease_expires_at bigint, completed_at bigint,
      expires_at bigint, result text, result_digest text)`);
    await db.query(`INSERT INTO retry_safe_operations (key, fingerprint, state, created_at, completed_at, expires_at, result, result_digest)
      VALUES ('old', 'f', 'completed', $1, $1, $2, '{"content":[]}', 'd'), ('old-2', 'f', 'completed', $1, $1, $2, '{"content":[]}', 'd')`, [T0, T0 + 1_000]);
    await createSchema(db as Queryable);
    const store = new PostgresStore(db as Queryable);
    expect(await store.get({ key: 'old', now: T0 + 999 })).toMatchObject({ state: 'completed', forgetAt: T0 + 1_000 });
    expect(await store.claim({ key: 'old', fingerprint: 'f2', owner: 'o', now: T0 + 1_000, leaseMs: LEASE })).toEqual({ outcome: 'claimed', takeover: false });
    expect(await store.prune(T0 + 999)).toBe(0);
    expect(await store.prune(T0 + 1_000)).toBe(1);
  });

  it('is safe to create the schema twice', async () => {
    db = new PGlite();
    await createSchema(db as Queryable);
    await expect(createSchema(db as Queryable)).resolves.toBeUndefined();
  });
});
