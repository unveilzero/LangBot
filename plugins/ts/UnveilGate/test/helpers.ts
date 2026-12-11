/** Test doubles: storage in memory, a recorded tool caller and a clock that tests move. */
import { parseConfig } from '../src/gate/config.js';
import { Gate } from '../src/gate/gate.js';
import type { JsonObject } from '../src/runtime/connection.js';
import type { HostApi } from '../src/runtime/host.js';

export const CHAT: JsonObject = { launcher_type: 'person', launcher_id: 'user-1', bot_uuid: 'bot-1' };
export const OTHER_CHAT: JsonObject = { launcher_type: 'person', launcher_id: 'user-2', bot_uuid: 'bot-1' };
export const ADMIN = 2;
export const USER = 1;
export const MINUTE = 60_000;

export interface Fixture {
  gate: Gate;
  store: Map<string, string>;
  toolCalls: Array<{ toolName: string; parameters: JsonObject }>;
  clock: { now: number };
  /** Set to make the next tool call fail with this message. */
  toolFailure: { message: string | null };
  /** Set to hold back each storage read until the returned promise resolves. */
  readGate: { wait: (() => Promise<void>) | null };
  /** Set to make each storage write fail with this message. */
  writeFailure: { message: string | null };
  /** Run the gate command and return all reply text. */
  command(params: string[], privilege: number, session?: JsonObject): Promise<string>;
  /** Open a ticket for `send_email` and return its code. */
  open(parameters?: JsonObject, session?: JsonObject): Promise<string>;
}

export function fixture(
  config: JsonObject = { allowed_tools: ['send_email'] },
  codes?: string[],
  store: Map<string, string> = new Map(),
): Fixture {
  const toolCalls: Fixture['toolCalls'] = [];
  const clock = { now: 1_000_000 };
  const toolFailure: Fixture['toolFailure'] = { message: null };
  const writeFailure: Fixture['writeFailure'] = { message: null };
  const readGate: Fixture['readGate'] = { wait: null };
  const api: HostApi = {
    storage: {
      get: async (key) => {
        const value = store.get(key) ?? null;
        if (readGate.wait !== null) await readGate.wait();
        return value;
      },
      set: async (key, value) => {
        if (writeFailure.message !== null) throw new Error(writeFailure.message);
        store.set(key, value);
      },
      delete: async (key) => void store.delete(key),
      keys: async () => [...store.keys()],
    },
    callTool: async (toolName, parameters) => {
      toolCalls.push({ toolName, parameters });
      if (toolFailure.message !== null) throw new Error(toolFailure.message);
      return { sent: true };
    },
  };
  const nextCode = codes === undefined ? undefined : () => codes.shift() ?? 'ZZZZZZ';
  const gate = new Gate(parseConfig(config), api, () => clock.now, nextCode);
  return {
    gate,
    store,
    toolCalls,
    clock,
    toolFailure,
    writeFailure,
    readGate,
    async command(params, privilege, session = CHAT) {
      const replies: string[] = [];
      for await (const text of gate.command(params, privilege, session)) replies.push(text);
      return replies.join('\n');
    },
    async open(parameters = { to: 'team@example.com' }, session = CHAT) {
      const reply = await gate.request(
        { tool_name: 'send_email', tool_parameters: parameters, reason: 'The user asked for it.' },
        session,
      );
      if (typeof reply.ticket !== 'string') throw new Error(`no ticket: ${JSON.stringify(reply)}`);
      return reply.ticket;
    },
  };
}
