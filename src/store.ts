/**
 * Storage contract for retry-safe operations.
 *
 * A store holds one record per operation key. Every method must be atomic with
 * respect to the others for the same key: in particular, two concurrent `claim`
 * calls for a free key must never both return `claimed`. That single property is
 * what keeps a side effect from running twice.
 */
export interface IdempotencyStore {
  /**
   * Try to become the one executor of `key`.
   *
   * - Free key (never seen, or its completed record has been forgotten): create a pending
   *   record owned by `owner` and return `claimed`.
   * - Pending record whose lease has expired *and* whose fingerprint matches:
   *   the previous executor is presumed dead; hand the key to `owner` and return
   *   `claimed` with `takeover: true`.
   * - Anything else: return the existing record untouched.
   */
  claim(input: ClaimInput): Promise<ClaimOutcome>;

  /** Extend the lease of a pending record. Returns false if `owner` no longer holds it. */
  renew(input: { key: string; owner: string; now: number; leaseMs: number }): Promise<boolean>;

  /**
   * Turn `owner`'s pending record into a completed one. Its result is replayed
   * until `now + retentionMs` (`expiresAt`); the whole record is kept, and the key
   * stays taken, until `now + forgetMs` (`forgetAt`). Returns false (and changes
   * nothing) if `owner` no longer holds the key.
   */
  complete(input: CompleteInput): Promise<boolean>;

  /** Delete `owner`'s pending record so the key can be claimed again. */
  release(input: { key: string; owner: string }): Promise<boolean>;

  /** Read the current record. Completed records past `forgetAt` read as `undefined`. */
  get(input: { key: string; now: number }): Promise<OperationRecord | undefined>;
}

export interface ClaimInput {
  key: string;
  fingerprint: string;
  owner: string;
  now: number;
  leaseMs: number;
}

export interface CompleteInput {
  key: string;
  owner: string;
  now: number;
  retentionMs: number;
  /** How long the record is kept, and the key stays taken. At least `retentionMs`. */
  forgetMs: number;
  result: unknown;
  resultDigest: string;
}

export type ClaimOutcome =
  | { outcome: 'claimed'; takeover: boolean }
  | { outcome: 'existing'; record: OperationRecord };

export interface PendingRecord {
  state: 'pending';
  key: string;
  fingerprint: string;
  owner: string;
  createdAt: number;
  leaseExpiresAt: number;
}

export interface CompletedRecord {
  state: 'completed';
  key: string;
  fingerprint: string;
  createdAt: number;
  completedAt: number;
  /** Until when the result is replayed. */
  expiresAt: number;
  /** Until when the record is kept and the key stays taken. */
  forgetAt: number;
  result: unknown;
  resultDigest: string;
}

export type OperationRecord = PendingRecord | CompletedRecord;

/**
 * In-process store for tests, demos and single-process servers. Records are lost
 * when the process exits, so it does not protect retries across a restart: use a
 * durable store for that.
 */
export class MemoryStore implements IdempotencyStore {
  readonly #records = new Map<string, OperationRecord>();

  async claim({ key, fingerprint, owner, now, leaseMs }: ClaimInput): Promise<ClaimOutcome> {
    const existing = this.#read(key, now);
    if (existing === undefined) {
      this.#records.set(key, {
        state: 'pending',
        key,
        fingerprint,
        owner,
        createdAt: now,
        leaseExpiresAt: now + leaseMs,
      });
      return { outcome: 'claimed', takeover: false };
    }
    if (
      existing.state === 'pending' &&
      existing.leaseExpiresAt <= now &&
      existing.fingerprint === fingerprint
    ) {
      this.#records.set(key, { ...existing, owner, leaseExpiresAt: now + leaseMs });
      return { outcome: 'claimed', takeover: true };
    }
    return { outcome: 'existing', record: structuredClone(existing) };
  }

  async renew({ key, owner, now, leaseMs }: { key: string; owner: string; now: number; leaseMs: number }): Promise<boolean> {
    const existing = this.#records.get(key);
    if (existing?.state !== 'pending' || existing.owner !== owner) return false;
    existing.leaseExpiresAt = now + leaseMs;
    return true;
  }

  async complete({ key, owner, now, retentionMs, forgetMs, result, resultDigest }: CompleteInput): Promise<boolean> {
    const existing = this.#records.get(key);
    if (existing?.state !== 'pending' || existing.owner !== owner) return false;
    this.#records.set(key, {
      state: 'completed',
      key,
      fingerprint: existing.fingerprint,
      createdAt: existing.createdAt,
      completedAt: now,
      expiresAt: now + retentionMs,
      forgetAt: now + forgetMs,
      result: structuredClone(result),
      resultDigest,
    });
    return true;
  }

  async release({ key, owner }: { key: string; owner: string }): Promise<boolean> {
    const existing = this.#records.get(key);
    if (existing?.state !== 'pending' || existing.owner !== owner) return false;
    this.#records.delete(key);
    return true;
  }

  async get({ key, now }: { key: string; now: number }): Promise<OperationRecord | undefined> {
    const existing = this.#read(key, now);
    return existing === undefined ? undefined : structuredClone(existing);
  }

  #read(key: string, now: number): OperationRecord | undefined {
    const existing = this.#records.get(key);
    if (existing?.state === 'completed' && existing.forgetAt <= now) {
      this.#records.delete(key);
      return undefined;
    }
    return existing;
  }
}
