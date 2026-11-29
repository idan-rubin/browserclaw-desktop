import type {
  CodexSharingState,
  DesktopApi,
  ProviderOption,
  PublicSettings,
  RunSnapshot,
  RunStatus,
  RunUpdate,
  ServiceState,
} from '../shared/api';

declare global {
  interface Window {
    browserclaw: DesktopApi;
  }
}

const STATUS_LABEL: Record<RunStatus, string> = {
  running: 'Running',
  'needs-you': 'Needs you',
  done: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
};

interface RunView {
  root: HTMLLIElement;
  chip: HTMLSpanElement;
  stop: HTMLButtonElement;
  steps: HTMLOListElement;
  ask: HTMLDivElement;
  question: HTMLParagraphElement;
  answer: HTMLParagraphElement;
  error: HTMLParagraphElement;
}

const api = window.browserclaw;

function element<T extends HTMLElement>(id: string, type: new () => T): T {
  const found = document.getElementById(id);
  if (!(found instanceof type)) throw new Error(`Missing element #${id}`);
  return found;
}

const serviceLabel = element('service', HTMLParagraphElement);
const taskForm = element('task-form', HTMLFormElement);
const promptInput = element('prompt', HTMLTextAreaElement);
const startUrlInput = element('start-url', HTMLInputElement);
const taskError = element('task-error', HTMLParagraphElement);
const runButton = element('run', HTMLButtonElement);
const modelForm = element('model-form', HTMLFormElement);
const providerSelect = element('provider', HTMLSelectElement);
const modelSelect = element('model', HTMLSelectElement);
const apiKeyInput = element('api-key', HTMLInputElement);
const keyStatus = element('key-status', HTMLParagraphElement);
const modelError = element('model-error', HTMLParagraphElement);
const emptyState = element('empty', HTMLParagraphElement);
const runList = element('runs', HTMLOListElement);

const runViews = new Map<string, RunView>();
let providers: ProviderOption[] = [];
let settings: PublicSettings | null = null;
let serviceReady = false;
let runsBusy = false;
let runsRevision = -1;
let submitting = false;

/** Electron prefixes errors that cross the IPC bridge; show only the message itself. */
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

function updateRunButton(): void {
  runButton.disabled = !serviceReady || settings?.hasApiKey !== true || submitting || runsBusy;
  runButton.textContent = runsBusy || submitting ? 'Task in progress' : 'Run task';
}

function renderService(state: ServiceState): void {
  serviceLabel.dataset.status = state.status;
  if (state.status === 'starting') serviceLabel.textContent = 'Starting…';
  else if (state.status === 'ready') serviceLabel.textContent = 'Ready';
  else serviceLabel.textContent = state.error;
  serviceReady = state.status === 'ready';
  updateRunButton();
}

function fillModels(provider: string, selected: string): void {
  const models = providers.find((option) => option.value === provider)?.models ?? [];
  modelSelect.replaceChildren(...models.map((model) => new Option(model.label, model.value)));
  if (models.some((model) => model.value === selected)) modelSelect.value = selected;
}

function renderSettings(next: PublicSettings, clearKeyInput: boolean): void {
  settings = next;
  providerSelect.value = next.provider;
  fillModels(next.provider, next.model);
  // Keep a key the user is still typing when only the provider or model changed.
  if (clearKeyInput) apiKeyInput.value = '';
  if (!next.hasApiKey) {
    keyStatus.textContent = 'No key saved for this provider. Add one to run tasks.';
    apiKeyInput.placeholder = '';
  } else if (next.keyStorage === 'keychain') {
    keyStatus.textContent = 'A key is saved in your system keychain.';
    apiKeyInput.placeholder = 'Leave blank to keep the saved key';
  } else {
    keyStatus.textContent = 'A key is kept for this session only. No system keychain is available.';
    apiKeyInput.placeholder = 'Leave blank to keep the current key';
  }
  updateRunButton();
}

async function saveSettings(includeKey: boolean): Promise<void> {
  const provider = providers.find((option) => option.value === providerSelect.value);
  if (provider === undefined) return;
  clearError(modelError);
  try {
    const apiKey = includeKey ? apiKeyInput.value : '';
    renderSettings(
      await api.saveSettings({
        provider: provider.value,
        model: modelSelect.value,
        ...(apiKey.trim() !== '' ? { apiKey } : {}),
      }),
      includeKey,
    );
  } catch (err) {
    showError(modelError, messageOf(err));
  }
}

function setStatus(view: RunView, status: RunStatus): void {
  view.root.dataset.status = status;
  view.chip.textContent = STATUS_LABEL[status];
  const active = status === 'running' || status === 'needs-you';
  view.stop.hidden = !active;
  if (status !== 'needs-you') view.ask.hidden = true;
}

function createRunView(runId: string, prompt: string): RunView {
  const root = document.createElement('li');
  root.className = 'run';

  const head = document.createElement('div');
  head.className = 'run-head';
  const chip = document.createElement('span');
  chip.className = 'chip';
  const title = document.createElement('p');
  title.className = 'run-prompt';
  title.textContent = prompt;
  const stop = document.createElement('button');
  stop.type = 'button';
  stop.textContent = 'Stop';
  head.append(chip, title, stop);

  const steps = document.createElement('ol');
  steps.className = 'steps';

  const ask = document.createElement('div');
  ask.className = 'ask';
  ask.hidden = true;
  const question = document.createElement('p');
  const replyForm = document.createElement('form');
  const replyInput = document.createElement('input');
  replyInput.type = 'text';
  replyInput.setAttribute('aria-label', 'Your reply');
  replyInput.autocomplete = 'off';
  const replyHelp = document.createElement('p');
  replyHelp.className = 'hint';
  replyHelp.id = `reply-help-${runId}`;
  replyHelp.textContent =
    'Enter passwords and verification codes directly in the browser. Then reply here to continue.';
  replyInput.setAttribute('aria-describedby', replyHelp.id);
  const replyButton = document.createElement('button');
  replyButton.type = 'submit';
  replyButton.className = 'primary';
  replyButton.textContent = 'Send';
  replyForm.append(replyInput, replyButton);
  ask.append(question, replyHelp, replyForm);

  const answer = document.createElement('p');
  answer.className = 'answer';
  answer.hidden = true;
  const error = document.createElement('p');
  error.className = 'error run-error';
  error.hidden = true;

  root.append(head, steps, ask, answer, error);
  const view: RunView = { root, chip, stop, steps, ask, question, answer, error };

  stop.addEventListener('click', () => {
    clearError(error);
    stop.disabled = true;
    api.stopRun(runId).catch((err: unknown) => {
      stop.disabled = false;
      showError(error, messageOf(err));
    });
  });

  replyForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const reply = replyInput.value.trim();
    if (reply === '') return;
    clearError(error);
    replyButton.disabled = true;
    api
      .respond(runId, reply)
      .then(() => {
        replyInput.value = '';
      })
      .catch((err: unknown) => {
        showError(error, messageOf(err));
      })
      .finally(() => {
        replyButton.disabled = false;
      });
  });

  setStatus(view, 'running');
  runViews.set(runId, view);
  runList.prepend(root);
  emptyState.hidden = true;
  return view;
}

function renderRun(run: RunSnapshot): void {
  const view = runViews.get(run.runId) ?? createRunView(run.runId, run.prompt);
  setStatus(view, run.status);
  view.question.textContent = run.question ?? '';
  view.ask.hidden = run.status !== 'needs-you';
  view.answer.textContent = run.answer ?? '';
  view.answer.hidden = run.answer === undefined;
  if (run.error !== undefined) showError(view.error, run.error);
  view.steps.replaceChildren(
    ...run.steps.map((step) => {
      const item = document.createElement('li');
      item.textContent = step.text;
      if (step.kind !== undefined) item.className = step.kind;
      return item;
    }),
  );
  view.steps.scrollTop = view.steps.scrollHeight;
}

function applyUpdate(update: RunUpdate): void {
  if (update.revision <= runsRevision) return;
  runsRevision = update.revision;
  if (update.removedId !== undefined) {
    runViews.get(update.removedId)?.root.remove();
    runViews.delete(update.removedId);
  }
  if (update.run !== undefined) renderRun(update.run);
  runsBusy = update.busy;
  updateRunButton();
}

async function startTask(): Promise<void> {
  if (runsBusy || submitting) return;
  clearError(taskError);
  const prompt = promptInput.value.trim();
  if (prompt === '') {
    showError(taskError, 'Describe the task first.');
    return;
  }
  submitting = true;
  updateRunButton();
  try {
    const url = startUrlInput.value.trim();
    await api.startRun({ prompt, ...(url !== '' ? { url } : {}) });
    promptInput.value = '';
    startUrlInput.value = '';
  } catch (err) {
    showError(taskError, messageOf(err));
  } finally {
    submitting = false;
    updateRunButton();
  }
}

taskForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void startTask();
});

modelForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void saveSettings(true);
});

// Provider and model apply as soon as they are picked; Save is only needed for a new key.
providerSelect.addEventListener('change', () => {
  fillModels(providerSelect.value, '');
  void saveSettings(false);
});

modelSelect.addEventListener('change', () => {
  void saveSettings(false);
});

async function init(): Promise<void> {
  let pending: RunUpdate[] | null = [];
  let liveService: ServiceState | undefined;
  api.onServiceState((next) => {
    liveService = next;
    renderService(next);
  });
  api.onRunUpdate((update) => {
    if (pending === null) applyUpdate(update);
    else pending.push(update);
  });

  const state = await api.getState();
  providers = state.providers;
  providerSelect.replaceChildren(...providers.map((provider) => new Option(provider.label, provider.value)));
  renderSettings(state.settings, true);
  for (const run of state.runs.runs) renderRun(run);
  runsRevision = state.runs.revision;
  runsBusy = state.runs.busy;
  renderService(liveService ?? state.service);
  for (const update of pending) applyUpdate(update);
  pending = null;
}

void init();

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
    status.textContent = sharing ? 'Sharing this page. Ask Codex to read it with BrowserClaw.' : 'Page sharing is off.';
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
        copyStatus.textContent = 'Copied. Paste into Terminal to register BrowserClaw with Codex.';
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
