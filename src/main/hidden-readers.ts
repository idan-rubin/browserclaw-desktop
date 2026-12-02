import type { Session } from 'electron';

const open = new Set<{ session: Session; origin: string }>();
const site = (address: string | undefined): string => URL.parse(address ?? '')?.origin ?? '';

// Counts a hidden reader on the address's site until the returned function is called.
export function hiddenReaderOpened(session: Session, address: string): () => void {
  const reading = { session, origin: site(address) };
  open.add(reading);
  return () => {
    open.delete(reading);
  };
}

// Chromium names no page when it checks notifications or a cross-origin frame,
// so a hidden reader open on the same site could be the one asking.
export const hiddenReaderOn = (session: Session, ...addresses: (string | undefined)[]): boolean =>
  [...open].some(
    (reader) => reader.session === session && addresses.some((address) => site(address) === reader.origin),
  );
