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

`safe.lookup(key)` returns a finished operation's result and its SHA-256 digest from the key alone.

## Options

| Option | Default | Meaning |
|---|---|---|
| `store` | required | Where operation records live. `MemoryStore` is in-process only; durable stores are coming |
| `retentionMs` | 24 hours | How long a finished result is replayed |
| `leaseMs` | 30 s | How long a running call holds its key without renewing; after that, a retry takes the key over |
| `keyFields` | `idempotency-key`, `idempotencyKey` | `_meta` fields the key is read from |
| `requireKey` | `false` | Refuse calls that carry no key |
| `scope` | the OAuth client id | Separates keys by caller, so nobody can replay another caller's result |
| `cacheErrors` | `false` | Also replay `isError` results |

## Guarantees and limits

- Within the retention window and one scope, a key runs the tool at most once at a time, and a finished result is replayed instead of re-run.
- `MemoryStore` doesn't survive a restart, and it doesn't coordinate between processes. Durable stores (Postgres, Redis, DynamoDB) are next.
- If a call runs longer than its lease and the lease can't be renewed, another retry can take the key over. The original result then carries `warning: "lease_lost"`.
- Multi-round-trip (`input_required`) results are not remembered.

## Development

```sh
npm ci
npm run check   # typecheck
npm test        # against a real SDK v2 client and server, linked in memory
npm run build
```

## License

MIT
