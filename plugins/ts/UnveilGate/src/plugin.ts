/** Binds the gate to the plugin's tools and command. */
import { parseConfig } from './gate/config.js';
import { Gate } from './gate/gate.js';
import type { PluginDefinition } from './runtime/host.js';

export function createPlugin(): PluginDefinition {
  let gate: Gate | null = null;
  const requireGate = (): Gate => {
    if (gate === null) throw new Error('The gate has no settings yet');
    return gate;
  };
  return {
    initialize(config, api) {
      gate = null;
      const parsed = parseConfig(config);
      gate = new Gate(parsed, api);
      console.error(
        `[gate] settings: ${parsed.allowedTools.size} tools can be requested, ` +
          `${parsed.blockedPatterns.length} guard patterns, requests live ${parsed.ticketTtlMs / 60_000} min`,
      );
    },
    tools: {
      request_action: (call) => requireGate().request(call.parameters, call.session),
      run_approved_action: (call) => requireGate().run(call.parameters, call.session, call.queryId),
    },
    commands: {
      gate: (call) => requireGate().command(call.params, call.privilege, call.session),
    },
  };
}
