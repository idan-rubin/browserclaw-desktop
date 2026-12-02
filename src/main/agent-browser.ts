import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentBrowserState } from '../shared/api';
import { AgentGateway } from './agent-gateway';
import { waitForHandback } from './browser/sign-in-cookies';
import type { ChromeTransport } from './chrome-transport';
import type { BridgeRoute } from './codex-bridge';
import { writePrivateFile } from './private-file';

export interface AgentChrome {
  readonly transport: ChromeTransport;
  exited: Promise<void>;
  beginPrivateSignIn(): void;
  finishPrivateSignIn(signal: AbortSignal): Promise<void>;
  stop(): Promise<void>;
}

const WAIT_MS = 25_000;

interface Running {
  closing: AbortController;
  chrome: AgentChrome;
  gateway: AgentGateway;
  control: 'agent' | 'user';
}

export class AgentBrowser {
  private readonly connectionFile: string;
  private readonly certificateFile: string;
  private readonly waiting = new Set<() => void>();
  private running: Running | undefined;
  private handback: Promise<void> | undefined;
  private changes = 0;
  private lifecycle = Promise.resolve();
  private announced = JSON.stringify(this.state());

  constructor(
    userData: string,
    private readonly launch: () => Promise<AgentChrome>,
    private readonly onChange: (state: AgentBrowserState) => void,
  ) {
    this.connectionFile = join(userData, 'agent-browser.json');
    this.certificateFile = join(userData, 'agent-browser.pem');
  }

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
    this.running?.closing.abort(new DOMException('The agent window closed during handback.', 'AbortError'));
    return this.change(() => this.close());
  }

  takeControl(): void {
    const running = this.required();
    if (running.control === 'user') return;
    running.control = 'user';
    running.gateway.lock();
    running.chrome.beginPrivateSignIn();
    this.announce();
  }

  async handBack(): Promise<void> {
    if (this.handback !== undefined) return this.handback;
    if (this.changes > 0)
      throw new Error('Wait for the agent browser to finish opening or closing, then hand it back.');
    const running = this.required();
    if (running.control === 'agent') return;
    const endpoint = running.gateway.nextEndpoint();
    writePrivateFile(this.connectionFile, JSON.stringify(endpoint));
    const signal = running.closing.signal;
    const transfer = running.chrome.finishPrivateSignIn(signal);
    this.handback = this.change(async () => {
      try {
        await waitForHandback(transfer, signal);
        signal.throwIfAborted();
      } catch (error) {
        rmSync(this.connectionFile, { force: true });
        throw error;
      }
      running.gateway.unlock(endpoint);
      running.control = 'agent';
      this.announce();
    }).finally(() => {
      this.handback = undefined;
    });
    return this.handback;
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
    const gateway = new AgentGateway(chrome.transport, () => {
      if (this.running !== undefined) this.announce();
    });
    try {
      chrome.beginPrivateSignIn();
      const { certificate } = await gateway.start();
      gateway.lock();
      rmSync(this.connectionFile, { force: true });
      writePrivateFile(this.certificateFile, certificate);
    } catch (error) {
      await this.stopServices(gateway, chrome);
      throw error;
    }
    const running: Running = { chrome, gateway, closing: new AbortController(), control: 'user' };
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
    try {
      rmSync(this.connectionFile, { force: true });
      rmSync(this.certificateFile, { force: true });
    } finally {
      try {
        await this.stopServices(running.gateway, running.chrome);
      } finally {
        this.announce();
      }
    }
  }

  private async stopServices(gateway: AgentGateway, chrome: AgentChrome): Promise<void> {
    try {
      await gateway.stop();
    } finally {
      await chrome.stop();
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
