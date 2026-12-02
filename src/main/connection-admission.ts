import type { Server, Socket } from 'node:net';

function peer(socket: Socket): string | undefined {
  if (socket.remoteAddress === undefined || socket.remotePort === undefined) return undefined;
  return socket.remoteAddress + ':' + String(socket.remotePort);
}

export class ConnectionAdmission {
  private readonly pending = new Map<string, { socket: Socket; timer: NodeJS.Timeout }>();
  private readonly active = new Map<string, Socket>();

  constructor(
    server: Server,
    private readonly limit: number,
  ) {
    server.maxConnections = 2 * limit + 1;
    server.prependListener('connection', (socket: Socket) => {
      const address = peer(socket);
      if (address === undefined) {
        socket.destroy();
        return;
      }
      if (this.pending.size === limit) {
        for (const [oldest, pending] of this.pending) {
          this.pending.delete(oldest);
          pending.socket.destroy();
          break;
        }
      }
      const timer = setTimeout(() => socket.destroy(), 3000).unref();
      this.pending.set(address, { socket, timer });
      socket.once('close', () => {
        clearTimeout(timer);
        if (this.pending.get(address)?.socket === socket) this.pending.delete(address);
        if (this.active.get(address) === socket) this.active.delete(address);
      });
    });
  }

  admit(socket: Socket): boolean {
    const address = peer(socket);
    if (address === undefined) return false;
    if (this.active.has(address)) return true;
    const pending = this.pending.get(address);
    if (pending === undefined || this.active.size === this.limit) return false;
    this.pending.delete(address);
    clearTimeout(pending.timer);
    this.active.set(address, pending.socket);
    return true;
  }
}
