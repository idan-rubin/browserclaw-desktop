export type ProviderId = 'anthropic' | 'openai' | 'gemini';

export interface ModelOption {
  value: string;
  label: string;
}

export interface ProviderOption {
  value: ProviderId;
  label: string;
  models: ModelOption[];
}

export interface PublicSettings {
  provider: ProviderId;
  model: string;
  hasApiKey: boolean;
  keyStorage: 'keychain' | 'memory';
}

export interface SettingsUpdate {
  provider: ProviderId;
  model: string;
  // Omitted: keep the saved key.
  apiKey?: string;
}

export type ServiceState = { status: 'starting' } | { status: 'ready' } | { status: 'failed'; error: string };

export interface AppState {
  version: string;
  service: ServiceState;
  providers: ProviderOption[];
  settings: PublicSettings;
  runs: RunsState;
}

export interface StartRunRequest {
  prompt: string;
  url?: string;
}

export interface StartRunResult {
  runId: string;
}

export interface CodexSharingState {
  sharing: boolean;
  url?: string;
}

export type RunStatus = 'running' | 'needs-you' | 'done' | 'failed' | 'stopped';
export type EndedRunStatus = Exclude<RunStatus, 'running' | 'needs-you'>;

export interface RunSnapshot {
  runId: string;
  prompt: string;
  status: RunStatus;
  steps: { text: string; kind?: 'action' | 'problem' }[];
  question?: string;
  answer?: string;
  error?: string;
}

export interface RunsState {
  revision: number;
  busy: boolean;
  runs: RunSnapshot[];
}

export interface RunUpdate {
  revision: number;
  busy: boolean;
  run?: RunSnapshot;
  removedId?: string;
}

export interface KeelaApi {
  getState(): Promise<AppState>;
  getCodexState(): Promise<CodexSharingState>;
  shareCodexPage(url: string): Promise<CodexSharingState>;
  stopCodexSharing(): Promise<CodexSharingState>;
  copyCodexCommand(): Promise<void>;
  saveSettings(update: SettingsUpdate): Promise<PublicSettings>;
  startRun(request: StartRunRequest): Promise<StartRunResult>;
  respond(runId: string, text: string): Promise<void>;
  stopRun(runId: string): Promise<void>;
  cleanUp(status: EndedRunStatus): Promise<void>;
  onRunUpdate(listener: (update: RunUpdate) => void): () => void;
  onServiceState(listener: (state: ServiceState) => void): () => void;
}
