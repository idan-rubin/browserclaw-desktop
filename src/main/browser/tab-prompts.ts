import type { WebContents } from 'electron';

interface Request<T> {
  contents: WebContents;
  show(signal: AbortSignal): Promise<T>;
  finish(answer: T | undefined): void;
  fail(error: Error): void;
}

interface Group<T> {
  requests: Set<Request<T>>;
  active?: { request: Request<T>; controller: AbortController };
}

// A group shares one answer. Each requester belongs to its original document,
// and any visible requester can host the dialog while the others wait.
export class TabPrompts<T> {
  private readonly groups = new Map<string, Group<T>>();

  constructor(private readonly visible: (contents: WebContents) => boolean) {}

  request(key: string, contents: WebContents, show: Request<T>['show']): Promise<T | undefined> {
    const group: Group<T> = this.groups.get(key) ?? { requests: new Set() };
    this.groups.set(key, group);
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        contents.off('destroyed', gone);
        contents.off('did-navigate', gone);
        group.requests.delete(request);
        if (group.requests.size === 0 && this.groups.get(key) === group) this.groups.delete(key);
      };
      const request: Request<T> = {
        contents,
        show,
        finish(answer) {
          cleanup();
          resolve(answer);
        },
        fail(error) {
          cleanup();
          reject(error);
        },
      };
      const gone = (): void => {
        request.finish(undefined);
        if (group.active?.request === request) group.active.controller.abort();
      };
      contents.once('destroyed', gone);
      contents.once('did-navigate', gone);
      group.requests.add(request);
      this.schedule(group);
    });
  }

  visibilityChanged(): void {
    for (const group of this.groups.values()) this.schedule(group);
  }

  private schedule(group: Group<T>): void {
    if (group.active !== undefined) {
      if (!this.visible(group.active.request.contents)) group.active.controller.abort();
      return;
    }
    const request = [...group.requests].find((candidate) => this.visible(candidate.contents));
    if (request === undefined) return;
    const controller = new AbortController();
    group.active = { request, controller };
    const run = async (): Promise<void> => {
      try {
        const answer = await request.show(controller.signal);
        if (!controller.signal.aborted) for (const waiting of group.requests) waiting.finish(answer);
      } catch (error) {
        if (!controller.signal.aborted) {
          const cause = error instanceof Error ? error : new Error('The dialog could not be shown.', { cause: error });
          for (const waiting of group.requests) waiting.fail(cause);
        }
      } finally {
        delete group.active;
        this.schedule(group);
      }
    };
    void run();
  }
}
