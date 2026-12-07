import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import type { CallToolResult, JSONRPCMessage } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { META_KEY, MemoryStore, retrySafe } from '../src/index.js';
import type { RetrySafeOptions } from '../src/index.js';

export interface Charge {
  customer: string;
  amount: number;
}

export interface HarnessOptions extends Partial<RetrySafeOptions> {
  /** Register the tool without the library, to show what goes wrong. */
  unprotected?: boolean;
  /** Runs inside the tool after the charge is recorded. */
  afterCharge?: (charge: Charge) => Promise<void> | void;
  /** Make the tool fail on demand. */
  failWith?: () => 'throw' | 'isError' | undefined;
  /** Share one ledger across harnesses, e.g. across a simulated restart. */
  ledger?: Charge[];
}

/**
 * A real McpServer and Client from the official SDK, linked in memory, with one
 * side-effecting tool (`charge_card`) whose every execution appends to `ledger`:
 * the externally countable effect the lost-response test contract asks for.
 */
export async function createHarness(options: HarnessOptions = {}) {
  const ledger: Charge[] = options.ledger ?? [];
  const store = options.store ?? new MemoryStore();
  const safe = retrySafe({ ...options, store });

  const charge = async ({ customer, amount }: Charge): Promise<CallToolResult> => {
    const failure = options.failWith?.();
    if (failure === 'throw') throw new Error('card network unavailable');
    if (failure === 'isError') return { isError: true, content: [{ type: 'text', text: 'card declined' }] };
    ledger.push({ customer, amount });
    await options.afterCharge?.({ customer, amount });
    const receipt = `ch_${ledger.length}`;
    return {
      content: [{ type: 'text', text: `Charged ${customer} ${amount} (receipt ${receipt})` }],
      structuredContent: { receipt, customer, amount },
    };
  };

  const server = new McpServer({ name: 'billing', version: '1.0.0' });
  const inputSchema = z.object({ customer: z.string(), amount: z.number() });
  if (options.unprotected) {
    server.registerTool('charge_card', { inputSchema }, (args) => charge(args));
  } else {
    server.registerTool('charge_card', { inputSchema }, safe.tool('charge_card', (args) => charge(args)));
    server.registerTool(
      'refund',
      { inputSchema },
      safe.tool('refund', async ({ customer, amount }) => ({
        content: [{ type: 'text', text: `Refunded ${customer} ${amount}` }],
      })),
    );
    safe.registerStatusTool(server);
  }

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  // Fault injection: drop the response to a request after the server produced it,
  // so the effect has committed but the caller never hears back.
  const dropResponsesTo = new Set<string | number>();
  const send = serverTransport.send.bind(serverTransport);
  serverTransport.send = async (message: JSONRPCMessage, sendOptions) => {
    if ('id' in message && 'result' in message && dropResponsesTo.has(message.id)) {
      dropResponsesTo.delete(message.id);
      return;
    }
    return send(message, sendOptions);
  };
  // The client's outgoing request ids, so a test can drop the response to "the next call".
  let dropNextCall = false;
  const forward = clientTransport.send.bind(clientTransport);
  clientTransport.send = async (message: JSONRPCMessage, sendOptions) => {
    if (dropNextCall && 'method' in message && message.method === 'tools/call' && 'id' in message) {
      dropNextCall = false;
      dropResponsesTo.add(message.id);
    }
    return forward(message, sendOptions);
  };

  await server.connect(serverTransport);
  const client = new Client({ name: 'agent', version: '1.0.0' });
  await client.connect(clientTransport);

  return {
    ledger,
    store,
    safe,
    client,
    /** Call a tool, optionally with an idempotency key in `_meta`. */
    call(name: string, args: Charge, key?: string, timeout = 5_000) {
      return client.callTool(
        { name, arguments: { ...args }, ...(key === undefined ? {} : { _meta: { 'idempotency-key': key } }) },
        { timeout },
      );
    },
    /** Ask the server's status tool about a key, without retrying the operation. */
    status(key: string) {
      return client.callTool({ name: 'get_operation_status', arguments: { key } });
    },
    /** The next tools/call will execute, but its response will be lost. */
    loseNextResponse() {
      dropNextCall = true;
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}

export function operationMeta(result: CallToolResult): Record<string, unknown> | undefined {
  return result._meta?.[META_KEY] as Record<string, unknown> | undefined;
}

export function text(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === 'text' ? first.text : '';
}
