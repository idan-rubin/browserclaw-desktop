import type { AgentBrowserState, CodexSharingState, BrowserclawApi } from '../shared/api';

declare global {
  interface Window {
    browserclaw: BrowserclawApi;
  }
}

const api = window.browserclaw;

function element<T extends HTMLElement>(id: string, type: new () => T): T {
  const found = document.getElementById(id);
  if (!(found instanceof type)) throw new Error(`Missing element #${id}`);
  return found;
}

function messageOf(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
}

function showError(target: HTMLElement, message: string): void {
  target.textContent = message;
  target.hidden = false;
}

function clearError(target: HTMLElement): void {
  target.textContent = '';
  target.hidden = true;
}

function initCodexSharing(): void {
  const form = element('codex-form', HTMLFormElement);
  const url = element('shared-url', HTMLInputElement);
  const share = element('share-page', HTMLButtonElement);
  const stop = element('stop-sharing', HTMLButtonElement);
  const preview = element('page-preview', HTMLElement);
  const previewTitle = element('preview-title', HTMLParagraphElement);
  const previewText = element('preview-text', HTMLPreElement);
  const approve = element('approve-page', HTMLButtonElement);
  const discard = element('discard-preview', HTMLButtonElement);
  let previewId: string | undefined;

  function clearPreview(): void {
    previewId = undefined;
    preview.hidden = true;
    previewTitle.textContent = '';
    previewText.textContent = '';
  }
  const status = element('sharing-status', HTMLParagraphElement);
  const error = element('sharing-error', HTMLParagraphElement);
  let sharing = false;
  const suggested = new URLSearchParams(location.search).get('page') ?? '';
  let pending = false;
  let revision = 0;

  function render(state: CodexSharingState): void {
    if (sharing && !state.sharing) url.value = suggested;
    sharing = state.sharing;
    url.readOnly = sharing;
    if (sharing && state.url !== undefined) url.value = state.url;
    if (sharing) clearPreview();
    share.hidden = sharing || previewId !== undefined;
    stop.hidden = !sharing;
    status.textContent = sharing
      ? 'Sharing the copy you approved. Ask Codex to read it with browserclaw.'
      : 'Page sharing is off.';
  }

  async function refresh(): Promise<void> {
    if (pending) return;
    const before = revision;
    try {
      const state = await api.getCodexState();
      if (before === revision) render(state);
    } catch (err) {
      if (before === revision) status.textContent = `Sharing status unavailable. ${messageOf(err)}`;
    } finally {
      if (before === revision) share.disabled = false;
    }
  }

  async function changeSharing(action: 'preview' | 'approve' | 'stop'): Promise<void> {
    if (pending) return;
    revision++;
    pending = true;
    for (const button of [share, approve, discard, stop]) button.disabled = true;
    url.readOnly = true;
    clearError(error);
    status.textContent =
      action === 'preview' ? 'Loading preview…' : action === 'approve' ? 'Starting to share…' : 'Stopping sharing…';
    try {
      if (action === 'preview') {
        clearPreview();
        const draft = await api.previewCodexPage(url.value.trim());
        previewTitle.textContent = draft.title;
        previewText.textContent = draft.text;
        previewId = draft.id;
        preview.hidden = false;
        render({ sharing: false });
      } else if (action === 'approve' && previewId !== undefined) {
        render(await api.shareCodexPage(previewId));
      } else if (action === 'stop') {
        render(await api.stopCodexSharing());
      }
    } catch (err) {
      clearPreview();
      showError(error, messageOf(err));
      try {
        render(await api.getCodexState());
      } catch {
        status.textContent = 'Sharing status unavailable.';
      }
    } finally {
      pending = false;
      url.readOnly = sharing;
      for (const button of [share, approve, discard, stop]) button.disabled = false;
    }
  }

  function discardPreview(): void {
    if (previewId !== undefined)
      void api.discardCodexPreview(previewId).catch((err: unknown) => {
        showError(error, messageOf(err));
      });
    clearPreview();
    render({ sharing });
  }
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!sharing && previewId === undefined) void changeSharing('preview');
  });
  url.value = suggested;
  url.addEventListener('input', discardPreview);
  discard.addEventListener('click', discardPreview);
  approve.addEventListener('click', () => void changeSharing('approve'));
  stop.addEventListener('click', () => void changeSharing('stop'));
  window.addEventListener('focus', () => void refresh());
  void refresh();
}

function initAgentBrowser(): void {
  const open = element('open-agent-browser', HTMLButtonElement);
  const take = element('take-control', HTMLButtonElement);
  const hand = element('hand-back', HTMLButtonElement);
  const close = element('close-agent-browser', HTMLButtonElement);
  const status = element('agent-status', HTMLParagraphElement);
  const error = element('agent-error', HTMLParagraphElement);
  const buttons = [open, take, hand, close];
  let sequence = 0;

  function describe(state: AgentBrowserState): string {
    if (!state.running) return 'The agent browser is closed.';
    if (state.control === 'user') return 'You have control. Codex can reconnect after you hand the browser back.';
    return state.agentConnected
      ? 'Codex is connected and can act in this browser.'
      : 'Agent access is enabled. Codex can discover open tabs and connect.';
  }

  function render(state: AgentBrowserState): void {
    open.hidden = state.running;
    take.hidden = !state.running || state.control === 'user';
    hand.hidden = !state.running || state.control === 'agent';
    close.hidden = !state.running;
    status.textContent = describe(state);
  }

  async function run(action: () => Promise<AgentBrowserState>, progress?: string, canClose = false): Promise<void> {
    const request = ++sequence;
    for (const button of buttons) button.disabled = !(canClose && button === close);
    clearError(error);
    if (progress !== undefined) status.textContent = progress;
    try {
      const state = await action();
      if (request === sequence) render(state);
    } catch (err) {
      if (request !== sequence) return;
      try {
        const state = await api.getAgentBrowserState();
        if (request !== sequence) return;
        if (!canClose || state.running) showError(error, messageOf(err));
        render(state);
      } catch {
        if (request === sequence) status.textContent = 'Agent browser status unavailable.';
      }
    } finally {
      if (request === sequence) for (const button of buttons) button.disabled = false;
    }
  }

  open.addEventListener('click', () => void run(() => api.openAgentBrowser(), 'Opening the agent window…'));
  take.addEventListener('click', () => void run(() => api.takeControl()));
  hand.addEventListener('click', () => void run(() => api.handBack(), 'Handing the agent browser back…', true));
  close.addEventListener('click', () => void run(() => api.closeAgentBrowser(), 'Closing the agent window…'));
  api.onAgentBrowserState(render);
  void run(() => api.getAgentBrowserState());
}

function initCodexSetup(): void {
  const copy = element('copy-codex-command', HTMLButtonElement);
  const copyStatus = element('codex-copy-status', HTMLParagraphElement);
  copy.addEventListener('click', () => {
    copy.disabled = true;
    copyStatus.textContent = '';
    api
      .copyCodexCommand()
      .then(() => {
        copyStatus.textContent = 'Copied. Paste into Terminal to register browserclaw with Codex.';
      })
      .catch((err: unknown) => {
        copyStatus.textContent = messageOf(err);
      })
      .finally(() => {
        copy.disabled = false;
      });
  });
}

initCodexSetup();
initCodexSharing();
initAgentBrowser();
