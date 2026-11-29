export interface CodexSharingState {
  sharing: boolean;
  url?: string;
}

export type AgentBrowserState =
  { running: false } | { running: true; control: 'agent' | 'user'; agentConnected: boolean };

export interface KeelaApi {
  getCodexState(): Promise<CodexSharingState>;
  shareCodexPage(url: string): Promise<CodexSharingState>;
  stopCodexSharing(): Promise<CodexSharingState>;
  copyCodexCommand(): Promise<void>;
  getAgentBrowserState(): Promise<AgentBrowserState>;
  openAgentBrowser(): Promise<AgentBrowserState>;
  closeAgentBrowser(): Promise<AgentBrowserState>;
  takeControl(): Promise<AgentBrowserState>;
  handBack(): Promise<AgentBrowserState>;
  onAgentBrowserState(listener: (state: AgentBrowserState) => void): void;
}
