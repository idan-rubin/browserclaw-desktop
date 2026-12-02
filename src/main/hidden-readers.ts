import type { Session } from 'electron';

const open = new Set<{ session: Session; origins: Set<string> }>();
const site = (address: string | undefined): string => URL.parse(address ?? '')?.origin ?? '';

export function hiddenReaderOpened(session: Session, address: string) {
  const reading = { session, origins: new Set([site(address)]) };
  open.add(reading);
  return {
    trackFrame: ({ isMainFrame, url }: { isMainFrame: boolean; url: string }): void => {
      if (!isMainFrame) reading.origins.add(site(url));
    },
    close: (): void => {
      open.delete(reading);
    },
  };
}

export const hiddenReaderOn = (session: Session, ...addresses: (string | undefined)[]): boolean =>
  [...open].some(
    (reader) => reader.session === session && addresses.some((address) => reader.origins.has(site(address))),
  );
