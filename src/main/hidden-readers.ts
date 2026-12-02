import type { Session } from 'electron';

const open = new Set<{ session: Session; origin: string }>();
const site = (address: string | undefined): string => URL.parse(address ?? '')?.origin ?? '';

export function hiddenReaderOpened(session: Session, address: string): () => void {
  const reading = { session, origin: site(address) };
  open.add(reading);
  return () => {
    open.delete(reading);
  };
}

export const hiddenReaderOn = (session: Session, ...addresses: (string | undefined)[]): boolean =>
  [...open].some(
    (reader) => reader.session === session && addresses.some((address) => site(address) === reader.origin),
  );
