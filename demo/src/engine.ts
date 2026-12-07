// Demo scenarios, run on the real library and the official MCP TypeScript SDK:
// a real McpServer and Client, linked in memory. Only the "network" is staged:
// a transport wrapper drops a response after the server sent it.
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import type { CallToolResult, JSONRPCMessage } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { META_KEY, MemoryStore, retrySafe } from '../../src/index.js';

export type Actor = 'agent' | 'network' | 'server' | 'card' | 'clock';
export type Tone = 'neutral' | 'good' | 'bad' | 'warn';

export interface Step {
  actor: Actor;
  tone: Tone;
  title: string;
  detail?: string;
}

export interface Charge {
  id: string;
  customer: string;
  amount: number;
}

export interface ScenarioOptions {
  protected: boolean;
  restart: boolean;
}

export interface ScenarioRun {
  steps: Step[];
  charges: Charge[];
  /** What the agent ended up with: the last tool result it received. */
  final?: { text: string; status?: string } | undefined;
}

export const KEY = 'order-7781-charge';
export const ORDER = { customer: 'cus_42', amount: 1999 };
const RESPONSE_TIMEOUT_MS = 300;
const HOUR = 3_600_000;

const money = (cents: number) => `€${(cents / 100).toFixed(2)}`;

/** Shared state that outlives any one server process, like a database would. */
class World {
  readonly store = new MemoryStore();
  readonly charges: Charge[] = [];
  readonly steps: Step[] = [];
  now = Date.UTC(2026, 11, 7, 14, 30);

  log(actor: Actor, tone: Tone, title: string, detail?: string) {
    this.steps.push(detail === undefined ? { actor, tone, title } : { actor, tone, title, detail });
  }
}

interface ProcessOptions {
  protected: boolean;
  /** Holds each charge until released, to stage a slow card network. */
  gate?: () => Promise<void>;
}

/** One server process and the agent's connection to it. */
class Process {
  private dropNext = false;
  private dropIds = new Set<string | number>();

  private constructor(
    private readonly world: World,
    private readonly server: McpServer,
    private readonly client: Client,
  ) {}

  static async start(world: World, options: ProcessOptions): Promise<Process> {
    const server = new McpServer({ name: 'billing', version: '1.0.0' });
    const safe = retrySafe({ store: world.store, now: () => world.now, retentionMs: 48 * HOUR });

    const charge = async ({ customer, amount }: { customer: string; amount: number }): Promise<CallToolResult> => {
      await options.gate?.();
      const id = `ch_${world.charges.length + 1}`;
      world.charges.push({ id, customer, amount });
      world.log('card', world.charges.length > 1 ? 'bad' : 'neutral', `Card charged ${money(amount)}`, `${customer}, receipt ${id}`);
      return {
        content: [{ type: 'text', text: `Charged ${customer} ${money(amount)} (receipt ${id})` }],
        structuredContent: { receipt: id, customer, amount },
      };
    };

    const inputSchema = z.object({ customer: z.string(), amount: z.number() });
    if (options.protected) {
      server.registerTool('charge_card', { inputSchema }, safe.tool('charge_card', (args) => charge(args)));
      safe.registerStatusTool(server);
    } else {
      server.registerTool('charge_card', { inputSchema }, (args) => charge(args));
    }

    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'agent', version: '1.0.0' });
    const process = new Process(world, server, client);

    const serverSend = serverSide.send.bind(serverSide);
    serverSide.send = async (message: JSONRPCMessage, sendOptions) => {
      if ('id' in message && 'result' in message && process.dropIds.delete(message.id)) {
        world.log('network', 'bad', 'Response lost on the way back', 'The server finished and replied, but the reply never arrived.');
        return;
      }
      return serverSend(message, sendOptions);
    };
    const clientSend = clientSide.send.bind(clientSide);
    clientSide.send = async (message: JSONRPCMessage, sendOptions) => {
      if (process.dropNext && 'method' in message && message.method === 'tools/call' && 'id' in message) {
        process.dropNext = false;
        process.dropIds.add(message.id);
      }
      return clientSend(message, sendOptions);
    };

    await server.connect(serverSide);
    await client.connect(clientSide);
    return process;
  }

  /** The agent calls charge_card. Returns the result, or undefined if it never arrived. */
  async charge(args: { customer: string; amount: number }, options: { loseResponse?: boolean; label?: string } = {}): Promise<CallToolResult | undefined> {
    const { world } = this;
    world.log('agent', 'neutral', `${options.label ?? 'Calls'} charge_card(${money(args.amount)})`, `idempotency key ${KEY}`);
    if (options.loseResponse) this.dropNext = true;
    try {
      const result = (await this.client.callTool(
        { name: 'charge_card', arguments: { ...args }, _meta: { 'idempotency-key': KEY } },
        { timeout: RESPONSE_TIMEOUT_MS },
      )) as CallToolResult;
      this.describe(result);
      return result;
    } catch {
      world.log('agent', 'warn', `No response after ${RESPONSE_TIMEOUT_MS} ms`, 'Did the charge go through? The agent can’t tell, so it will retry.');
      return undefined;
    }
  }

  /** The agent asks get_operation_status instead of retrying. */
  async askStatus(): Promise<CallToolResult | undefined> {
    const { world } = this;
    world.log('agent', 'neutral', 'Asks get_operation_status instead of retrying', `idempotency key ${KEY}`);
    try {
      const result = (await this.client.callTool({ name: 'get_operation_status', arguments: { key: KEY } }, { timeout: RESPONSE_TIMEOUT_MS })) as CallToolResult;
      const s = result.structuredContent as { status: string; resultDigest?: string } | undefined;
      if (result.isError || s === undefined) {
        world.log('agent', 'bad', 'No status tool on this server', 'Without one, the agent has to guess, or retry and risk a second charge.');
      } else if (s.status === 'completed') {
        world.log('agent', 'good', 'Gets the original receipt back: the charge went through', `result digest ${s.resultDigest?.slice(0, 16)}…`);
      } else {
        world.log('agent', 'neutral', `Status: ${s.status}`);
      }
      return result;
    } catch {
      world.log('agent', 'bad', 'No status tool on this server', 'Without one, the agent has to guess, or retry and risk a second charge.');
      return undefined;
    }
  }

  private describe(result: CallToolResult) {
    const { world } = this;
    const op = result._meta?.[META_KEY] as { status?: string } | undefined;
    const text = firstText(result);
    switch (op?.status) {
      case 'executed':
        return world.log('server', 'neutral', 'Ran the tool and stored the result under the key', text);
      case 'replayed':
        return world.log('server', 'good', 'Replayed the stored result: no new charge', text);
      case 'binding_mismatch':
        return world.log('server', 'good', 'Refused: this key was used with a different amount', 'Nothing was charged. A new operation needs a new key.');
      case 'in_progress':
        return world.log('server', 'warn', 'Answered "still running, retry shortly": no new charge', text);
      default:
        return world.log('server', 'neutral', 'Ran the tool', text);
    }
  }

  async close() {
    await this.client.close();
    await this.server.close();
  }
}

function firstText(result: CallToolResult): string {
  const block = result.content[0];
  return block?.type === 'text' ? block.text : '';
}

function finalOf(result: CallToolResult | undefined): ScenarioRun['final'] {
  if (result === undefined) return undefined;
  const status = (result._meta?.[META_KEY] as { status?: string } | undefined)?.status
    ?? (result.structuredContent as { status?: string } | undefined)?.status;
  return status === undefined ? { text: firstText(result) } : { text: firstText(result), status };
}

/** Between attempts: the same process, or a fresh one over the same store. */
async function nextProcess(world: World, current: Process, options: ScenarioOptions, extra: Partial<ProcessOptions> = {}): Promise<Process> {
  if (!options.restart) return current;
  await current.close();
  world.log('server', 'neutral', 'Server restarts (a deploy)', options.protected
    ? 'Nothing in memory survives. The store does, as Postgres, Redis or DynamoDB would.'
    : 'Nothing in memory survives.');
  return Process.start(world, { protected: options.protected, ...extra });
}

export type ScenarioId = 'lost' | 'changed' | 'running' | 'recover';

export const SCENARIOS: Record<ScenarioId, { title: string; summary: string; run: (options: ScenarioOptions) => Promise<ScenarioRun> }> = {
  lost: {
    title: 'Lost response',
    summary: 'The charge goes through, the reply is lost, and the agent retries.',
    async run(options) {
      const world = new World();
      let p = await Process.start(world, options);
      await p.charge(ORDER, { loseResponse: true });
      p = await nextProcess(world, p, options);
      const final = await p.charge(ORDER, { label: 'Retries' });
      await p.close();
      return { steps: world.steps, charges: world.charges, final: finalOf(final) };
    },
  },
  changed: {
    title: 'Changed retry',
    summary: 'After the lost reply, the agent retries with the same key but a different amount.',
    async run(options) {
      const world = new World();
      let p = await Process.start(world, options);
      await p.charge(ORDER, { loseResponse: true });
      p = await nextProcess(world, p, options);
      world.log('agent', 'neutral', 'Re-plans: the amount should be €29.99', 'It reuses the same key, as if this were the same operation.');
      const final = await p.charge({ ...ORDER, amount: 2999 }, { label: 'Retries' });
      await p.close();
      return { steps: world.steps, charges: world.charges, final: finalOf(final) };
    },
  },
  running: {
    title: 'Retry while running',
    summary: 'The card network is slow. The agent gives up waiting and retries while the first call is still running.',
    async run(options) {
      const world = new World();
      let release!: () => void;
      const slow = new Promise<void>((resolve) => (release = resolve));
      let calls = 0;
      // Only the first charge is slow; a retry that reaches the card runs at once.
      const gate = () => (calls++ === 0 ? slow : Promise.resolve());
      const p = await Process.start(world, { protected: options.protected, gate });

      world.log('card', 'neutral', 'The card network is slow today');
      const first = p.charge(ORDER).then(() => undefined);
      await sleep(RESPONSE_TIMEOUT_MS + 50); // the first call times out on the agent's side
      let final = await p.charge(ORDER, { label: 'Retries' });

      release();
      await first.catch(() => undefined);
      if (options.protected && finalOf(final)?.status === 'in_progress') {
        world.log('agent', 'neutral', 'Waits as asked, then retries with the same key');
        final = await p.charge(ORDER, { label: 'Retries' });
      }
      await p.close();
      return { steps: world.steps, charges: world.charges, final: finalOf(final) };
    },
  },
  recover: {
    title: 'Recover by key',
    summary: 'After the lost reply, the agent asks what happened instead of retrying.',
    async run(options) {
      const world = new World();
      let p = await Process.start(world, options);
      await p.charge(ORDER, { loseResponse: true });
      p = await nextProcess(world, p, options);
      const final = await p.askStatus();
      await p.close();
      return { steps: world.steps, charges: world.charges, final: finalOf(final) };
    },
  },
};

// ---------------------------------------------------------------------------
// The lost-response test contract, A1 to A5, run live.

export interface ContractResult {
  id: string;
  title: string;
  pass: boolean;
  evidence: string;
}

export async function runContract(): Promise<ContractResult[]> {
  const results: ContractResult[] = [];
  const check = async (id: string, title: string, body: (ctx: Attempt1) => Promise<{ pass: boolean; evidence: string }>) => {
    const ctx = await attempt1();
    try {
      results.push({ id, title, ...(await body(ctx)) });
    } finally {
      await ctx.close();
    }
  };

  await check('A1', 'An identical retry leaves the effect count at 1', async ({ restarted, world }) => {
    const r = await (await restarted()).charge(ORDER, { label: 'Retries' });
    const status = statusOf(r);
    return { pass: world.charges.length === 1 && status === 'replayed', evidence: `retry answered "${status}"; card charged ${world.charges.length}×` };
  });

  await check('A2', 'A retry with one parameter changed is refused, with no new effect', async ({ restarted, world }) => {
    const r = await (await restarted()).charge({ ...ORDER, amount: 2999 }, { label: 'Retries' });
    const status = statusOf(r);
    return { pass: world.charges.length === 1 && status === 'binding_mismatch', evidence: `retry answered "${status}"; card charged ${world.charges.length}×` };
  });

  await check('A3', 'The outcome is recovered from the key alone, with an equal digest', async ({ restarted, world, committedDigest }) => {
    const r = await (await restarted()).askStatus();
    const s = r?.structuredContent as { status?: string; resultDigest?: string } | undefined;
    const equal = s?.resultDigest === committedDigest;
    return { pass: s?.status === 'completed' && equal && world.charges.length === 1, evidence: `recovered "${s?.status}"; digest ${equal ? 'equals' : 'differs from'} the committed one (${committedDigest.slice(0, 12)}…)` };
  });

  await check('A4', 'Every retry gets the committed outcome or a named state', async ({ restarted, world }) => {
    const p = await restarted();
    const classes = [statusOf(await p.charge(ORDER)), statusOf(await p.charge({ ...ORDER, amount: 2999 })), statusOf(await p.askStatus())];
    const named = classes.every((c) => c === 'replayed' || c === 'binding_mismatch' || c === 'completed');
    return { pass: named && world.charges.length === 1, evidence: `answers: ${classes.join(', ')}` };
  });

  await check('A5', 'After 24 h 23 min, recovery confirms and delayed retries stay protected', async ({ restarted, world, committedDigest }) => {
    const before = world.charges.length;
    world.now += 24 * HOUR + 23 * 60_000;
    world.log('clock', 'neutral', '24 hours 23 minutes later');
    const p = await restarted();
    const s = (await p.askStatus())?.structuredContent as { status?: string; resultDigest?: string } | undefined;
    const identical = statusOf(await p.charge(ORDER));
    const changed = statusOf(await p.charge({ ...ORDER, amount: 2999 }));
    const after = world.charges.length;
    const pass = s?.resultDigest === committedDigest && identical === 'replayed' && changed === 'binding_mismatch' && before === 1 && after === 1;
    return { pass, evidence: `digest ${s?.resultDigest === committedDigest ? 'equal' : 'differs'}; retries: ${identical}, ${changed}; charges ${before} → ${after}` };
  });

  return results;
}

interface Attempt1 {
  world: World;
  committedDigest: string;
  restarted(): Promise<Process>;
  close(): Promise<void>;
}

/** The contract's common setup: the effect and completion record commit, then the response is lost. */
async function attempt1(): Promise<Attempt1> {
  const world = new World();
  const first = await Process.start(world, { protected: true });
  await first.charge(ORDER, { loseResponse: true });
  await first.close();
  // The committed digest, read straight from the store: not from anything the caller saw.
  const record = await world.store.get({ key: JSON.stringify([null, KEY]), now: world.now });
  const committedDigest = record?.state === 'completed' ? record.resultDigest : '';
  const processes: Process[] = [];
  return {
    world,
    committedDigest,
    async restarted() {
      const p = await Process.start(world, { protected: true });
      processes.push(p);
      return p;
    },
    async close() {
      await Promise.all(processes.map((p) => p.close()));
    },
  };
}

function statusOf(result: CallToolResult | undefined): string {
  if (result === undefined) return 'no response';
  return ((result._meta?.[META_KEY] as { status?: string } | undefined)?.status
    ?? (result.structuredContent as { status?: string } | undefined)?.status
    ?? 'unknown');
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
