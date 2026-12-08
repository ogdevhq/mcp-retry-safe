import type { ClaimInput, ClaimOutcome, CompleteInput, IdempotencyStore, OperationRecord } from './store.js';

/**
 * Anything that runs a parameterized query: a `pg` Pool or Client, PGlite, or a
 * thin wrapper around another driver. Use a pool in production: each call is one
 * self-contained statement, so no transaction or session state is needed.
 */
export interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface PostgresStoreOptions {
  /** Table name, optionally schema-qualified. Default: `retry_safe_operations`. */
  table?: string;
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}(\.[a-z_][a-z0-9_]{0,62})?$/;

/** The SQL `createSchema` runs, one statement per entry, for use in your own migrations. */
export function postgresSchema(options: PostgresStoreOptions = {}): string[] {
  const table = tableName(options);
  // An index lives in its table's schema, so its name is never qualified.
  const index = `${table.split('.').pop()}_forget_at_idx`.slice(0, 63);
  return [
    `CREATE TABLE IF NOT EXISTS ${table} (
  key              text    PRIMARY KEY,
  fingerprint      text    NOT NULL,
  state            text    NOT NULL CHECK (state IN ('pending', 'completed')),
  owner            text,
  created_at       bigint  NOT NULL,
  lease_expires_at bigint,
  completed_at     bigint,
  expires_at       bigint,
  forget_at        bigint,
  result           text,
  result_digest    text
)`,
    // Tables created before forget_at existed get it here; their rows keep NULL.
    `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS forget_at bigint`,
    `CREATE INDEX IF NOT EXISTS ${index} ON ${table} (forget_at) WHERE state = 'completed'`,
  ];
}

/** Create the table and index if they don't exist. Safe to run on every start. */
export async function createSchema(db: Queryable, options: PostgresStoreOptions = {}): Promise<void> {
  for (const statement of postgresSchema(options)) {
    await db.query(statement);
  }
}

/**
 * Durable store on PostgreSQL. Every method is a single atomic statement, so
 * any number of server processes can share one table: a key is claimed by
 * exactly one of them, and a result written by one is replayed by all.
 *
 * Times are stored as epoch milliseconds from the library's clock, not the
 * database's, so keep server clocks in sync (NTP) when leases are short.
 */
export class PostgresStore implements IdempotencyStore {
  readonly #db: Queryable;
  readonly #table: string;

  constructor(db: Queryable, options: PostgresStoreOptions = {}) {
    this.#db = db;
    this.#table = tableName(options);
  }

  async claim({ key, fingerprint, owner, now, leaseMs }: ClaimInput): Promise<ClaimOutcome> {
    const t = this.#table;
    // A few rounds at most: between a refused upsert and the follow-up read, the
    // row can be released or expire, in which case the key is free again.
    for (let attempt = 0; attempt < 5; attempt++) {
      // One statement, so the check and the write are atomic. ON CONFLICT DO
      // UPDATE locks the existing row and re-checks the WHERE clause, so two
      // concurrent claims can never both succeed.
      //
      // Takes the key when: it is new; its completed record has been forgotten
      // (start fresh, created_at reset); or its pending record's lease ran out and
      // the fingerprint matches (takeover, created_at kept).
      const claimed = await this.#db.query(
        `INSERT INTO ${t} AS o (key, fingerprint, state, owner, created_at, lease_expires_at)
         VALUES ($1, $2, 'pending', $3, $4, $5)
         ON CONFLICT (key) DO UPDATE SET
           fingerprint = EXCLUDED.fingerprint,
           state = 'pending',
           owner = EXCLUDED.owner,
           created_at = CASE WHEN o.state = 'completed' THEN EXCLUDED.created_at ELSE o.created_at END,
           lease_expires_at = EXCLUDED.lease_expires_at,
           completed_at = NULL,
           expires_at = NULL,
           forget_at = NULL,
           result = NULL,
           result_digest = NULL
         WHERE (o.state = 'completed' AND COALESCE(o.forget_at, o.expires_at) <= $4)
            OR (o.state = 'pending' AND o.lease_expires_at <= $4 AND o.fingerprint = $2)
         RETURNING created_at`,
        [key, fingerprint, owner, now, now + leaseMs],
      );
      const row = claimed.rows[0];
      if (row !== undefined) {
        // A fresh claim always has created_at = now; a takeover keeps the original,
        // which is older than at least one lease.
        return { outcome: 'claimed', takeover: Number(row.created_at) !== now };
      }

      const existing = await this.get({ key, now });
      if (existing !== undefined) return { outcome: 'existing', record: existing };
    }
    throw new Error(`PostgresStore: could not claim or read key after 5 attempts`);
  }

  async renew({ key, owner, now, leaseMs }: { key: string; owner: string; now: number; leaseMs: number }): Promise<boolean> {
    const { rows } = await this.#db.query(
      `UPDATE ${this.#table} SET lease_expires_at = $3
       WHERE key = $1 AND state = 'pending' AND owner = $2
       RETURNING key`,
      [key, owner, now + leaseMs],
    );
    return rows.length > 0;
  }

  async complete({ key, owner, now, retentionMs, forgetMs, result, resultDigest }: CompleteInput): Promise<boolean> {
    const { rows } = await this.#db.query(
      `UPDATE ${this.#table} SET
         state = 'completed', owner = NULL, lease_expires_at = NULL,
         completed_at = $3, expires_at = $4, forget_at = $5, result = $6, result_digest = $7
       WHERE key = $1 AND state = 'pending' AND owner = $2
       RETURNING key`,
      // Stored as text, not jsonb: jsonb would normalize the result, and the replay
      // must be byte-for-byte what the first caller would have received.
      [key, owner, now, now + retentionMs, now + forgetMs, JSON.stringify(result), resultDigest],
    );
    return rows.length > 0;
  }

  async release({ key, owner }: { key: string; owner: string }): Promise<boolean> {
    const { rows } = await this.#db.query(
      `DELETE FROM ${this.#table} WHERE key = $1 AND state = 'pending' AND owner = $2 RETURNING key`,
      [key, owner],
    );
    return rows.length > 0;
  }

  async get({ key, now }: { key: string; now: number }): Promise<OperationRecord | undefined> {
    const { rows } = await this.#db.query(`SELECT * FROM ${this.#table} WHERE key = $1`, [key]);
    const row = rows[0];
    if (row === undefined) return undefined;
    if (row.state === 'pending') {
      return {
        state: 'pending',
        key,
        fingerprint: String(row.fingerprint),
        owner: String(row.owner),
        createdAt: Number(row.created_at),
        leaseExpiresAt: Number(row.lease_expires_at),
      };
    }
    // A record written before forget_at existed is forgotten at its expiry.
    const forgetAt = Number(row.forget_at ?? row.expires_at);
    if (forgetAt <= now) return undefined;
    return {
      state: 'completed',
      key,
      fingerprint: String(row.fingerprint),
      createdAt: Number(row.created_at),
      completedAt: Number(row.completed_at),
      expiresAt: Number(row.expires_at),
      forgetAt,
      result: JSON.parse(String(row.result)),
      resultDigest: String(row.result_digest),
    };
  }

  /** Delete completed records past their forget time. Returns how many were removed. */
  async prune(now: number = Date.now()): Promise<number> {
    const { rows } = await this.#db.query(
      `DELETE FROM ${this.#table} WHERE state = 'completed' AND COALESCE(forget_at, expires_at) <= $1 RETURNING key`,
      [now],
    );
    return rows.length;
  }
}

function tableName(options: PostgresStoreOptions): string {
  const table = options.table ?? 'retry_safe_operations';
  if (!IDENTIFIER.test(table)) {
    throw new TypeError(`PostgresStore: invalid table name "${table}" (use lowercase letters, digits and _, optionally schema.table)`);
  }
  return table;
}
