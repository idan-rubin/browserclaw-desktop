import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { resolveAddress } from '../../shared/address';
import { isStoredIcon } from '../../shared/favicon';
import { Brand } from '../brand';

interface Tile {
  url: string;
  title: string;
  favicon?: unknown;
}

async function bookmarkTiles(): Promise<Tile[]> {
  const reply = await fetch('tiles.json');
  const listed: unknown = await reply.json();
  if (!Array.isArray(listed)) return [];
  return listed.filter((tile: unknown): tile is Tile => {
    if (typeof tile !== 'object' || tile === null || !('url' in tile) || !('title' in tile)) return false;
    const { url, title } = tile;
    return typeof url === 'string' && /^https?:\/\//.test(url) && URL.canParse(url) && typeof title === 'string';
  });
}

function BookmarkTile({ tile }: { tile: Tile }) {
  const [failed, setFailed] = useState(false);
  return (
    <a class="tile" href={tile.url} title={tile.title}>
      <span class="icon">
        {!failed && isStoredIcon(tile.favicon) ? (
          <img
            alt=""
            src={tile.favicon}
            onError={() => {
              setFailed(true);
            }}
          />
        ) : (
          new URL(tile.url).hostname.replace(/^www\./, '').charAt(0)
        )}
      </span>
      <span class="name">{tile.title}</span>
    </a>
  );
}

function Bookmarks() {
  const [tiles, setTiles] = useState<Tile[]>([]);
  useEffect(() => {
    void bookmarkTiles().then(setTiles, () => {
      console.warn('Could not load bookmarks.');
    });
  }, []);

  return (
    <nav class="tiles" id="tiles" aria-label="Bookmarks">
      {tiles.map((tile) => (
        <BookmarkTile key={tile.url} tile={tile} />
      ))}
    </nav>
  );
}

function AddressForm() {
  const input = useRef<HTMLInputElement>(null);

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    const address = input.current;
    if (address === null) return;
    const url = resolveAddress(address.value);
    if (url === undefined || url.startsWith('file:')) {
      address.setCustomValidity(
        url === undefined ? 'Enter a website address.' : 'Open local files in the address bar.',
      );
      address.reportValidity();
      return;
    }
    location.assign(url);
  }

  return (
    <form id="address-form" onSubmit={submit}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <ellipse cx="12" cy="12" rx="4" ry="9" />
        <path d="M3 12h18" />
      </svg>
      <input
        ref={input}
        id="address"
        type="text"
        inputmode="url"
        spellcheck={false}
        autocomplete="off"
        autocapitalize="off"
        aria-label="Website address"
        placeholder="Enter a website address"
        onInput={(event) => {
          event.currentTarget.setCustomValidity('');
        }}
      />
    </form>
  );
}

function NewTab() {
  return (
    <main>
      <Brand />
      <AddressForm />
      <Bookmarks />
    </main>
  );
}

render(<NewTab />, document.body);
