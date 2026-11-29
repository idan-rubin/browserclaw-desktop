import type {
  CodexSharingState,
  EndedRunStatus,
  KeelaApi,
  ProviderOption,
  PublicSettings,
  RunSnapshot,
  RunStatus,
  RunUpdate,
  ServiceState,
} from '../shared/api';

declare global {
  interface Window {
    browserclaw: KeelaApi;
  }
}

// Group names and control wording follow ego lite's Space menu and control bar.
const GROUPS: { status: RunStatus; label: string }[] = [
  { status: 'needs-you', label: 'Needs attention' },
  { status: 'running', label: 'Running' },
  { status: 'done', label: 'Done' },
  { status: 'failed', label: 'Failed' },
  { status: 'stopped', label: 'Stopped' },
];

const CONTROL_LABEL: Partial<Record<RunStatus, string>> = {
  running: 'Agent is in control',
  'needs-you': "You're in control",
};

interface GroupView {
  root: HTMLElement;
  count: HTMLSpanElement;
  list: HTMLOListElement;
}

interface RunView {
  root: HTMLLIElement;
  control: HTMLParagraphElement;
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
const groupsRoot = element('runs', HTMLDivElement);

const runViews = new Map<string, RunView>();
let providers: ProviderOption[] = [];
let settings: PublicSettings | null = null;
let serviceReady = false;
let runsBusy = false;
let runsRevision = -1;
let submitting = false;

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

function endedStatus(status: RunStatus): EndedRunStatus | undefined {
  return status === 'running' || status === 'needs-you' ? undefined : status;
}

function createGroup(status: RunStatus, label: string): GroupView {
  const root = document.createElement('section');
  root.className = 'group';
  root.dataset.status = status;
  root.hidden = true;
  const head = document.createElement('div');
  head.className = 'group-head';
  const heading = document.createElement('h3');
  heading.id = `group-${status}`;
  heading.textContent = label;
  root.setAttribute('aria-labelledby', heading.id);
  const count = document.createElement('span');
  count.className = 'count';
  head.append(heading, count);

  const ended = endedStatus(status);
  if (ended !== undefined) {
    const cleanUp = document.createElement('button');
    cleanUp.type = 'button';
    cleanUp.textContent = 'Clean up';
    cleanUp.addEventListener('click', () => {
      cleanUp.disabled = true;
      api
        .cleanUp(ended)
        .catch((err: unknown) => {
          console.warn(`Could not clean up ${label} tasks: ${messageOf(err)}`);
        })
        .finally(() => {
          cleanUp.disabled = false;
        });
    });
    head.append(cleanUp);
  }

  const list = document.createElement('ol');
  list.className = 'runs';
  root.append(head, list);
  groupsRoot.append(root);
  return { root, count, list };
}

const groups = new Map(GROUPS.map(({ status, label }) => [status, createGroup(status, label)]));

function refreshGroups(): void {
  for (const group of groups.values()) {
    const size = group.list.childElementCount;
    group.root.hidden = size === 0;
    group.count.textContent = size > 9 ? '9+' : String(size);
  }
  emptyState.hidden = runViews.size > 0;
}

function setStatus(view: RunView, status: RunStatus): void {
  if (view.root.dataset.status !== status) groups.get(status)?.list.prepend(view.root);
  view.root.dataset.status = status;
  const control = CONTROL_LABEL[status];
  view.control.textContent = control ?? '';
  view.control.hidden = control === undefined;
  const active = status === 'running' || status === 'needs-you';
  view.stop.hidden = !active;
  if (status !== 'needs-you') view.ask.hidden = true;
}

function createRunView(runId: string, prompt: string): RunView {
  const root = document.createElement('li');
  root.className = 'run';

  const head = document.createElement('div');
  head.className = 'run-head';
  const title = document.createElement('div');
  title.className = 'run-title';
  const promptText = document.createElement('p');
  promptText.className = 'run-prompt';
  promptText.textContent = prompt;
  const control = document.createElement('p');
  control.className = 'control';
  title.append(promptText, control);
  const stop = document.createElement('button');
  stop.type = 'button';
  stop.textContent = 'Stop';
  head.append(title, stop);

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
  const view: RunView = { root, control, stop, steps, ask, question, answer, error };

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

  runViews.set(runId, view);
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
  refreshGroups();
}

function applyUpdate(update: RunUpdate): void {
  if (update.revision <= runsRevision) return;
  runsRevision = update.revision;
  if (update.removedId !== undefined) {
    runViews.get(update.removedId)?.root.remove();
    runViews.delete(update.removedId);
    refreshGroups();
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
