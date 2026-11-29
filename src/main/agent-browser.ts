import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentBrowserState } from '../shared/api';
import type { AgentChrome } from './agent-chrome';
import { AgentGateway } from './agent-gateway';
import type { BridgeRoute } from './codex-bridge';
import { writePrivateFile } from './private-file';

const WAIT_MS = 25_000;

interface Running {
  chrome: AgentChrome;
  gateway: AgentGateway;
  control: 'agent' | 'user';
}

export class AgentBrowser {
  private readonly connectionFile: string;
  private readonly waiting = new Set<() => void>();
  private running: Running | undefined;
  private changes = 0;
  private lifecycle = Promise.resolve();
  private announced = JSON.stringify(this.state());

  constructor(
    userData: string,
    private readonly launch: () => Promise<AgentChrome>,
    private readonly onChange: (state: AgentBrowserState) => void,
  ) {
    this.connectionFile = join(userData, 'agent-browser.json');
  }

  // True while Chrome is open, opening or closing.
  get busy(): boolean {
    return this.running !== undefined || this.changes > 0;
  }

  routes(): Record<string, BridgeRoute> {
    return {
      '/browser-status': { timeoutMs: 5_000, handle: () => Promise.resolve(this.state()) },
      '/wait-for-control': {
        timeoutMs: WAIT_MS + 5_000,
        handle: (abandoned) => this.waitForControl(WAIT_MS, abandoned),
      },
    };
  }

  state(): AgentBrowserState {
    const running = this.running;
    return running === undefined
      ? { running: false }
      : { running: true, control: running.control, agentConnected: running.gateway.connected };
  }

  start(): Promise<void> {
    return this.change(() => this.open());
  }

  stop(): Promise<void> {
    return this.change(() => this.close());
  }

  takeControl(): void {
    const running = this.required();
    running.control = 'user';
    running.gateway.lock();
    this.announce();
  }

  handBack(): void {
    const running = this.required();
    running.control = 'agent';
    running.gateway.unlock();
    this.announce();
  }

  // Resolves once the agent may act again, the browser has closed, or the wait has run out.
  async waitForControl(timeoutMs: number, abandoned: AbortSignal): Promise<AgentBrowserState> {
    const ended = AbortSignal.any([abandoned, AbortSignal.timeout(timeoutMs)]);
    if (this.running?.control === 'user' && !ended.aborted) {
      await new Promise<void>((resolve) => {
        const wake = (): void => {
          ended.removeEventListener('abort', wake);
          this.waiting.delete(wake);
          resolve();
        };
        ended.addEventListener('abort', wake);
        this.waiting.add(wake);
      });
    }
    return this.state();
  }

  private required(): Running {
    if (this.running === undefined) throw new Error('Open the agent browser first.');
    return this.running;
  }

  private change(step: () => Promise<void>): Promise<void> {
    this.changes++;
    const operation = this.lifecycle.then(step).finally(() => {
      this.changes--;
    });
    this.lifecycle = operation.catch(() => undefined);
    return operation;
  }

  private async open(): Promise<void> {
    if (this.running !== undefined) return;
    const chrome = await this.launch();
    const gateway = new AgentGateway(chrome.port, () => {
      this.announce();
    });
    try {
      writePrivateFile(this.connectionFile, JSON.stringify(await gateway.start()));
    } catch (error) {
      await gateway.stop();
      await chrome.stop();
      throw error;
    }
    const running: Running = { chrome, gateway, control: 'agent' };
    this.running = running;
    void chrome.exited.then(() => {
      if (this.running === running) void this.stop().catch(() => undefined);
    });
    this.announce();
  }

  private async close(): Promise<void> {
    const running = this.running;
    if (running === undefined) return;
    this.running = undefined;
    rmSync(this.connectionFile, { force: true });
    this.announce();
    try {
      await running.gateway.stop();
    } finally {
      await running.chrome.stop();
    }
  }

  private announce(): void {
    const state = this.state();
    const described = JSON.stringify(state);
    if (described === this.announced) return;
    this.announced = described;
    if (!state.running || state.control === 'agent') for (const wake of [...this.waiting]) wake();
    this.onChange(state);
  }
}
