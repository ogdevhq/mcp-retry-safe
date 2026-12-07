import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { MemoryStore } from '../src/index.js';
import type { IdempotencyStore } from '../src/index.js';
import { PostgresStore, createSchema } from '../src/postgres.js';
import type { Queryable } from '../src/postgres.js';

export interface StoreFixture {
  name: string;
  /** A fresh, empty store. */
  create(): Promise<IdempotencyStore>;
  /** A second store instance over the same data, as a restarted process would open it. */
  reopen(): Promise<IdempotencyStore>;
  close(): Promise<void>;
}

/**
 * Stores every shared test runs against. Postgres runs in-process through PGlite;
 * set DATABASE_URL to also run against a real server (CI does).
 */
export function storeFixtures(): Array<() => StoreFixture> {
  const fixtures: Array<() => StoreFixture> = [memoryFixture, pgliteFixture];
  if (process.env.DATABASE_URL) fixtures.push(postgresFixture);
  return fixtures;
}

function memoryFixture(): StoreFixture {
  let store: MemoryStore | undefined;
  return {
    name: 'MemoryStore',
    async create() {
      store = new MemoryStore();
      return store;
    },
    async reopen() {
      // A memory store has no separate process state to reopen: it is the same map.
      if (store === undefined) throw new Error('create() first');
      return store;
    },
    async close() {},
  };
}

function pgliteFixture(): StoreFixture {
  let db: PGlite | undefined;
  return {
    name: 'PostgresStore (PGlite)',
    async create() {
      db = new PGlite();
      await createSchema(db as Queryable);
      return new PostgresStore(db as Queryable);
    },
    async reopen() {
      if (db === undefined) throw new Error('create() first');
      return new PostgresStore(db as Queryable);
    },
    async close() {
      await db?.close();
    },
  };
}

function postgresFixture(): StoreFixture {
  let pool: pg.Pool | undefined;
  const table = `retry_safe_test_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  return {
    name: 'PostgresStore (server)',
    async create() {
      pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
      await createSchema(pool, { table });
      return new PostgresStore(pool, { table });
    },
    async reopen() {
      // A new pool: different connections, as a different process would have.
      const other = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
      reopened.push(other);
      return new PostgresStore(other, { table });
    },
    async close() {
      await pool?.query(`DROP TABLE IF EXISTS ${table}`);
      await Promise.all([pool?.end(), ...reopened.map((p) => p.end())]);
    },
  };
}

const reopened: pg.Pool[] = [];
