import type { Readable, Writable } from 'node:stream';

export interface ChromeSession {
  send(text: string): void;
  close(): void;
}

type Message = Record<string, unknown>;
type Discovery = 'Browser.getVersion' | 'Target.getTargets';

export interface ChromeTransport {
  query(method: Discovery): Promise<Message>;
  connect(onMessage: (text: string) => void, onClose: () => void, targetId?: string): Promise<ChromeSession>;
}

interface Client {
  root: string;
  message(text: string): void;
  ended(): void;
}

function record(value: unknown): value is Message {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// CDP over a pipe uses UTF-8 JSON, terminated by a NUL. Large screenshots and tracing replies can span many reads.
export const MAX_CDP_MESSAGE_BYTES = 100 * 1024 * 1024;
const CALL_TIMEOUT_MS = 5000;

export class ChromePipe implements ChromeTransport {
  // Undefined while discarding an oversized frame through its terminating NUL.
  private parts: Buffer[] | undefined = [];
  private received = 0;
  private sequence = 0;
  private failure: Error | undefined;
  private readonly owners = new Map<string, Client>();
  private readonly lateAttachments = new Set<number>();
  private readonly calls = new Map<
    number,
    { method: string; resolve(result: Message): void; reject(error: Error): void }
  >();

  constructor(
    private readonly reader: Readable,
    private readonly writer: Writable,
    private readonly onEnd: () => void,
  ) {
    const failed = (): void => {
      this.close();
    };
    reader.on('data', (chunk: Buffer) => {
      this.read(chunk);
    });
    reader.on('error', failed);
    reader.once('end', failed);
    reader.once('close', failed);
    writer.on('error', failed);
    writer.once('close', failed);
  }

  close(error = new Error('Chrome closed its debugging pipe.')): void {
    if (this.failure !== undefined) return;
    this.failure = error;
    this.reader.destroy();
    this.writer.destroy();
    this.parts = [];
    for (const call of this.calls.values()) call.reject(error);
    this.calls.clear();
    this.lateAttachments.clear();
    this.disconnectClients(false);
    this.onEnd();
  }

  private disconnectClients(detach: boolean): void {
    const clients = new Set(this.owners.values());
    this.owners.clear();
    for (const client of clients) {
      if (detach) this.detach(client.root);
      client.ended();
    }
  }

  query(method: Discovery, timeoutMs = CALL_TIMEOUT_MS): Promise<Message> {
    return this.call(method, {}, timeoutMs);
  }

  async connect(onMessage: (text: string) => void, onClose: () => void, targetId?: string): Promise<ChromeSession> {
    const { sessionId } = await (targetId === undefined
      ? this.call('Target.attachToBrowserTarget', {})
      : this.call('Target.attachToTarget', { targetId, flatten: true }));
    if (this.failure !== undefined) throw this.failure;
    if (typeof sessionId !== 'string') throw new Error('Chrome did not return a debugging session.');
    const client = { root: sessionId, message: onMessage, ended: onClose };
    this.owners.set(sessionId, client);
    return {
      send: (text) => {
        if (this.owners.get(sessionId) !== client) throw new Error('The Chrome session is closed.');
        if (Buffer.byteLength(text) > MAX_CDP_MESSAGE_BYTES) throw new Error('Chrome message is too large.');
        const request: unknown = JSON.parse(text);
        if (!record(request) || !Number.isInteger(request.id) || typeof request.method !== 'string') {
          throw new Error('Invalid Chrome command.');
        }
        const target = request.sessionId ?? sessionId;
        if (typeof target !== 'string' || this.owners.get(target) !== client) {
          client.message(
            JSON.stringify({
              id: request.id,
              sessionId: target,
              error: { code: -32001, message: 'Session not found.' },
            }),
          );
          return;
        }
        this.write({ ...request, sessionId: target });
      },
      close: () => {
        if (this.owners.get(sessionId) !== client) return;
        this.forget(client);
        // Detaching this root also detaches its child sessions and unwinds Chrome's auto-attach state.
        this.detach(sessionId);
      },
    };
  }

  private detach(sessionId: string): void {
    // Chrome may already have detached a closing target. Other clients retain their sessions.
    void this.call('Target.detachFromTarget', { sessionId }).catch(() => undefined);
  }

  private forget(client: Client): void {
    for (const [id, owner] of this.owners) if (owner === client) this.owners.delete(id);
  }

  private call(method: string, params: Message, timeoutMs = CALL_TIMEOUT_MS): Promise<Message> {
    const id = ++this.sequence;
    return new Promise<Message>((resolve, reject) => {
      if (this.calls.size + this.lateAttachments.size >= 256) throw new Error('Chrome has too many pending requests.');
      this.write({ id, method, params });
      const timeout = setTimeout(() => {
        this.calls.delete(id);
        if (method.startsWith('Target.attach')) this.lateAttachments.add(id);
        reject(new Error('Chrome took too long to answer the debugging pipe.'));
      }, timeoutMs);
      this.calls.set(id, {
        method,
        resolve: (result) => {
          clearTimeout(timeout);
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timeout);
          reject(error);
        },
      });
    });
  }

  private write(message: Message): void {
    if (this.failure !== undefined) throw this.failure;
    const frame = JSON.stringify(message) + '\0';
    if (this.writer.writableLength + Buffer.byteLength(frame) > MAX_CDP_MESSAGE_BYTES)
      throw new Error('Chrome command queue is full.');
    this.writer.write(frame);
  }

  private read(chunk: Buffer): void {
    let offset = 0;
    try {
      while (offset < chunk.length) {
        const end = chunk.indexOf(0, offset);
        const part = chunk.subarray(offset, end === -1 ? chunk.length : end);
        if (this.parts !== undefined) {
          this.received += part.length;
          if (this.received > MAX_CDP_MESSAGE_BYTES) {
            this.parts = undefined;
            // Without parsing this frame we cannot identify its owner. End current sessions
            // and reject outstanding discovery reads so their clients can retry on this pipe.
            for (const [id, call] of this.calls) {
              if (call.method === 'Target.getTargets' || call.method === 'Browser.getVersion') {
                this.calls.delete(id);
                call.reject(new Error('Chrome reply is too large.'));
              }
            }
            this.disconnectClients(true);
          } else {
            this.parts.push(part);
          }
        }
        if (end === -1) return;
        if (this.parts !== undefined) {
          const message: unknown = JSON.parse(Buffer.concat(this.parts, this.received).toString('utf8'));
          if (!record(message)) throw new Error('Invalid Chrome reply.');
          this.dispatch(message);
        }
        this.parts = [];
        this.received = 0;
        offset = end + 1;
      }
    } catch (error) {
      this.close(error as Error);
    }
  }

  private dispatch(message: Message): void {
    const { sessionId, ...body } = message;
    if (sessionId === undefined && typeof body.id === 'number') {
      const call = this.calls.get(body.id);
      if (call === undefined) {
        if (this.lateAttachments.delete(body.id) && record(body.result) && typeof body.result.sessionId === 'string') {
          this.detach(body.result.sessionId);
        }
        return;
      }
      this.calls.delete(body.id);
      if (record(body.result)) call.resolve(body.result);
      else call.reject(new Error(record(body.error) ? String(body.error.message) : 'Invalid Chrome response.'));
      return;
    }
    const client = typeof sessionId === 'string' ? this.owners.get(sessionId) : undefined;
    const child = record(body.params) ? body.params.sessionId : undefined;
    if (typeof child === 'string') {
      if (body.method === 'Target.attachedToTarget' && client !== undefined) this.owners.set(child, client);
      if (body.method === 'Target.detachedFromTarget') {
        const owner = this.owners.get(child);
        this.owners.delete(child);
        if (owner?.root === child) {
          this.forget(owner);
          owner.ended();
        }
      }
    }
    if (client !== undefined) client.message(JSON.stringify(sessionId === client.root ? body : message));
  }
}
