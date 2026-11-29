import { app } from 'electron';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync } from 'node:fs';
import type { WriteStream } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ServiceState } from '../shared/api';

const HEALTH_TIMEOUT_MS = 30_000;
const HEALTH_POLL_MS = 150;
const ERROR_TAIL_CHARS = 4_000;

/** The error line of a crash trace, or its last line when there is none. */
function crashSummary(stderr: string): string {
  const lines = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  return lines.find((line) => /^[A-Za-z]*Error\b/.test(line)) ?? lines.at(-1) ?? '';
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => {
        resolve(port);
      });
    });
  });
}

/**
 * Runs the browserclaw-agent service (src/Services/Browser) as a child process of the app,
 * using the app's own Node runtime. The service listens on loopback only, on a port picked
 * at launch, and accepts only requests carrying a token generated for this launch.
 */
export class AgentService {
  readonly token = randomBytes(24).toString('hex');
  private port = 0;
  private child: ChildProcess | null = null;
  private log: WriteStream | null = null;
  private state: ServiceState = { status: 'starting' };
  private stopping = false;
  private errorTail = '';
  private readonly listeners = new Set<(state: ServiceState) => void>();

  get baseUrl(): string {
    return `http://127.0.0.1:${String(this.port)}`;
  }

  getState(): ServiceState {
    return this.state;
  }

  onState(listener: (state: ServiceState) => void): void {
    this.listeners.add(listener);
  }

  private setState(state: ServiceState): void {
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }

  /** Packaged: Resources/service. From source: .stage/service, staged by `npm run build:service`. */
  private serviceDir(): string {
    return app.isPackaged ? join(process.resourcesPath, 'service') : join(app.getAppPath(), '.stage', 'service');
  }

  async start(): Promise<void> {
    const dist = join(this.serviceDir(), 'dist');
    if (!existsSync(join(dist, 'server.js'))) {
      this.setState({ status: 'failed', error: `The agent service is missing (${dist}).` });
      return;
    }

    const userData = app.getPath('userData');
    const logDir = join(userData, 'logs');
    mkdirSync(logDir, { recursive: true });
    this.log = createWriteStream(join(logDir, 'service.log'), { flags: 'a', mode: 0o600 });
    this.port = await freePort();
    this.log.write(
      `${JSON.stringify({ time: Date.now(), msg: 'desktop: starting the agent service', host: '127.0.0.1', port: this.port })}\n`,
    );

    // service-entry.js binds the service to loopback, then starts it.
    const child = spawn(process.execPath, [join(__dirname, 'service-entry.js')], {
      // The app bundle is read-only once signed, so the service works out of the data folder.
      cwd: userData,
      // The service logs user replies and page details to stdout. Its crash output is on stderr.
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        BROWSERCLAW_SERVICE_DIST: dist,
        PORT: String(this.port),
        BROWSER_INTERNAL_TOKEN: this.token,
        BROWSER_HEADLESS: 'false',
        ENABLE_USER_INTERJECTION: 'true',
        PROMPT_LOG_DIR: join(userData, 'prompts'),
        MAX_SESSIONS: '10',
        SESSION_IDLE_TIMEOUT_MS: '900000',
        // The per-IP limit protects the hosted playground. One local user needs none.
        RATE_LIMIT_MAX: '1000000',
        RATE_LIMIT_WINDOW_MS: '86400000',
        // The service's skill, lesson and trajectory stores still speak S3 only. These
        // placeholders let it start without one; it then runs without a skill catalog.
        // Remove them when the local-disk stores land.
        MINIO_ENDPOINT: 'http://127.0.0.1:9',
        MINIO_ACCESS_KEY: 'unused',
        MINIO_SECRET_KEY: 'unused',
        MINIO_BUCKET: 'unused',
      },
    });
    this.child = child;

    child.stderr.on('data', (chunk: Buffer) => {
      // Once tasks run, an error can quote a page, so only startup output is saved.
      if (this.state.status === 'starting') this.log?.write(chunk);
      this.errorTail = (this.errorTail + chunk.toString('utf8')).slice(-ERROR_TAIL_CHARS);
    });
    child.once('exit', (code, signal) => {
      this.child = null;
      if (this.stopping) return;
      this.log?.write(`${JSON.stringify({ time: Date.now(), msg: 'desktop: agent service exited', code, signal })}\n`);
      const reason = signal ?? `exit code ${String(code)}`;
      this.setState({
        status: 'failed',
        error: `The agent service stopped (${reason}). ${crashSummary(this.errorTail)}`.trim(),
      });
    });

    if (await this.waitUntilHealthy(child)) {
      this.setState({ status: 'ready' });
    } else if (child.exitCode === null) {
      this.setState({ status: 'failed', error: 'The agent service did not start in time.' });
    }
  }

  private async waitUntilHealthy(child: ChildProcess): Promise<boolean> {
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) return false;
      try {
        const response = await fetch(`${this.baseUrl}/health`);
        if (response.ok) return true;
      } catch {
        // Not listening yet.
      }
      await delay(HEALTH_POLL_MS);
    }
    return false;
  }

  stop(): void {
    this.stopping = true;
    this.child?.kill('SIGTERM');
    this.log?.end();
  }
}
