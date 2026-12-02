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

export function discoveryTarget(target: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (target === undefined || (typeof target.url === 'string' && target.url.length > 16_384)) return undefined;
  return typeof target.title === 'string' && target.title.length > 512
    ? { ...target, title: target.title.slice(0, 512) }
    : target;
}
