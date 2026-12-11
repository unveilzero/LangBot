/**
 * Runs one plugin against the LangBot Plugin Runtime: registers the manifest,
 * answers the Runtime's actions, and gives the plugin its host API.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isJsonObject, RuntimeConnection, type JsonObject } from './connection.js';
import { loadPlugin, type PluginDescriptor } from './manifest.js';

const DEBUG_KEY_HEADER = 'X-LangBot-Plugin-Debug-Key';
/** Must not exceed FILE_CHUNK_LENGTH in the Runtime. */
const FILE_CHUNK_BYTES = 16 * 1024;
/** A tool that the gate runs can take long; the Runtime forwards such calls for up to 180 s. */
const TOOL_CALL_TIMEOUT_MS = 180_000;

/** Key-value storage that LangBot keeps for this plugin in its database. */
export interface PluginStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

/** What the plugin can ask LangBot to do. */
export interface HostApi {
  storage: PluginStorage;
  callTool(toolName: string, parameters: JsonObject, session: JsonObject, queryId: unknown): Promise<unknown>;
}

export interface ToolCall {
  parameters: JsonObject;
  session: JsonObject;
  /** LangBot's id of the chat turn. It is passed back unchanged when the plugin calls a tool. */
  queryId: unknown;
}

export interface CommandCall {
  /** The words after the command name. */
  params: string[];
  /** 1 is a normal user and 2 is an admin. LangBot sets this value, not the sender. */
  privilege: number;
  session: JsonObject;
}

export interface PluginDefinition {
  /** Called each time LangBot sends the plugin settings. It must throw if the settings are not usable. */
  initialize(config: JsonObject, api: HostApi): void;
  tools: Record<string, (call: ToolCall) => Promise<JsonObject>>;
  commands: Record<string, (call: CommandCall) => AsyncGenerator<string>>;
}

function assertHandlersMatch(plugin: PluginDescriptor, definition: PluginDefinition): void {
  const pairs: Array<[string, string[]]> = [
    ['Tool', Object.keys(definition.tools)],
    ['Command', Object.keys(definition.commands)],
  ];
  for (const [kind, implemented] of pairs) {
    const declared = plugin.components.filter((component) => component.kind === kind).map((c) => c.name);
    const missing = declared.filter((name) => !implemented.includes(name));
    const extra = implemented.filter((name) => !declared.includes(name));
    if (missing.length > 0 || extra.length > 0) {
      throw new Error(
        `${kind} manifests and handlers do not match (no handler: [${missing}], no manifest: [${extra}])`,
      );
    }
  }
  const unsupported = plugin.components.filter((c) => c.kind !== 'Tool' && c.kind !== 'Command');
  if (unsupported.length > 0) {
    throw new Error(`this host runs Tool and Command components only, not ${unsupported[0]?.kind}`);
  }
}

function createHostApi(connection: RuntimeConnection): HostApi {
  const storage: PluginStorage = {
    async keys() {
      const { keys } = await connection.call('get_plugin_storage_keys', {});
      if (!Array.isArray(keys)) throw new Error('get_plugin_storage_keys returned no key list');
      return keys.map(String);
    },
    async get(key) {
      // The host reports a missing key as an action error, so look before reading.
      if (!(await storage.keys()).includes(key)) return null;
      const { value_base64: value } = await connection.call('get_plugin_storage', { key });
      if (typeof value !== 'string') throw new Error(`get_plugin_storage returned no value for ${key}`);
      return Buffer.from(value, 'base64').toString('utf8');
    },
    async set(key, value) {
      await connection.call('set_plugin_storage', { key, value_base64: Buffer.from(value, 'utf8').toString('base64') });
    },
    async delete(key) {
      await connection.call('delete_plugin_storage', { key });
    },
  };
  return {
    storage,
    async callTool(toolName, parameters, session, queryId) {
      const result = await connection.call(
        'call_tool',
        { tool_name: toolName, tool_parameters: parameters, session, query_id: queryId },
        TOOL_CALL_TIMEOUT_MS,
      );
      return result.tool_response;
    },
  };
}

/** Send a file to the Runtime in base64 chunks and return its transfer key. */
async function sendFile(connection: RuntimeConnection, bytes: Buffer, extension: string): Promise<string> {
  const fileKey = `ft1_${randomBytes(32).toString('hex')}${extension === '' ? '' : `.${extension}`}`;
  const chunkAmount = Math.max(1, Math.ceil(bytes.length / FILE_CHUNK_BYTES));
  for (let index = 0; index < chunkAmount; index += 1) {
    const chunk = bytes.subarray(index * FILE_CHUNK_BYTES, (index + 1) * FILE_CHUNK_BYTES);
    await connection.call('__file_chunk', {
      file_key: fileKey,
      file_length: bytes.length,
      chunk_index: index,
      chunk_amount: chunkAmount,
      chunk_size: chunk.length,
      chunk_base64: chunk.toString('base64'),
    });
  }
  return fileKey;
}

function requireObject(value: unknown, name: string): JsonObject {
  if (!isJsonObject(value)) throw new Error(`${name} must be an object`);
  return value;
}

/**
 * Connect, register and serve until the connection closes.
 * Resolves with the reason for the close. Rejects if connecting or registering fails.
 */
export async function servePlugin(
  root: string,
  definition: PluginDefinition,
  url: string,
  debugKey: string,
): Promise<string> {
  const plugin = loadPlugin(root);
  assertHandlersMatch(plugin, definition);

  const connection = await RuntimeConnection.open(url, { [DEBUG_KEY_HEADER]: debugKey });
  const api = createHostApi(connection);
  const container: JsonObject = {
    debug: true,
    install_source: 'local',
    install_info: {},
    manifest: plugin.wire,
    plugin_instance: null,
    enabled: true,
    priority: 0,
    plugin_config: {},
    status: 'mounted',
    components: plugin.components.map((component) => ({
      manifest: component.wire,
      component_instance: null,
      component_config: {},
    })),
    handler_keys: [],
  };
  let initialized = false;
  const requireInitialized = (): void => {
    if (!initialized) throw new Error('Plugin is not initialized');
  };

  connection.onAction('__ping', async () => ({ alive: true }));
  connection.onAction('get_plugin_container', async () => container);
  connection.onAction('initialize_plugin', async (data) => {
    const settings = requireObject(data.plugin_settings, 'plugin_settings');
    const config = requireObject(settings.plugin_config, 'plugin_config');
    initialized = false;
    definition.initialize(config, api);
    Object.assign(container, {
      enabled: settings.enabled,
      priority: settings.priority,
      plugin_config: config,
      status: 'initialized',
    });
    initialized = true;
    console.error(`[host] ${plugin.author}/${plugin.name} initialized`);
    return {};
  });
  connection.onAction('call_tool', async (data) => {
    requireInitialized();
    const handler = definition.tools[String(data.tool_name)];
    if (handler === undefined) throw new Error(`Tool ${String(data.tool_name)} not found`);
    const toolResponse = await handler({
      parameters: requireObject(data.tool_parameters, 'tool_parameters'),
      session: requireObject(data.session, 'session'),
      queryId: data.query_id,
    });
    return { tool_response: toolResponse };
  });
  connection.onAction('execute_command', async function* (data) {
    requireInitialized();
    const context = requireObject(data.command_context, 'command_context');
    const handler = definition.commands[String(context.command)];
    if (handler === undefined) throw new Error(`Command ${String(context.command)} not found`);
    if (!Array.isArray(context.crt_params)) throw new Error('command_context.crt_params must be a list');
    const replies = handler({
      // LangBot splits the text at each space, so two spaces in a row give an empty word.
      params: context.crt_params.map(String).filter((word) => word !== ''),
      privilege: Number(context.privilege),
      session: requireObject(context.session, 'session'),
    });
    for await (const text of replies) yield { command_response: { text } };
  });
  connection.onAction('plugin_diagnostic', async (data) => {
    console.error(`[host] diagnostic from LangBot: [${String(data.code)}] ${String(data.message)}`);
    return {};
  });
  connection.onAction('get_plugin_icon', async () => ({ plugin_icon_file_key: '', mime_type: '' }));
  connection.onAction('get_plugin_readme', async () => {
    const readmePath = path.join(root, 'README.md');
    if (!existsSync(readmePath)) throw new Error('README.md is not in the plugin directory');
    const fileKey = await sendFile(connection, readFileSync(readmePath), 'md');
    return { plugin_readme_file_key: fileKey, mime_type: 'text/markdown' };
  });
  connection.onAction('shutdown', async () => {
    console.error('[host] the Runtime asked this plugin to shut down the connection');
    setImmediate(() => connection.close());
    return {};
  });

  try {
    await connection.call('register_plugin', {
      plugin_container: container,
      prod_mode: false,
      log_trace: false,
      plugin_debug_key: debugKey,
      registration_capability: '',
    });
  } catch (error) {
    connection.close();
    throw error;
  }
  console.error(`[host] ${plugin.author}/${plugin.name} registered at ${url}`);
  return connection.waitClosed();
}
