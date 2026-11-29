// Types shared by the main process, the preload bridge and the renderer.
// Types only: nothing in this file exists at runtime.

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

/** Settings as the renderer sees them. The API key itself never leaves the main process. */
export interface PublicSettings {
  provider: ProviderId;
  model: string;
  hasApiKey: boolean;
  /** Where the key is kept: the OS keychain, or memory only when no keychain is available. */
  keyStorage: 'keychain' | 'memory';
}

export interface SettingsUpdate {
  provider: ProviderId;
  model: string;
  /** Omit to keep the key already saved for this provider. */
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

/** The API the preload script exposes to the renderer as `window.browserclaw`. */
export interface DesktopApi {
  getState(): Promise<AppState>;
  getCodexState(): Promise<CodexSharingState>;
  shareCodexPage(url: string): Promise<CodexSharingState>;
  stopCodexSharing(): Promise<CodexSharingState>;
  copyCodexCommand(): Promise<void>;
  saveSettings(update: SettingsUpdate): Promise<PublicSettings>;
  startRun(request: StartRunRequest): Promise<StartRunResult>;
  respond(runId: string, text: string): Promise<void>;
  stopRun(runId: string): Promise<void>;
  onRunUpdate(listener: (update: RunUpdate) => void): () => void;
  onServiceState(listener: (state: ServiceState) => void): () => void;
}
