import type { EndedRunStatus, RunSnapshot, RunsState, RunUpdate, StartRunRequest } from '../shared/api';
import type { AgentService } from './service';

interface LlmConfig {
  provider: string;
  model: string;
  api_key: string;
}

interface ActiveRun {
  snapshot: RunSnapshot;
  controller: AbortController;
  stopRequest?: Promise<void>;
}

const MAX_RECENT_RUNS = 10;
const MAX_STEPS = 100;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(source: JsonObject, key: string): string {
  const value = source[key];
  return typeof value === 'string' ? value : '';
}

function count(source: JsonObject, key: string): number {
  const value = source[key];
  return typeof value === 'number' ? value : 0;
}

// Same HTTP and SSE contract as the web UI: src/Services/Browser/src/api-types.ts.
export class RunManager {
  private readonly history: RunSnapshot[] = [];
  private active: ActiveRun | null = null;
  private starting = false;
  private revision = 0;

  constructor(
    private readonly service: Pick<AgentService, 'baseUrl' | 'token'>,
    private readonly emit: (update: RunUpdate) => void,
  ) {}

  getState(): RunsState {
    return { revision: this.revision, busy: this.isBusy(), runs: this.history.slice() };
  }

  private isBusy(): boolean {
    return this.starting || this.active !== null;
  }

  private publish(run?: RunSnapshot, removedId?: string): void {
    this.emit({
      revision: ++this.revision,
      busy: this.isBusy(),
      ...(run !== undefined ? { run } : {}),
      ...(removedId !== undefined ? { removedId } : {}),
    });
  }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.service.token}`, 'content-type': 'application/json' };
  }

  private async errorMessage(response: Response): Promise<string> {
    const body: unknown = await response.json().catch(() => null);
    const message = isObject(body) ? text(body, 'message') : '';
    return message !== '' ? message : `The agent service answered ${String(response.status)}.`;
  }

  async start(request: StartRunRequest, llm: LlmConfig): Promise<string> {
    if (this.isBusy()) throw new Error('Finish or stop the current task before starting another.');
    this.starting = true;
    this.publish();
    let runId: string;
    try {
      runId = await this.createSession(request, llm);
    } catch (error) {
      this.starting = false;
      this.publish();
      throw error;
    }

    this.starting = false;
    const snapshot: RunSnapshot = { runId, prompt: request.prompt, status: 'running', steps: [] };
    const run: ActiveRun = { snapshot, controller: new AbortController() };
    this.active = run;
    this.history.push(snapshot);
    const removed = this.history.length > MAX_RECENT_RUNS ? this.history.shift() : undefined;
    this.publish(snapshot, removed?.runId);
    void this.follow(run);
    return runId;
  }

  private async createSession(request: StartRunRequest, llm: LlmConfig): Promise<string> {
    const body: JsonObject = {
      prompt: request.prompt,
      llm_config: llm,
      // There is no skill store yet, so post-processing would spend tokens on skills it cannot save.
      skip_postprocessing: true,
    };
    if (request.url !== undefined && request.url !== '') body.url = request.url;

    const response = await fetch(`${this.service.baseUrl}/api/v1/sessions`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(await this.errorMessage(response));

    const created: unknown = await response.json();
    const runId = isObject(created) ? text(created, 'session_id') : '';
    if (runId === '') throw new Error('The agent service did not return a run id.');

    return runId;
  }

  async respond(runId: string, reply: string): Promise<void> {
    const response = await fetch(`${this.service.baseUrl}/api/v1/sessions/${runId}/respond`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ text: reply }),
    });
    if (!response.ok) throw new Error(await this.errorMessage(response));
  }

  async stop(runId: string): Promise<void> {
    const run = this.active;
    if (run?.snapshot.runId !== runId) throw new Error('This task has already ended.');
    run.stopRequest ??= this.cancel(run).finally(() => {
      delete run.stopRequest;
    });
    await run.stopRequest;
  }

  private async cancel(run: ActiveRun): Promise<void> {
    const response = await fetch(`${this.service.baseUrl}/api/v1/sessions/${run.snapshot.runId}`, {
      method: 'DELETE',
      headers: this.headers(),
    });
    if (!response.ok) throw new Error(await this.errorMessage(response));
    if (this.active === run) {
      run.snapshot.status = 'stopped';
      this.finish(run);
    }
  }

  stopAll(): void {
    this.active?.controller.abort();
  }

  cleanUp(status: EndedRunStatus): void {
    for (const run of this.history.filter((entry) => entry.status === status)) {
      this.history.splice(this.history.indexOf(run), 1);
      this.publish(undefined, run.runId);
    }
  }

  private finish(run: ActiveRun): void {
    this.active = null;
    run.controller.abort();
    this.publish(run.snapshot);
  }

  private async follow(run: ActiveRun): Promise<void> {
    let error = 'The run ended without a result.';
    try {
      const response = await fetch(`${this.service.baseUrl}/api/v1/sessions/${run.snapshot.runId}/stream`, {
        headers: this.headers(),
        signal: run.controller.signal,
      });
      if (!response.ok || response.body === null) throw new Error(await this.errorMessage(response));

      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf('\n\n');
          if (this.active !== run) return;
          if (!this.applyEvent(run.snapshot, block)) continue;
          if (run.snapshot.status === 'done' || run.snapshot.status === 'failed') {
            this.finish(run);
            return;
          }
          this.publish(run.snapshot);
        }
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }

    // The service closes the event stream before acknowledging a successful DELETE.
    await run.stopRequest?.catch(() => undefined);
    if (this.active === run) {
      run.snapshot.status = 'failed';
      run.snapshot.error = error;
      this.finish(run);
    }
  }

  private applyEvent(run: RunSnapshot, block: string): boolean {
    let name = '';
    let data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) name = line.slice('event: '.length).trim();
      else if (line.startsWith('data: ')) data += line.slice('data: '.length);
    }
    if (name === '' || data === '') return false;

    let payload: unknown;
    try {
      payload = JSON.parse(data);
    } catch {
      return false;
    }
    if (!isObject(payload)) return false;

    switch (name) {
      case 'thinking':
        run.steps.push({ text: text(payload, 'message') });
        break;
      case 'step': {
        const action = text(payload, 'action');
        const reasoning = text(payload, 'reasoning');
        run.steps.push({ text: reasoning === '' ? action : `${action}: ${reasoning}`, kind: 'action' });
        break;
      }
      case 'step_error':
        run.steps.push({ text: text(payload, 'error'), kind: 'problem' });
        break;
      case 'ask_user':
        run.status = 'needs-you';
        run.question = text(payload, 'question');
        break;
      case 'user_response':
        run.status = 'running';
        delete run.question;
        run.steps.push({ text: 'Reply sent.' });
        break;
      case 'completed': {
        run.status = 'done';
        run.answer = text(payload, 'answer') || 'Done.';
        const steps = String(count(payload, 'steps_completed'));
        const seconds = (count(payload, 'duration_ms') / 1000).toFixed(1);
        run.steps.push({ text: `Finished in ${steps} steps, ${seconds} s` });
        break;
      }
      case 'failed':
        run.status = 'failed';
        run.error = text(payload, 'error') || 'The run failed.';
        break;
      default:
        return false;
    }
    if (run.steps.length > MAX_STEPS) run.steps.shift();
    return true;
  }
}
