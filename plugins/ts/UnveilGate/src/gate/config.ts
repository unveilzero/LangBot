/** Reads and checks the plugin settings. A setting that is not usable stops the plugin. */
import type { JsonObject } from '../runtime/connection.js';

export interface GateConfig {
  allowedTools: ReadonlySet<string>;
  blockedPatterns: readonly RegExp[];
  ticketTtlMs: number;
  maxPendingPerSession: number;
}

/** The gate's own tools. A request for one of them would let a ticket run the gate itself. */
export const GATE_TOOL_NAMES = ['request_action', 'run_approved_action'] as const;

function stringList(config: JsonObject, name: string): string[] {
  const value = config[name] ?? [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
    throw new Error(`Setting "${name}" must be a list of non-empty strings`);
  }
  return value.map((item: string) => item.trim());
}

function integerInRange(config: JsonObject, name: string, fallback: number, min: number, max: number): number {
  const value = config[name] ?? fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Setting "${name}" must be a whole number from ${min} to ${max}`);
  }
  return value;
}

export function parseConfig(config: JsonObject): GateConfig {
  const allowedTools = new Set(stringList(config, 'allowed_tools'));
  for (const own of GATE_TOOL_NAMES) {
    if (allowedTools.has(own)) throw new Error(`Setting "allowed_tools" must not contain "${own}"`);
  }
  const blockedPatterns = stringList(config, 'blocked_patterns').map((source) => {
    try {
      return new RegExp(source, 'i');
    } catch (error) {
      throw new Error(`Setting "blocked_patterns" has a pattern that is not valid: ${source} (${String(error)})`);
    }
  });
  return {
    allowedTools,
    blockedPatterns,
    ticketTtlMs: integerInRange(config, 'ticket_ttl_minutes', 15, 1, 1440) * 60_000,
    maxPendingPerSession: integerInRange(config, 'max_pending_per_session', 5, 1, 50),
  };
}
