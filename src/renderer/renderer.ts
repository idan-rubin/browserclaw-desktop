import type { CodexSharingState, KeelaApi } from '../shared/api';

declare global {
  interface Window {
    browserclaw: KeelaApi;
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
  const status = element('sharing-status', HTMLParagraphElement);
  const error = element('sharing-error', HTMLParagraphElement);
  const copy = element('copy-codex-command', HTMLButtonElement);
  const copyStatus = element('codex-copy-status', HTMLSpanElement);
  let sharing = false;
  let pending = false;
  let revision = 0;

  function render(state: CodexSharingState): void {
    sharing = state.sharing;
    url.readOnly = sharing;
    if (sharing && state.url !== undefined) url.value = state.url;
    share.hidden = sharing;
    stop.hidden = !sharing;
    status.textContent = sharing
      ? 'Sharing this page. Ask Codex to read it with browserclaw keela.'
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

  async function changeSharing(shouldShare: boolean): Promise<void> {
    if (pending) return;
    revision++;
    pending = true;
    share.disabled = true;
    stop.disabled = true;
    clearError(error);
    status.textContent = shouldShare ? 'Connecting to Chrome…' : 'Stopping sharing…';
    try {
      render(shouldShare ? await api.shareCodexPage(url.value.trim()) : await api.stopCodexSharing());
    } catch (err) {
      showError(error, messageOf(err));
      try {
        render(await api.getCodexState());
      } catch {
        status.textContent = 'Sharing status unavailable.';
      }
    } finally {
      pending = false;
      share.disabled = false;
      stop.disabled = false;
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!sharing) void changeSharing(true);
  });
  stop.addEventListener('click', () => void changeSharing(false));
  copy.addEventListener('click', () => {
    copy.disabled = true;
    copyStatus.textContent = '';
    api
      .copyCodexCommand()
      .then(() => {
        copyStatus.textContent = 'Copied. Paste into Terminal to register browserclaw keela with Codex.';
      })
      .catch((err: unknown) => {
        copyStatus.textContent = messageOf(err);
      })
      .finally(() => {
        copy.disabled = false;
      });
  });
  window.addEventListener('focus', () => void refresh());
  void refresh();
}

initCodexSharing();
