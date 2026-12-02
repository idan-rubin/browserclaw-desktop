export interface ChromeSession {
  send(text: string): void;
  close(): void;
}

type Discovery = 'Browser.getVersion' | 'Target.getTargets';

export interface ChromeTransport {
  query(method: Discovery): Promise<Record<string, unknown>>;
  connect(onMessage: (text: string) => void, onClose: () => void, targetId?: string): Promise<ChromeSession>;
}

export const MAX_CDP_MESSAGE_BYTES = 16 * 1024 * 1024;
export const MAX_CDP_REPLY_BYTES = 100 * 1024 * 1024;
