import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { PGlite } from '@electric-sql/pglite';
import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { Redis } from 'ioredis';
import RedisMock from 'ioredis-mock';
import pg from 'pg';
import { DynamoDBStore, createTable } from '../src/dynamodb.js';
import { RedisStore, fromIoredis } from '../src/redis.js';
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
  /**
   * Remove `forget_at` from a stored completed record, so it looks like one
   * written before that field existed. Not set for MemoryStore, which keeps
   * nothing across versions.
   */
  makeLegacy?(key: string): Promise<void>;
}

/**
 * Stores every shared test runs against. Locally they all run in-process:
 * Postgres through PGlite, Redis through ioredis-mock, DynamoDB through dynalite.
 * Set DATABASE_URL, REDIS_URL or DYNAMODB_ENDPOINT to also run against real
 * servers (CI does).
 */
export function storeFixtures(): Array<() => StoreFixture> {
  const fixtures: Array<() => StoreFixture> = [memoryFixture, pgliteFixture, redisMockFixture, dynaliteFixture];
  if (process.env.DATABASE_URL) fixtures.push(postgresFixture);
  if (process.env.REDIS_URL) fixtures.push(redisFixture);
  if (process.env.DYNAMODB_ENDPOINT) fixtures.push(() => dynamoFixture('DynamoDBStore (server)', async () => process.env.DYNAMODB_ENDPOINT as string));
  return fixtures;
}

function redisMockFixture(): StoreFixture {
  let client: InstanceType<typeof RedisMock> | undefined;
  const prefix = `test-${randomUUID()}:`;
  const clients: Array<{ disconnect(): void }> = [];
  return {
    name: 'RedisStore (ioredis-mock)',
    async create() {
      client = new RedisMock();
      clients.push(client);
      return new RedisStore(fromIoredis(client), { prefix });
    },
    async reopen() {
      if (client === undefined) throw new Error('create() first');
      const other = client.duplicate(); // a second connection to the same data
      clients.push(other);
      return new RedisStore(fromIoredis(other), { prefix });
    },
    async makeLegacy(key) {
      await client?.hdel(prefix + key, 'forget_at');
    },
    async close() {
      if (client) await client.flushall();
      clients.splice(0).forEach((c) => c.disconnect());
    },
  };
}

function redisFixture(): StoreFixture {
  const prefix = `test-${randomUUID()}:`;
  const clients: Redis[] = [];
  const connect = () => {
    const c = new Redis(process.env.REDIS_URL as string);
    clients.push(c);
    return new RedisStore(fromIoredis(c), { prefix });
  };
  return {
    name: 'RedisStore (server)',
    async create() {
      return connect();
    },
    async reopen() {
      return connect();
    },
    async makeLegacy(key) {
      await clients[0]?.hdel(prefix + key, 'forget_at');
    },
    async close() {
      const c = clients[0];
      if (c) {
        const keys = await c.keys(`${prefix}*`);
        if (keys.length > 0) await c.del(...keys);
      }
      await Promise.all(clients.splice(0).map((x) => x.quit()));
    },
  };
}

function dynaliteFixture(): StoreFixture {
  let server: { listen(port: number, cb: () => void): void; close(cb?: () => void): void; address(): { port: number } } | undefined;
  return dynamoFixture('DynamoDBStore (dynalite)', async () => {
    const dynalite = createRequire(import.meta.url)('dynalite') as (options: object) => NonNullable<typeof server>;
    server = dynalite({ createTableMs: 0, deleteTableMs: 0 });
    await new Promise<void>((resolve) => server?.listen(0, resolve));
    return `http://127.0.0.1:${server.address().port}`;
  }, async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });
}

function dynamoFixture(name: string, endpoint: () => Promise<string>, shutdown: () => Promise<void> = async () => {}): StoreFixture {
  const clients: DynamoDBClient[] = [];
  let url: string | undefined;
  let table = '';
  const client = () => {
    if (url === undefined) throw new Error('create() first');
    const c = new DynamoDBClient({ endpoint: url, region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
    clients.push(c);
    return c;
  };
  return {
    name,
    async create() {
      url = await endpoint();
      table = `retry-safe-test-${randomUUID()}`;
      const c = client();
      await createTable(c, { table });
      return new DynamoDBStore(c, { table });
    },
    async reopen() {
      return new DynamoDBStore(client(), { table });
    },
    async makeLegacy(key) {
      await client().send(new UpdateItemCommand({ TableName: table, Key: { pk: { S: key } }, UpdateExpression: 'REMOVE forget_at' }));
    },
    async close() {
      clients.splice(0).forEach((c) => c.destroy());
      await shutdown();
    },
  };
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
    async makeLegacy(key) {
      await db?.query('UPDATE retry_safe_operations SET forget_at = NULL WHERE key = $1', [key]);
    },
    async close() {
      await db?.close();
    },
  };
}

function postgresFixture(): StoreFixture {
  let pool: pg.Pool | undefined;
  let reopened: pg.Pool[] = [];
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
    async makeLegacy(key) {
      await pool?.query(`UPDATE ${table} SET forget_at = NULL WHERE key = $1`, [key]);
    },
    async close() {
      await pool?.query(`DROP TABLE IF EXISTS ${table}`);
      const pools = [pool, ...reopened];
      pool = undefined;
      reopened = [];
      await Promise.all(pools.map((p) => p?.end()));
    },
  };
}

