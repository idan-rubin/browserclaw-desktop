import { resolveAddress } from '../../shared/address.js';
import { isStoredIcon } from '../../shared/favicon.js';

interface Tile {
  url: string;
  title: string;
  favicon?: string;
}

async function bookmarkTiles(): Promise<Tile[]> {
  const reply = await fetch('tiles.json');
  const listed: unknown = await reply.json();
  if (!Array.isArray(listed)) return [];
  return listed.filter((tile): tile is Tile => {
    const { url, title } = tile as Partial<Tile>;
    return typeof url === 'string' && /^https?:\/\//.test(url) && typeof title === 'string';
  });
}

function draw(tile: Tile): HTMLAnchorElement {
  const link = document.createElement('a');
  link.className = 'tile';
  link.href = tile.url;
  link.title = tile.title;
  const icon = document.createElement('span');
  icon.className = 'icon';
  const initial = new URL(tile.url).hostname.replace(/^www\./, '').charAt(0);
  if (isStoredIcon(tile.favicon)) {
    const image = document.createElement('img');
    image.alt = '';
    image.src = tile.favicon;
    image.addEventListener('error', () => {
      icon.textContent = initial;
    });
    icon.append(image);
  } else {
    icon.textContent = initial;
  }
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = tile.title;
  link.append(icon, name);
  return link;
}

void bookmarkTiles().then((tiles) => {
  document.getElementById('tiles')?.append(...tiles.map(draw));
});
const address = document.getElementById('address') as HTMLInputElement;
address.addEventListener('input', () => {
  address.setCustomValidity('');
});
address.form?.addEventListener('submit', (event) => {
  event.preventDefault();
  const url = resolveAddress(address.value);
  if (url === undefined || url.startsWith('file:')) {
    address.setCustomValidity(url === undefined ? 'Enter a website address.' : 'Open local files in the address bar.');
    address.reportValidity();
    return;
  }
  location.assign(url);
});
