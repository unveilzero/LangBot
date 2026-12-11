/**
 * The gate keeps one ticket for each action an agent asks for.
 *
 * The order of checks is fixed:
 *   1. Authority: the tool must be on the list of tools that can be requested.
 *   2. Human approval: an admin approves or denies the ticket with a command.
 *   3. Guard: fixed rules check the approved request just before it runs.
 * A ticket runs one time, with the parameters that the admin saw.
 */
import { randomInt } from 'node:crypto';
import type { JsonObject } from '../runtime/connection.js';
import type { HostApi } from '../runtime/host.js';
import type { GateConfig } from './config.js';
import { canonicalJson, checkGuard, MAX_PARAMETER_BYTES } from './guard.js';

export type TicketState = 'pending' | 'approved' | 'denied' | 'running' | 'done' | 'failed' | 'blocked';

export interface Ticket {
  code: string;
  sessionKey: string;
  toolName: string;
  toolParameters: JsonObject;
  reason: string;
  state: TicketState;
  expiresAt: number;
  /** Why the ticket was blocked or why its tool failed. */
  detail: string;
  history: Array<{ at: number; state: TicketState }>;
}

const ADMIN_PRIVILEGE = 2;
const STORAGE_PREFIX = 'ticket:';
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const MAX_REASON_LENGTH = 500;
/** A finished or expired ticket stays readable for this long, then it is deleted. */
const RETENTION_MS = 24 * 60 * 60_000;

export function randomCode(): string {
  return Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
}

/** One chat of one bot. A ticket can be decided and run only in the chat that asked for it. */
export function sessionKey(session: JsonObject): string {
  const { launcher_type: type, launcher_id: id, bot_uuid: bot } = session;
  if (typeof type !== 'string' || (typeof id !== 'string' && typeof id !== 'number') || String(id) === '') {
    throw new Error('The session does not say which chat it belongs to');
  }
  return canonicalJson([typeof bot === 'string' ? bot : '', type, String(id)]);
}

export class Gate {
  /** Tickets whose tool is running now, so two calls at the same moment cannot both run one ticket. */
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly config: GateConfig,
    private readonly api: HostApi,
    private readonly now: () => number = Date.now,
    private readonly newCode: () => string = randomCode,
  ) {}

  /** Tool `request_action`: check authority and open a ticket. Nothing runs. */
  async request(parameters: JsonObject, session: JsonObject): Promise<JsonObject> {
    const { tool_name: toolName, tool_parameters: toolParameters, reason } = parameters;
    if (typeof toolName !== 'string' || toolName === '') return refused('tool_name must be a non-empty string.');
    if (typeof toolParameters !== 'object' || toolParameters === null || Array.isArray(toolParameters)) {
      return refused('tool_parameters must be an object.');
    }
    if (typeof reason !== 'string' || reason.trim() === '' || reason.length > MAX_REASON_LENGTH) {
      return refused(`reason must be 1 to ${MAX_REASON_LENGTH} characters of text.`);
    }
    if (!this.config.allowedTools.has(toolName)) {
      return refused(`The tool "${toolName}" is not on the list of tools that can be requested.`);
    }
    if (Buffer.byteLength(canonicalJson(toolParameters), 'utf8') > MAX_PARAMETER_BYTES) {
      return refused(`tool_parameters must be ${MAX_PARAMETER_BYTES} bytes or less.`);
    }
    const key = sessionKey(session);
    const tickets = await this.sweep();
    const open = tickets.filter((ticket) => ticket.sessionKey === key && this.isOpen(ticket));
    if (open.length >= this.config.maxPendingPerSession) {
      return refused(`This chat already has ${open.length} open requests. Wait for a decision on them first.`);
    }
    let code = this.newCode();
    while (tickets.some((ticket) => ticket.code === code)) code = this.newCode();
    const ticket: Ticket = {
      code,
      sessionKey: key,
      toolName,
      toolParameters: toolParameters as JsonObject,
      reason: reason.trim(),
      state: 'pending',
      expiresAt: this.now() + this.config.ticketTtlMs,
      detail: '',
      history: [{ at: this.now(), state: 'pending' }],
    };
    await this.save(ticket);
    return {
      status: 'pending',
      ticket: code,
      message:
        `Nothing has run. Tell the user that an admin must send the command "gate approve ${code}" ` +
        `(or "gate deny ${code}"). After the approval, call run_approved_action with ticket "${code}".`,
    };
  }

  /** Tool `run_approved_action`: run an approved ticket one time, after the guard check. */
  async run(parameters: JsonObject, session: JsonObject, queryId: unknown): Promise<JsonObject> {
    const key = sessionKey(session);
    const code = normalizeCode(parameters.ticket);
    if (code === null) return NOT_FOUND;
    // The lock is taken before the ticket is read, so a second call cannot act on an old copy.
    if (this.inFlight.has(code)) return { status: 'running', message: 'This ticket is running now.' };
    this.inFlight.add(code);
    try {
      const ticket = await this.find(code, key);
      if (ticket === null) return NOT_FOUND;
      if (ticket.state !== 'approved') return this.describeUnrunnable(ticket);
      if (this.now() > ticket.expiresAt) {
        return { status: 'expired', message: 'The approval expired. Send a new request.' };
      }
      const stop = this.config.allowedTools.has(ticket.toolName)
        ? checkGuard(ticket.toolName, ticket.toolParameters, this.config.blockedPatterns)
        : 'the tool is no longer on the list of tools that can be requested';
      if (stop !== null) {
        await this.move(ticket, 'blocked', stop);
        return { status: 'blocked', message: `The guard stopped this action: ${stop}. It did not run.` };
      }
      // The ticket is marked as used before the tool starts, so a crash cannot make it run twice.
      await this.move(ticket, 'running', '');
      let result: unknown;
      try {
        result = await this.api.callTool(ticket.toolName, ticket.toolParameters, session, queryId);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        await this.move(ticket, 'failed', text);
        return { status: 'failed', message: `The tool reported a failure: ${text}` };
      }
      await this.move(ticket, 'done', '');
      return { status: 'done', result: result ?? null };
    } finally {
      this.inFlight.delete(code);
    }
  }

  /** Command `gate`. LangBot sets `privilege`; a chat message cannot change it. */
  async *command(params: string[], privilege: number, session: JsonObject): AsyncGenerator<string> {
    const [verb, code] = params;
    const key = sessionKey(session);
    if (verb === 'list' && params.length === 1) {
      const tickets = (await this.sweep()).filter((ticket) => ticket.sessionKey === key);
      yield tickets.length === 0
        ? 'This chat has no action requests.'
        : tickets.map((ticket) => `${ticket.code}  ${this.stateOf(ticket)}  ${ticket.toolName}`).join('\n');
      return;
    }
    if ((verb !== 'show' && verb !== 'approve' && verb !== 'deny') || params.length !== 2) {
      yield 'Usage: gate list | gate show CODE | gate approve CODE | gate deny CODE';
      return;
    }
    if (privilege !== ADMIN_PRIVILEGE) {
      yield 'Only an admin can show, approve or deny an action request.';
      return;
    }
    const normalized = normalizeCode(code);
    if (normalized === null) {
      yield String(NOT_FOUND.message);
      return;
    }
    // The same lock as `run`, so a decision and a run of one ticket cannot overlap.
    if (this.inFlight.has(normalized)) {
      yield `Ticket ${normalized} is in use at this moment. Send the command again.`;
      return;
    }
    this.inFlight.add(normalized);
    let reply: string;
    try {
      reply = await this.decide(verb, normalized, key);
    } finally {
      this.inFlight.delete(normalized);
    }
    yield reply;
  }

  private async decide(verb: 'show' | 'approve' | 'deny', code: string, key: string): Promise<string> {
    const ticket = await this.find(code, key);
    if (ticket === null) return String(NOT_FOUND.message);
    const state = this.stateOf(ticket);
    if (verb === 'show') return describe(ticket, state);
    if (state !== 'pending') {
      return `Ticket ${ticket.code} is ${state}. Only a pending ticket can be approved or denied.`;
    }
    if (verb === 'deny') {
      await this.move(ticket, 'denied', '');
      return `Denied. Ticket ${ticket.code} will not run.`;
    }
    ticket.expiresAt = this.now() + this.config.ticketTtlMs;
    await this.move(ticket, 'approved', '');
    return `Approved. The agent can now run this one time:\n${describe(ticket, 'approved')}`;
  }

  private isOpen(ticket: Ticket): boolean {
    return (ticket.state === 'pending' || ticket.state === 'approved') && this.now() <= ticket.expiresAt;
  }

  private stateOf(ticket: Ticket): TicketState | 'expired' {
    const waiting = ticket.state === 'pending' || ticket.state === 'approved';
    return waiting && this.now() > ticket.expiresAt ? 'expired' : ticket.state;
  }

  private describeUnrunnable(ticket: Ticket): JsonObject {
    const state = this.stateOf(ticket);
    const messages: Record<TicketState | 'expired', string> = {
      pending: `An admin has not approved this ticket yet. Ask the user for "gate approve ${ticket.code}" and wait.`,
      approved: 'The ticket is approved.',
      expired: 'The ticket expired before it was approved. Send a new request.',
      denied: 'An admin denied this ticket. Do not send the same request again unless the user asks.',
      running: 'This ticket was used. A ticket runs one time only.',
      done: 'This ticket was used. A ticket runs one time only.',
      failed: 'This ticket was used and its tool failed. Send a new request if the action is still needed.',
      blocked: `The guard stopped this ticket: ${ticket.detail}.`,
    };
    const used = state === 'running' || state === 'done' || state === 'failed';
    return { status: used ? 'used' : state, message: messages[state] };
  }

  private async find(code: string, key: string): Promise<Ticket | null> {
    const raw = await this.api.storage.get(STORAGE_PREFIX + code);
    if (raw === null) return null;
    const ticket = JSON.parse(raw) as Ticket;
    // A ticket of another chat gets the same answer as a ticket that does not exist.
    return ticket.sessionKey === key ? ticket : null;
  }

  private async move(ticket: Ticket, state: TicketState, detail: string): Promise<void> {
    ticket.state = state;
    ticket.detail = detail;
    ticket.history.push({ at: this.now(), state });
    await this.save(ticket);
  }

  private save(ticket: Ticket): Promise<void> {
    return this.api.storage.set(STORAGE_PREFIX + ticket.code, JSON.stringify(ticket));
  }

  /** Load every ticket and delete the ones that are past their retention time. */
  private async sweep(): Promise<Ticket[]> {
    const kept: Ticket[] = [];
    for (const storageKey of await this.api.storage.keys()) {
      if (!storageKey.startsWith(STORAGE_PREFIX)) continue;
      const raw = await this.api.storage.get(storageKey);
      if (raw === null) continue; // Deleted by another call since the key list was read.
      const ticket = JSON.parse(raw) as Ticket;
      if (this.now() > ticket.expiresAt + RETENTION_MS) await this.api.storage.delete(storageKey);
      else kept.push(ticket);
    }
    return kept;
  }
}

const NOT_FOUND: JsonObject = { status: 'not_found', message: 'This chat has no ticket with that code.' };
const CODE_PATTERN = new RegExp(`^[${CODE_ALPHABET}]{${CODE_LENGTH}}$`);

/** The code in the form it is stored in, or null when the text cannot be a ticket code. */
function normalizeCode(code: unknown): string | null {
  if (typeof code !== 'string') return null;
  const normalized = code.trim().toUpperCase();
  return CODE_PATTERN.test(normalized) ? normalized : null;
}

function refused(message: string): JsonObject {
  return { status: 'refused', message: `${message} Nothing was requested and nothing ran.` };
}

function describe(ticket: Ticket, state: string): string {
  return [
    `Ticket ${ticket.code} (${state})`,
    `Tool: ${ticket.toolName}`,
    `Parameters: ${canonicalJson(ticket.toolParameters, 2)}`,
    `Reason given by the agent: ${ticket.reason}`,
  ].join('\n');
}
