const open: string[] = [];
const site = (address: string | undefined): string => URL.parse(address ?? '')?.origin ?? '';

// Counts a hidden reader on the address's site until the returned function is called.
export function hiddenReaderOpened(address: string): () => void {
  const reading = site(address);
  open.push(reading);
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    open.splice(open.indexOf(reading), 1);
  };
}

// Chromium names no page when it checks notifications or a cross-origin frame,
// so a hidden reader open on the same site could be the one asking.
export const hiddenReaderOn = (...addresses: (string | undefined)[]): boolean =>
  addresses.some((address) => open.includes(site(address)));
