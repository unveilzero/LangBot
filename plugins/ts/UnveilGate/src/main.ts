/** Starts UnveilGate and keeps it connected to the LangBot Plugin Runtime. */
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createPlugin } from './plugin.js';
import { servePlugin } from './runtime/host.js';

const RECONNECT_DELAY_MS = 3_000;
/** The package root: this file is built to dist/src/main.js. */
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (value === undefined || value === '') {
    console.error(`${name} is not set. See .env.example.`);
    process.exit(2);
  }
  return value;
}

const url = requireEnv('DEBUG_RUNTIME_WS_URL');
const debugKey = requireEnv('PLUGIN_DEBUG_KEY');

for (;;) {
  try {
    const reason = await servePlugin(PLUGIN_ROOT, createPlugin(), url, debugKey);
    console.error(`[main] ${reason}`);
  } catch (error) {
    console.error(`[main] ${error instanceof Error ? error.message : String(error)}`);
  }
  console.error(`[main] connecting again in ${RECONNECT_DELAY_MS / 1000} s`);
  await sleep(RECONNECT_DELAY_MS);
}
