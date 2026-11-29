export interface CodexSharingState {
  sharing: boolean;
  url?: string;
}

export interface KeelaApi {
  getCodexState(): Promise<CodexSharingState>;
  shareCodexPage(url: string): Promise<CodexSharingState>;
  stopCodexSharing(): Promise<CodexSharingState>;
  copyCodexCommand(): Promise<void>;
}
