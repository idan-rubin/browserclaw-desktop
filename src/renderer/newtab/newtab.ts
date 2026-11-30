import { resolveAddress } from '../../shared/address.js';

interface Tile {
  url: string;
  title: string;
  favicon?: string;
}

function tilesFromAddress(): Tile[] {
  try {
    const listed: unknown = JSON.parse(new URLSearchParams(location.search).get('tiles') ?? '[]');
    if (!Array.isArray(listed)) return [];
    return listed.filter((tile): tile is Tile => {
      const { url, title } = tile as Partial<Tile>;
      return typeof url === 'string' && /^https?:\/\//.test(url) && typeof title === 'string';
    });
  } catch {
    return [];
  }
}

function draw(tile: Tile): HTMLAnchorElement {
  const link = document.createElement('a');
  link.className = 'tile';
  link.href = tile.url;
  link.title = tile.title;
  const icon = document.createElement('span');
  icon.className = 'icon';
  const initial = new URL(tile.url).hostname.replace(/^www\./, '').charAt(0);
  if (typeof tile.favicon === 'string' && /^(?:https?:|data:image\/)/.test(tile.favicon)) {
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

document.getElementById('tiles')?.append(...tilesFromAddress().map(draw));
document.getElementById('search')?.addEventListener('submit', (event) => {
  event.preventDefault();
  const query = document.getElementById('query');
  const url = query instanceof HTMLInputElement ? resolveAddress(query.value) : undefined;
  if (url !== undefined) location.assign(url);
});
