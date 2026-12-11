/**
 * End-to-end test against the real LangBot Plugin Runtime.
 *
 * The test starts `lbp rt` from this repository's SDK, connects to its control
 * port in the place of LangBot, starts the built plugin as its own process,
 * and drives the plugin through the Runtime: every tool call, command and
 * storage call crosses both real WebSocket connections.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { JsonObject } from '../src/runtime/connection.js';
import { FakeLangBot, PLUGIN_ID, WORKSPACE } from './fake-langbot.js';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SDK_ROOT = path.resolve(PLUGIN_ROOT, '..', '..', '..', 'sdk');
const CHAT = { launcher_type: 'person', launcher_id: 'user-1', sender_id: 'user-1', bot_uuid: 'bot-1' };
const OTHER_CHAT = { ...CHAT, launcher_id: 'user-2', sender_id: 'user-2' };
const ADMIN = 2;
const USER = 1;

/** Call one of the plugin's tools the way LangBot does for an agent. */
async function tool(toolName: string, toolParameters: JsonObject, session: JsonObject = CHAT): Promise<JsonObject> {
  const reply = await host.call('call_tool', {
    tool_name: toolName,
    tool_parameters: toolParameters,
    session,
    query_id: 'query-1',
    include_plugins: [PLUGIN_ID],
  });
  return reply.tool_response as JsonObject;
}

/** Send the gate command the way LangBot does for a chat message, and return the reply text. */
async function gate(params: string[], privilege: number, session: JsonObject = CHAT): Promise<string> {
  const chunks = await host.stream('execute_command', {
    command_context: {
      query_id: 1,
      session,
      command_text: ['gate', ...params].join(' '),
      full_command_text: ['!gate', ...params].join(' '),
      command: 'gate',
      crt_command: 'gate',
      params: ['gate', ...params],
      crt_params: params,
      privilege,
    },
    include_plugins: [PLUGIN_ID],
  });
  return chunks.map((chunk) => String(chunk.text)).join('\n');
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (typeof address === 'object' && address !== null ? resolve(address.port) : reject(new Error('no port'))));
    });
  });
}

async function until<T>(what: string, probe: () => Promise<T | null>, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== null) return value;
    } catch (error) {
      lastError = String(error);
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}${lastError === '' ? '' : ` (last error: ${lastError})`}`);
}

let runtime: ChildProcess;
let plugin: ChildProcess;
let host: FakeLangBot;
let workDir: string;
let debugUrl: string;
let debugKey: string;
const pluginLog: string[] = [];

function startPlugin(): ChildProcess {
  const child = spawn(process.execPath, [path.join(PLUGIN_ROOT, 'dist', 'src', 'main.js')], {
    env: { ...process.env, DEBUG_RUNTIME_WS_URL: debugUrl, PLUGIN_DEBUG_KEY: debugKey },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr?.on('data', (chunk: Buffer) => pluginLog.push(chunk.toString()));
  return child;
}

async function pluginListed(): Promise<JsonObject | null> {
  const { plugins } = await host.call('list_plugins', {});
  const found = (plugins as JsonObject[]).find((entry) => {
    const metadata = ((entry.manifest as JsonObject).manifest as JsonObject).metadata as JsonObject;
    return `${String(metadata.author)}/${String(metadata.name)}` === PLUGIN_ID;
  });
  return found !== undefined && found.status === 'initialized' ? found : null;
}

before(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), 'unveil-gate-e2e-'));
  const controlPort = await freePort();
  const debugPort = await freePort();
  debugUrl = `ws://127.0.0.1:${debugPort}/debug/ws`;
  runtime = spawn(
    'uv',
    ['run', '--project', SDK_ROOT, 'lbp', 'rt', '--debug-only', '--skip-deps-check',
      '--ws-control-port', String(controlPort), '--ws-debug-port', String(debugPort)],
    { cwd: workDir, env: { ...process.env, LANGBOT_PLUGIN_FILE_STORAGE_DIR: path.join(workDir, 'files') }, stdio: 'ignore' },
  );
  host = await until('the Runtime control port', async () =>
    FakeLangBot.connect(`ws://127.0.0.1:${controlPort}/control/ws`).catch(() => null),
  );
  host.pluginConfig = { allowed_tools: ['send_email'], blocked_patterns: ['@blocked\\.example'] };
  await host.call(
    'set_runtime_config',
    {
      runtime_identity: { instance_uuid: WORKSPACE.instance_uuid, runtime_id: 'e2e-runtime' },
      worker_policy: { max_cpus: 1, max_memory_mb: 512, max_pids: 128, max_open_files: 256, max_file_size_mb: 64 },
      runtime_profile: 'oss_dev',
    },
    null,
  );
  debugKey = String((await host.call('get_debug_info', {}, WORKSPACE)).plugin_debug_key);
  plugin = startPlugin();
  await until('the plugin to register and initialize', pluginListed);
});

after(() => {
  plugin?.kill();
  host?.close();
  runtime?.kill();
  rmSync(workDir, { recursive: true, force: true });
});

test('the Runtime lists the plugin, its two tools and its command', async () => {
  const { tools } = await host.call('list_tools', { include_plugins: [PLUGIN_ID] });
  const toolNames = (tools as JsonObject[]).map((tool) => ((tool.manifest as JsonObject).metadata as JsonObject).name);
  assert.deepEqual(toolNames.sort(), ['request_action', 'run_approved_action']);
  const { commands } = await host.call('list_commands', { include_plugins: [PLUGIN_ID] });
  assert.match(JSON.stringify(commands), /"name":"gate"/);
});

test('request, admin approval, guard and one run, all through the Runtime', async () => {
  const request = await tool('request_action', {
    tool_name: 'send_email',
    tool_parameters: { to: 'team@example.com' },
    reason: 'The user asked for a report.',
  });
  assert.equal(request.status, 'pending', JSON.stringify(request));
  const code = String(request.ticket);
  assert.equal(host.toolCalls.length, 0);
  assert.equal([...host.storage.keys()].some((key) => key === `plugin/${PLUGIN_ID}/ticket:${code}`), true);

  assert.equal((await tool('run_approved_action', { ticket: code })).status, 'pending');
  assert.match(await gate(['approve', code], USER), /Only an admin/);
  assert.equal((await tool('run_approved_action', { ticket: code })).status, 'pending');
  assert.match(await gate(['approve', code], ADMIN, OTHER_CHAT), /no ticket with that code/);
  assert.equal((await tool('run_approved_action', { ticket: code }, OTHER_CHAT)).status, 'not_found');
  assert.equal(host.toolCalls.length, 0);

  assert.match(await gate(['list'], USER), new RegExp(`${code}  pending  send_email`));
  assert.match(await gate(['show', code], ADMIN), /team@example\.com/);
  assert.match(await gate(['approve', code], ADMIN), /^Approved\./);

  const run = await tool('run_approved_action', { ticket: code });
  assert.deepEqual(run, { status: 'done', result: { sent_to: 'team@example.com' } });
  assert.equal(host.toolCalls.length, 1);
  assert.equal(host.toolCalls[0]?.tool_name, 'send_email');
  assert.deepEqual(host.toolCalls[0]?.tool_parameters, { to: 'team@example.com' });
  assert.equal(host.toolCalls[0]?.caller_plugin_identity, PLUGIN_ID);

  assert.equal((await tool('run_approved_action', { ticket: code })).status, 'used');
  assert.equal(host.toolCalls.length, 1);
});

test('a tool that is not on the list is refused through the Runtime', async () => {
  const callsBefore = host.toolCalls.length;
  const reply = await tool('request_action', { tool_name: 'run_shell', tool_parameters: { cmd: 'ls' }, reason: 'test' });
  assert.equal(reply.status, 'refused');
  assert.equal(host.toolCalls.length, callsBefore);
});

test('the guard stops an approved request through the Runtime', async () => {
  const callsBefore = host.toolCalls.length;
  const request = await tool('request_action', {
    tool_name: 'send_email',
    tool_parameters: { to: 'someone@blocked.example' },
    reason: 'test',
  });
  const code = String(request.ticket);
  assert.match(await gate(['approve', code], ADMIN), /^Approved\./);
  assert.equal((await tool('run_approved_action', { ticket: code })).status, 'blocked');
  assert.equal(host.toolCalls.length, callsBefore);
});

test('a denied request does not run', async () => {
  const callsBefore = host.toolCalls.length;
  const request = await tool('request_action', { tool_name: 'send_email', tool_parameters: { to: 'a@example.com' }, reason: 'test' });
  const code = String(request.ticket);
  assert.match(await gate(['deny', code], ADMIN), /^Denied\./);
  assert.equal((await tool('run_approved_action', { ticket: code })).status, 'denied');
  assert.equal(host.toolCalls.length, callsBefore);
});

test('an approved ticket is still there after the plugin process starts again', async () => {
  const callsBefore = host.toolCalls.length;
  const request = await tool('request_action', { tool_name: 'send_email', tool_parameters: { to: 'b@example.com' }, reason: 'test' });
  const code = String(request.ticket);
  await gate(['approve', code], ADMIN);

  plugin.kill();
  await until('the Runtime to drop the stopped plugin', async () => ((await pluginListed()) === null ? true : null));
  plugin = startPlugin();
  await until('the plugin to register again', pluginListed);

  assert.deepEqual(await tool('run_approved_action', { ticket: code }), { status: 'done', result: { sent_to: 'b@example.com' } });
  assert.equal(host.toolCalls.length, callsBefore + 1);
});

test('the plugin README reaches LangBot through the Runtime file transfer', async () => {
  const reply = await host.call('get_plugin_readme', { plugin_author: 'unveil', plugin_name: 'UnveilGate', language: 'en' });
  const chunks = host.files.get(String(reply.readme_file_key));
  assert.ok(chunks !== undefined, 'the Runtime sent no file for the README');
  assert.equal(Buffer.concat(chunks).toString('utf8'), readFileSync(path.join(PLUGIN_ROOT, 'README.md'), 'utf8'));
});

test('settings that are not usable stop the plugin from serving', async () => {
  host.pluginConfig = { allowed_tools: 'send_email' };
  plugin.kill();
  await until('the Runtime to drop the stopped plugin', async () => ((await pluginListed()) === null ? true : null));
  plugin = startPlugin();
  await until('the plugin to report the settings error', async () =>
    pluginLog.join('').includes('Setting "allowed_tools" must be a list') ? true : null,
  );
  assert.equal(await pluginListed(), null);
});
