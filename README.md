# mcp-retry-safe

**An agent's retried tool call should never charge the card twice.**

When an MCP tool call succeeds but its response is lost (a timeout, a dropped connection, a redeploy), the client can't tell whether the call ran, so it retries. For a tool with a side effect, such as a charge, a refund, an email or a deployment, the retry does it again. MCP defines no retry semantics for `tools/call` ([modelcontextprotocol#3394](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3394)).

`mcp-retry-safe` wraps a tool handler in the official TypeScript SDK v2. When a call carries an idempotency key, a retry with that key returns the original result instead of running the tool again.

> **Status: early development, not yet published to npm.** The API may change.

## Usage

```ts
import { McpServer } from '@modelcontextprotocol/server';
import { MemoryStore, retrySafe } from 'mcp-retry-safe';
import { z } from 'zod';

const safe = retrySafe({ store: new MemoryStore() });
const server = new McpServer({ name: 'billing', version: '1.0.0' });

server.registerTool(
  'charge_card',
  { inputSchema: z.object({ customer: z.string(), amount: z.number() }) },
  safe.tool('charge_card', async ({ customer, amount }, ctx, op) => {
    // Pass the key on to APIs that accept one, so they deduplicate too.
    const charge = await payments.charge({ customer, amount }, { idempotencyKey: op?.key });
    return { content: [{ type: 'text', text: `Charged ${customer}: ${charge.id}` }] };
  }),
);
```

The client sends the key in `_meta` and reuses it on every retry of the same operation:

```ts
await client.callTool({
  name: 'charge_card',
  arguments: { customer: 'cus_42', amount: 1999 },
  _meta: { 'idempotency-key': 'order-7781-charge' },
});
```

## What a caller gets back

Each result carries `_meta["mcp-retry-safe/operation"]` with a `status`:

| Status | When | Tool ran? |
|---|---|---|
| `executed` | First call with this key | Yes |
| `replayed` | Same key, same tool and arguments, after the first call finished | No: the original result is returned |
| `in_progress` | Same key while the first call is still running (`isError`, with `retryAfterMs`) | No |
| `binding_mismatch` | Same key with a different tool or different arguments (`isError`) | No |
| `missing_key` / `invalid_key` | `requireKey` is set and no key was sent, or the key is empty or longer than 255 characters (`isError`) | No |

Calls without a key run normally every time, so a deliberate repeat is never blocked. Thrown errors and `isError` results are not remembered (unless you set `cacheErrors`), so a failed call can be retried. Arguments are compared by their RFC 8785 canonical form, so key order doesn't matter.

## Recovering a lost result without retrying

`safe.registerStatusTool(server)` adds a read-only `get_operation_status` tool. An agent whose response was lost can ask about the key instead of retrying:

| Answer | Meaning |
|---|---|
| `completed` | The call finished. The original result and its SHA-256 digest are returned, with a note not to run it again |
| `in_progress` | The call is still running; check again after `retryAfterMs` |
| `unknown` | No record within the retention window, so the call never started and retrying with the same key is safe |

Lookups only see the caller's own scope. In code, `safe.lookup(key)` does the same.

## Durable storage: Postgres

`MemoryStore` forgets everything when the process exits. To keep results across restarts and share keys across instances, use `PostgresStore`:

```ts
import pg from 'pg';
import { retrySafe } from 'mcp-retry-safe';
import { PostgresStore, createSchema } from 'mcp-retry-safe/postgres';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await createSchema(pool); // creates the table if missing; or copy postgresSchema() into your migrations

const safe = retrySafe({ store: new PostgresStore(pool) });
```

Each store operation is one atomic SQL statement, so any number of server processes can share the table and exactly one of them runs a given key. It works with anything that has a `query(text, params)` method returning `{ rows }`, such as `pg` or PGlite. Expired records are ignored automatically; call `store.prune()` on a schedule to delete them.

## Tested against the lost-response test contract

The [lost-response test contract](https://github.com/zambodotdev/lost-response-test-contract), from the discussion in [modelcontextprotocol#3394](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/3394), defines five assertions for "the effect committed, the response was lost, the caller retried". The test suite runs all five in that shape against Postgres. To make the case harder, the server process is replaced between the lost attempt and every retry:

| | Assertion | Result |
|---|---|---|
| A1 | An identical retry leaves the effect count at 1 | Replayed; 1 charge |
| A2 | A retry with one parameter changed is refused, with no new effect | `binding_mismatch`; 1 charge |
| A3 | The outcome is recovered from the key alone, with a digest equal to the committed one | `completed`, digest equal |
| A4 | Every retry gets the committed outcome or a named state, never a generic success | `replayed`, `binding_mismatch`, `completed` |
| A5 | After 24 h 23 min, recovery still confirms and both delayed retries stay protected | Digest equal; effect count 1 before and after |

These are local tests in the contract's shape ([test/contract.test.ts](test/contract.test.ts)), not yet a recorded run in the contract repository. The contract's separate "persistence gap" case, where the process dies after the effect but before the result is saved, is not covered: the key then shows as in progress until its lease runs out, and the retry runs again.

## Options

| Option | Default | Meaning |
|---|---|---|
| `store` | required | Where operation records live: `MemoryStore` (in-process only) or `PostgresStore` |
| `retentionMs` | 24 hours | How long a finished result is replayed |
| `leaseMs` | 30 s | How long a running call holds its key without renewing; after that, a retry takes the key over |
| `keyFields` | `idempotency-key`, `idempotencyKey` | `_meta` fields the key is read from |
| `requireKey` | `false` | Refuse calls that carry no key |
| `scope` | the OAuth client id | Separates keys by caller, so nobody can replay another caller's result |
| `cacheErrors` | `false` | Also replay `isError` results |

## Guarantees and limits

- Within the retention window and one scope, a key runs the tool at most once at a time, and a finished result is replayed instead of re-run.
- `MemoryStore` doesn't survive a restart, and it doesn't coordinate between processes. `PostgresStore` does both. Redis and DynamoDB stores are next.
- If the process dies after the side effect but before its result is saved, the record stays in progress until the lease (default 30 s) runs out, then a retry runs the tool again. Passing the key on to downstream APIs that accept an idempotency key (`op.key`) closes this gap where they support it.
- Leases and retention use the server's clock, so keep server clocks in sync when several instances share one store.
- If a call runs longer than its lease and the lease can't be renewed, another retry can take the key over. The original result then carries `warning: "lease_lost"`.
- Multi-round-trip (`input_required`) results are not remembered.

## Development

```sh
npm ci
npm run check   # typecheck
npm test        # real SDK v2 client and server; Postgres through in-process PGlite
DATABASE_URL=postgres://... npm test   # also against a real Postgres server, as CI does
npm run build
```

## License

MIT
