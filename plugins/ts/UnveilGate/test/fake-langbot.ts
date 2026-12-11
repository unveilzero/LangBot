/**
 * Plays LangBot on the control connection of a real Plugin Runtime: it answers
 * the Runtime's requests for settings, storage and tool calls, and sends
 * LangBot's actions with the context envelope that the Runtime requires.
 */
import WebSocket from 'ws';
import type { JsonObject } from '../src/runtime/connection.js';

export const PLUGIN_ID = 'unveil/UnveilGate';
export const WORKSPACE = { instance_uuid: 'e2e-instance', workspace_uuid: 'e2e-workspace', placement_generation: 1 };
/** The installation that LangBot gives the plugin. Actions for the plugin carry this full binding. */
export const INSTALLATION = {
  ...WORKSPACE,
  installation_uuid: 'e2e-installation',
  runtime_revision: 1,
  artifact_digest: 'a'.repeat(64),
};

interface Pending {
  stream: boolean;
  chunks: JsonObject[];
  resolve: (chunks: JsonObject[]) => void;
  reject: (error: Error) => void;
}

export class FakeLangBot {
  /** Plugin storage as LangBot would keep it: "owner_type/owner/key" to base64 text. */
  readonly storage = new Map<string, string>();
  /** Each tool call that reached LangBot. */
  readonly toolCalls: JsonObject[] = [];
  /** Files the Runtime sent, by transfer key. */
  readonly files = new Map<string, Buffer[]>();
  pluginConfig: JsonObject = {};
  private readonly pending = new Map<number, Pending>();
  private seq = 0;

  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (raw) => this.receive(JSON.parse(raw.toString()) as JsonObject));
  }

  static connect(url: string): Promise<FakeLangBot> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.once('open', () => resolve(new FakeLangBot(socket)));
      socket.once('error', reject);
    });
  }

  close(): void {
    this.socket.close();
  }

  /** Send one action to the Runtime and return its response data. */
  async call(action: string, data: JsonObject, context: JsonObject | null = INSTALLATION): Promise<JsonObject> {
    const [first] = await this.send(action, data, context, false);
    return first ?? {};
  }

  /** Send one streamed action to the Runtime and return the data of each chunk. */
  stream(action: string, data: JsonObject): Promise<JsonObject[]> {
    return this.send(action, data, INSTALLATION, true);
  }

  private send(action: string, data: JsonObject, context: JsonObject | null, stream: boolean): Promise<JsonObject[]> {
    const seqId = (this.seq += 1);
    return new Promise((resolve, reject) => {
      this.pending.set(seqId, { stream, chunks: [], resolve, reject });
      this.socket.send(JSON.stringify({ seq_id: seqId, action, data, ...(context === null ? {} : { context }) }));
    });
  }

  private receive(message: JsonObject): void {
    const seqId = Number(message.seq_id);
    if (typeof message.action === 'string') {
      let reply: JsonObject;
      try {
        reply = { code: 0, message: 'success', data: this.answer(message.action, message.data as JsonObject) };
      } catch (error) {
        reply = { code: 1, message: String(error instanceof Error ? error.message : error), data: {} };
      }
      this.socket.send(JSON.stringify({ seq_id: seqId, chunk_status: 'continue', ...reply }));
      return;
    }
    const entry = this.pending.get(seqId);
    if (entry === undefined) throw new Error(`response for a request that was not sent: ${JSON.stringify(message)}`);
    if (message.code !== 0) {
      this.pending.delete(seqId);
      entry.reject(new Error(String(message.message)));
      return;
    }
    if (message.chunk_status !== 'end') entry.chunks.push(message.data as JsonObject);
    if (!entry.stream || message.chunk_status === 'end') {
      this.pending.delete(seqId);
      entry.resolve(entry.chunks);
    }
  }

  /** What LangBot answers to a request from the Runtime. */
  private answer(action: string, data: JsonObject): JsonObject {
    const storageKey = `${String(data.owner_type)}/${String(data.owner)}/${String(data.key)}`;
    switch (action) {
      case 'initialize_plugin_settings':
        return {};
      case 'get_plugin_settings':
        return {
          enabled: true,
          priority: 0,
          plugin_config: this.pluginConfig,
          install_source: 'debug',
          install_info: {},
          installation_uuid: INSTALLATION.installation_uuid,
        };
      case 'set_binary_storage':
        this.storage.set(storageKey, String(data.value_base64));
        return {};
      case 'get_binary_storage': {
        const value = this.storage.get(storageKey);
        if (value === undefined) throw new Error(`Storage with key ${String(data.key)} not found`);
        return { value_base64: value };
      }
      case 'get_binary_storage_keys': {
        const prefix = `${String(data.owner_type)}/${String(data.owner)}/`;
        const keys = [...this.storage.keys()].filter((key) => key.startsWith(prefix));
        return { keys: keys.map((key) => key.slice(prefix.length)) };
      }
      case 'delete_binary_storage':
        this.storage.delete(storageKey);
        return {};
      case 'call_tool':
        this.toolCalls.push(data);
        if (data.tool_name !== 'send_email') throw new Error(`Failed to execute tool ${String(data.tool_name)}`);
        return { tool_response: { sent_to: (data.tool_parameters as JsonObject).to } };
      case '__file_chunk': {
        const chunks = this.files.get(String(data.file_key)) ?? [];
        chunks[Number(data.chunk_index)] = Buffer.from(String(data.chunk_base64), 'base64');
        this.files.set(String(data.file_key), chunks);
        return {};
      }
      default:
        throw new Error(`the test stand-in for LangBot has no answer for ${action}`);
    }
  }
}
