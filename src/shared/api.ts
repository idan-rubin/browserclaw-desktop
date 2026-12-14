export interface CodexSharingState {
  sharing: boolean;
  url?: string;
}

export interface CodexPagePreview {
  id: string;
  title: string;
  text: string;
}

export type AgentBrowserState =
  { running: false } | { running: true; control: 'agent' | 'user'; agentConnected: boolean };

export type SetupFormat = 'json' | 'stdio' | 'claude' | 'codex' | 'grok';

export interface BrowserclawApi {
  getCodexState(): Promise<CodexSharingState>;
  previewCodexPage(url: string): Promise<CodexPagePreview>;
  discardCodexPreview(previewId: string): Promise<void>;
  shareCodexPage(previewId: string): Promise<CodexSharingState>;
  stopCodexSharing(): Promise<CodexSharingState>;
  copyAgentSetup(format: SetupFormat): Promise<void>;
  getAgentBrowserState(): Promise<AgentBrowserState>;
  openAgentBrowser(): Promise<AgentBrowserState>;
  closeAgentBrowser(): Promise<AgentBrowserState>;
  takeControl(): Promise<AgentBrowserState>;
  handBack(): Promise<AgentBrowserState>;
  onAgentBrowserState(listener: (state: AgentBrowserState) => void): void;
}

export interface TabState {
  id: number;
  title: string;
  favicon?: string;
  loading: boolean;
}

export interface WindowFrame {
  width: number;
  radius: number;
}

export interface FindState {
  current: number;
  total: number;
}

export interface WindowState {
  agent: boolean;
  mac: boolean;
  fullscreen: boolean;
  frame: WindowFrame;
  find?: FindState;
  tabs: TabState[];
  activeId: number;
  activeContentsId: number;
  address: string;
  secure: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  bookmarkable: boolean;
  bookmarked: boolean;
  agentBrowser: AgentBrowserState;
}

export type WindowCommand =
  | { type: 'new-tab' }
  | { type: 'select-tab'; id: number }
  | { type: 'tab-menu'; id: number }
  | { type: 'close-tab'; id: number }
  | { type: 'move-tab'; id: number; index: number }
  | { type: 'find'; text: string; forward: boolean; again: boolean }
  | { type: 'close-find' }
  | { type: 'navigate'; text: string }
  | { type: 'back' }
  | { type: 'forward' }
  | { type: 'reload' }
  | { type: 'stop' }
  | { type: 'focus-page' }
  | { type: 'toggle-bookmark' }
  | { type: 'open-agents' }
  | { type: 'take-control' }
  | { type: 'hand-back' };

export interface WindowApi {
  getState(): Promise<WindowState>;
  run(command: WindowCommand): void;
  onState(listener: (state: WindowState) => void): void;
  onFocusAddress(listener: () => void): void;
  onFocusFind(listener: () => void): void;
}
