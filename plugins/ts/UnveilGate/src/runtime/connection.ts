/**
 * Action protocol client for the LangBot Plugin Runtime.
 *
 * Each WebSocket text message is one JSON object. A request carries
 * `seq_id`, `action` and `data`. A response carries the same `seq_id` with
 * `code`, `message` and `data`. A streamed response sends its chunks with
 * `chunk_status: "continue"` and closes with one `chunk_status: "end"`.
 */
import WebSocket from 'ws';

export type JsonObject = Record<string, unknown>;

/** A handler returns one result, or yields chunks for a streamed action. */
export type ActionHandler = (data: JsonObject) => Promise<JsonObject> | AsyncGenerator<JsonObject>;

/** The remote side answered an action with an error code. */
export class ActionError extends Error {
  override readonly name = 'ActionError';
}

/** The connection closed, or a call got no answer in time. */
export class ConnectionError extends Error {
  override readonly name = 'ConnectionError';
}

interface Waiter {
  resolve: (data: JsonObject) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface StreamSender {
  acknowledged: number;
  wake: (() => void) | null;
}

/** Must match STREAM_WINDOW in the Runtime: unacknowledged chunks allowed in flight. */
const STREAM_WINDOW = 8;
const DEFAULT_TIMEOUT_MS = 15_000;

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAsyncGenerator(value: unknown): value is AsyncGenerator<JsonObject> {
  return isJsonObject(value) && Symbol.asyncIterator in value;
}

export class RuntimeConnection {
  private readonly handlers = new Map<string, ActionHandler>();
  private readonly waiters = new Map<number, Waiter>();
  private readonly streams = new Map<number, StreamSender>();
  private nextSeqId = Math.floor(Math.random() * 100_000);
  private readonly closed: Promise<string>;

  private constructor(private readonly socket: WebSocket) {
    this.closed = new Promise((resolve) => {
      socket.once('close', (code, reason) => {
        const text = `connection closed (code ${code}${reason.length > 0 ? `, ${reason.toString()}` : ''})`;
        this.failAll(new ConnectionError(text));
        resolve(text);
      });
    });
    socket.on('message', (raw, isBinary) => {
      if (isBinary) {
        this.report('a binary frame arrived; this client handles JSON text frames only');
        return;
      }
      this.receive(raw.toString());
    });
    this.onAction('__stream_ack', async (data) => this.acknowledgeStream(data));
  }

  /** Open a WebSocket to the Runtime with the given authentication headers. */
  static open(url: string, headers: Record<string, string>): Promise<RuntimeConnection> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, { headers });
      socket.once('open', () => {
        socket.removeAllListeners('error');
        socket.on('error', (error) => console.error(`[connection] socket error: ${error.message}`));
        resolve(new RuntimeConnection(socket));
      });
      socket.once('error', (error) => reject(new ConnectionError(`cannot connect to ${url}: ${error.message}`)));
    });
  }

  /** Register the handler for one inbound action. */
  onAction(action: string, handler: ActionHandler): void {
    this.handlers.set(action, handler);
  }

  /** Send one action and wait for its single response. */
  call(action: string, data: JsonObject, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<JsonObject> {
    const seqId = ++this.nextSeqId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(seqId);
        reject(new ConnectionError(`action ${action} got no answer in ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiters.set(seqId, { resolve, reject, timer });
      this.send({ seq_id: seqId, action, data }).catch((error: Error) => {
        clearTimeout(timer);
        this.waiters.delete(seqId);
        reject(error);
      });
    });
  }

  /** Resolves with the reason when the connection has closed. */
  waitClosed(): Promise<string> {
    return this.closed;
  }

  close(): void {
    this.socket.close();
  }

  private report(problem: string): void {
    console.error(`[connection] ${problem}`);
  }

  private send(message: JsonObject): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.send(JSON.stringify(message), (error) => {
        if (error) reject(new ConnectionError(`send failed: ${error.message}`));
        else resolve();
      });
    });
  }

  private failAll(error: ConnectionError): void {
    for (const waiter of this.waiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.waiters.clear();
    for (const stream of this.streams.values()) stream.wake?.();
    this.streams.clear();
  }

  private receive(text: string): void {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      this.report('a message that is not JSON arrived and was dropped');
      return;
    }
    if (!isJsonObject(message) || typeof message.seq_id !== 'number') {
      this.report('a message with no numeric seq_id arrived and was dropped');
      return;
    }
    if (typeof message.action === 'string') {
      void this.handleRequest(message.seq_id, message.action, message);
    } else if (typeof message.code === 'number') {
      this.handleResponse(message.seq_id, message);
    } else {
      this.report(`message ${message.seq_id} is neither a request nor a response and was dropped`);
    }
  }

  private handleResponse(seqId: number, message: JsonObject): void {
    const waiter = this.waiters.get(seqId);
    if (waiter === undefined) return; // The call already timed out and reported that.
    clearTimeout(waiter.timer);
    this.waiters.delete(seqId);
    if (message.code === 0) {
      waiter.resolve(isJsonObject(message.data) ? message.data : {});
    } else {
      waiter.reject(new ActionError(String(message.message)));
    }
  }

  private async handleRequest(seqId: number, action: string, message: JsonObject): Promise<void> {
    try {
      const handler = this.handlers.get(action);
      if (handler === undefined) throw new Error(`Action ${action} not found`);
      const result = handler(isJsonObject(message.data) ? message.data : {});
      if (isAsyncGenerator(result)) {
        await this.sendStream(seqId, result, message.stream_flow_control === 1);
      } else {
        await this.respond(seqId, 0, 'success', await result, 'continue');
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      console.error(`[connection] action ${action} failed: ${text}`);
      await this.respond(seqId, 1, text, {}, 'continue').catch((sendError: Error) =>
        this.report(`could not report the failure of ${action}: ${sendError.message}`),
      );
    }
  }

  private respond(
    seqId: number,
    code: number,
    text: string,
    data: JsonObject,
    chunkStatus: 'continue' | 'end',
    streamIndex?: number,
  ): Promise<void> {
    const message: JsonObject = { seq_id: seqId, code, message: text, data, chunk_status: chunkStatus };
    if (streamIndex !== undefined) message.stream_index = streamIndex;
    return this.send(message);
  }

  private async sendStream(seqId: number, chunks: AsyncGenerator<JsonObject>, flowControl: boolean): Promise<void> {
    const sender: StreamSender = { acknowledged: 0, wake: null };
    if (flowControl) this.streams.set(seqId, sender);
    let sent = 0;
    try {
      for await (const chunk of chunks) {
        while (flowControl && sent - sender.acknowledged >= STREAM_WINDOW) {
          if (!this.streams.has(seqId)) throw new ConnectionError('connection closed during a stream');
          await new Promise<void>((resolve) => (sender.wake = resolve));
        }
        sent += 1;
        await this.respond(seqId, 0, 'success', chunk, 'continue', flowControl ? sent : undefined);
      }
    } finally {
      this.streams.delete(seqId);
    }
    await this.respond(seqId, 0, 'success', {}, 'end');
  }

  private acknowledgeStream(data: JsonObject): JsonObject {
    const { seq_id: seqId, index } = data;
    if (typeof seqId !== 'number' || typeof index !== 'number') {
      throw new Error('Stream acknowledgement requires integer sequence and index');
    }
    const sender = this.streams.get(seqId);
    if (sender === undefined) return { accepted: false };
    sender.acknowledged = Math.max(sender.acknowledged, index);
    sender.wake?.();
    return { accepted: true };
  }
}
