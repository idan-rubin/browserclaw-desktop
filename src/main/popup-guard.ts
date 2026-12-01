import type { PageGuard } from './tab-transport';

interface DocumentRequest {
  id: number;
  webContentsId?: number;
  webContents?: { id: number };
  resourceType: string;
  method: string;
  url: string;
}

type Hold = (request: DocumentRequest) => Promise<boolean>;
const guarded = new Map<number, Hold>();

// Electron holds the actual request until the returned decision settles. This also
// runs for each HTTP redirect, before Chromium contacts the next destination.
export function waitForPopupGuard(request: DocumentRequest): Promise<boolean> {
  const contentsId = request.webContentsId ?? request.webContents?.id;
  if (contentsId === undefined) return Promise.resolve(guarded.size === 0);
  return guarded.get(contentsId)?.(request) ?? Promise.resolve(true);
}

export function guardPopupRequests(contentsId: number, targetId: string): PageGuard {
  const waiting = new Map<string, (allowed: boolean) => void>();
  let notify: ((request: Record<string, unknown>) => void) | undefined;
  let started = false;
  const previousHops = new Map<number, string>();
  let sequence = 0;
  guarded.set(contentsId, (request) => {
    // Require the popup policy decision for every document, including child frames.
    // The tab-scoped debugger independently receives each real frame ID.
    if ((!started && request.resourceType !== 'mainFrame') || waiting.size >= 128) return Promise.resolve(false);
    const listener = notify;
    if (listener === undefined) return Promise.resolve(false);
    const key = String(++sequence);
    const redirectedRequestId = previousHops.get(request.id);
    previousHops.delete(request.id);
    previousHops.set(request.id, key);
    if (previousHops.size > 128) {
      const oldest = previousHops.keys().next();
      if (oldest.done !== true) previousHops.delete(oldest.value);
    }
    return new Promise<boolean>((resolve) => {
      waiting.set(key, resolve);
      listener({
        requestId: key,
        frameId: targetId,
        resourceType: 'Document',
        request: { url: request.url, method: request.method, headers: {} },
        ...(redirectedRequestId === undefined ? {} : { redirectedRequestId }),
      });
    });
  });
  return {
    onRequest(listener) {
      notify = listener;
    },
    decide(requestId, allowed) {
      const finish = waiting.get(requestId);
      if (finish === undefined) return;
      waiting.delete(requestId);
      if (allowed) started = true;
      finish(allowed);
    },
    close() {
      guarded.delete(contentsId);
      for (const finish of waiting.values()) finish(false);
      waiting.clear();
    },
  };
}
