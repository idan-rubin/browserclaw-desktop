import { resolveAddress } from '../../shared/address.js';
import type { TabState, WindowApi, WindowState } from '../../shared/api';

declare global {
  interface Window {
    browserclawWindow: WindowApi;
  }
}

const api = window.browserclawWindow;
const SVG = 'http://www.w3.org/2000/svg';
const GLOBE =
  'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM4 12h16M12 4c2.4 2.2 3.6 4.9 3.6 8s-1.2 5.8-3.6 8c-2.4-2.2-3.6-4.9-3.6-8s1.2-5.8 3.6-8z';
const CROSS = 'M6 6l12 12M18 6L6 18';

function element<T extends HTMLElement>(id: string, type: new () => T): T {
  const found = document.getElementById(id);
  if (!(found instanceof type)) throw new Error(`Missing element #${id}`);
  return found;
}

function drawing(path: string, className?: string): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  if (className !== undefined) svg.setAttribute('class', className);
  const shape = document.createElementNS(SVG, 'path');
  shape.setAttribute('d', path);
  svg.append(shape);
  return svg;
}

const tabs = element('tabs', HTMLDivElement);
const address = element('address', HTMLInputElement);
const form = element('address-form', HTMLFormElement);
const back = element('back', HTMLButtonElement);
const forward = element('forward', HTMLButtonElement);
const reload = element('reload', HTMLButtonElement);
const bookmark = element('bookmark', HTMLButtonElement);
const agent = element('agent', HTMLDivElement);
const agentStatus = element('agent-status', HTMLSpanElement);
const takeControl = element('window-take-control', HTMLButtonElement);
const handBack = element('window-hand-back', HTMLButtonElement);
const agentBadge = element('agent-badge', HTMLSpanElement);
const extensions = element('extensions', HTMLElement);
const findForm = element('find-form', HTMLFormElement);
const findInput = element('find', HTMLInputElement);
const findCount = element('find-count', HTMLSpanElement);
const DRAG_THRESHOLD = 6;

const drawn = new Map<number, HTMLElement>();
let shown: WindowState | undefined;
let editing = false;
let draft: { text: string; over: string } | undefined;
let dragging = false;

function drag(item: HTMLElement, id: number, origin: number): void {
  const move = (event: PointerEvent): void => {
    if (!dragging && Math.abs(event.clientX - origin) < DRAG_THRESHOLD) return;
    dragging = true;
    item.classList.add('dragging');
    const before = [...tabs.children].find((other) => {
      if (other === item) return false;
      const box = other.getBoundingClientRect();
      return event.clientX < box.left + box.width / 2;
    });
    if ((before ?? null) !== item.nextElementSibling) tabs.insertBefore(item, before ?? null);
  };
  const drop = (): void => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', drop);
    window.removeEventListener('pointercancel', drop);
    item.classList.remove('dragging');
    if (!dragging) return;
    dragging = false;
    api.run({ type: 'move-tab', id, index: [...tabs.children].indexOf(item) });
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', drop);
  window.addEventListener('pointercancel', drop);
}

function mark(tab: TabState): Element {
  if (tab.loading) {
    const spinner = document.createElement('span');
    spinner.className = 'spinner';
    return spinner;
  }
  if (tab.favicon === undefined) return drawing(GLOBE, 'favicon');
  const image = document.createElement('img');
  image.className = 'favicon';
  image.alt = '';
  image.src = tab.favicon;
  image.addEventListener('error', () => {
    image.replaceWith(drawing(GLOBE, 'favicon'));
  });
  return image;
}

function draw(tab: TabState): HTMLElement {
  const item = document.createElement('div');
  item.className = 'tab';
  item.setAttribute('role', 'tab');
  item.tabIndex = -1;
  item.dataset.mark = '';
  const title = document.createElement('span');
  title.className = 'title';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'close';
  close.title = 'Close Tab';
  close.setAttribute('aria-label', 'Close Tab');
  close.append(drawing(CROSS));
  item.append(title, close);
  item.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || close.contains(event.target as Node)) return;
    api.run({ type: 'select-tab', id: tab.id });
    drag(item, tab.id, event.clientX);
  });
  item.addEventListener('auxclick', (event) => {
    if (event.button === 1) api.run({ type: 'close-tab', id: tab.id });
  });
  close.addEventListener('click', () => {
    api.run({ type: 'close-tab', id: tab.id });
  });
  return item;
}

function renderTabs(state: WindowState): void {
  const live = new Set(state.tabs.map((tab) => tab.id));
  for (const [id, item] of drawn) {
    if (live.has(id)) continue;
    item.remove();
    drawn.delete(id);
  }
  state.tabs.forEach((tab, index) => {
    let item = drawn.get(tab.id);
    if (item === undefined) {
      item = draw(tab);
      drawn.set(tab.id, item);
    }
    if (!dragging && tabs.children[index] !== item) tabs.insertBefore(item, tabs.children[index] ?? null);
    item.setAttribute('aria-selected', String(tab.id === state.activeId));
    item.title = tab.title;
    const title = item.querySelector('.title');
    if (title !== null && title.textContent !== tab.title) title.textContent = tab.title;
    const wanted = tab.loading ? 'loading' : (tab.favicon ?? 'none');
    if (item.dataset.mark !== wanted) {
      item.dataset.mark = wanted;
      item.querySelector('.favicon, .spinner')?.remove();
      item.prepend(mark(tab));
    }
  });
}

function renderAgent(state: WindowState): void {
  const browser = state.agentBrowser;
  const visible = state.agent && browser.running;
  agent.hidden = !visible;
  agentBadge.hidden = !state.agent;
  if (!visible) return;
  const mine = browser.control === 'user';
  takeControl.hidden = mine;
  handBack.hidden = !mine;
  if (mine) agentStatus.textContent = 'You have control';
  else agentStatus.textContent = browser.agentConnected ? 'Agent connected' : 'Agent access enabled';
}

function renderFind(state: WindowState): void {
  const found = state.find;
  if (findForm.hidden !== (found === undefined)) {
    findForm.hidden = found === undefined;
    if (found === undefined) findInput.value = '';
  }
  if (found === undefined || findInput.value === '') findCount.textContent = '';
  else if (found.total === 0) findCount.textContent = 'No matches';
  else findCount.textContent = `${String(found.current)} of ${String(found.total)}`;
}

function seek(forward: boolean, again: boolean): void {
  api.run({ type: 'find', text: findInput.value, forward, again });
}

function renderExtensions(state: WindowState): void {
  extensions.hidden = state.agent || state.activeContentsId < 0;
  if (state.activeContentsId < 0) extensions.removeAttribute('tab');
  else {
    const tab = String(state.activeContentsId);
    if (extensions.getAttribute('tab') === tab) return;
    extensions.setAttribute('tab', tab);
    for (const action of extensions.shadowRoot?.querySelectorAll('button') ?? []) action.setAttribute('tab', tab);
  }
}

function render(state: WindowState): void {
  const switched = shown?.activeId !== state.activeId;
  shown = state;
  document.body.classList.toggle('mac', state.mac);
  document.body.classList.toggle('fullscreen', state.fullscreen);
  document.body.style.setProperty('--frame-width', `${String(state.frame.width)}px`);
  document.body.style.setProperty('--frame-radius', `${String(state.frame.radius)}px`);
  document.body.classList.toggle('loading', state.loading);
  renderTabs(state);
  renderExtensions(state);
  if (switched) draft = undefined;
  if (switched || !editing) {
    editing = false;
    address.value = state.address;
  }
  document.body.classList.toggle('secure', !editing && state.secure);
  back.disabled = !state.canGoBack;
  forward.disabled = !state.canGoForward;
  reload.title = state.loading ? 'Stop' : 'Reload';
  reload.setAttribute('aria-label', reload.title);
  bookmark.hidden = !state.bookmarkable;
  bookmark.setAttribute('aria-pressed', String(state.bookmarked));
  renderAgent(state);
  renderFind(state);
}

function act(button: HTMLButtonElement, run: () => void): void {
  button.addEventListener('click', run);
}

act(element('new-tab', HTMLButtonElement), () => {
  api.run({ type: 'new-tab' });
});
act(back, () => {
  api.run({ type: 'back' });
});
act(forward, () => {
  api.run({ type: 'forward' });
});
act(reload, () => {
  api.run({ type: shown?.loading === true ? 'stop' : 'reload' });
});
act(bookmark, () => {
  api.run({ type: 'toggle-bookmark' });
});
act(element('open-agents', HTMLButtonElement), () => {
  api.run({ type: 'open-agents' });
});
act(takeControl, () => {
  api.run({ type: 'take-control' });
});
act(handBack, () => {
  api.run({ type: 'hand-back' });
});

address.addEventListener('input', () => {
  address.removeAttribute('aria-invalid');
  editing = true;
  document.body.classList.remove('secure');
});
address.addEventListener('focus', () => {
  if (draft?.over === (shown?.address ?? '')) {
    editing = true;
    address.value = draft.text;
    document.body.classList.remove('secure');
  }
  draft = undefined;
  address.select();
});
address.addEventListener('blur', () => {
  address.removeAttribute('aria-invalid');
  const over = shown?.address ?? '';
  if (editing && address.value !== over) draft = { text: address.value, over };
  editing = false;
  address.value = over;
  document.body.classList.toggle('secure', shown?.secure === true);
});
address.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  editing = false;
  address.value = shown?.address ?? '';
  address.blur();
  api.run({ type: 'focus-page' });
});
form.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = address.value.trim();
  if (text === '') return;
  if (resolveAddress(text) === undefined) {
    address.setAttribute('aria-invalid', 'true');
    return;
  }
  editing = false;
  address.blur();
  api.run({ type: 'navigate', text });
});

function attend(): void {
  document.body.classList.toggle('focused', document.hasFocus());
}

window.addEventListener('focus', attend);
window.addEventListener('blur', attend);
attend();

findInput.addEventListener('input', () => {
  seek(true, false);
});
findInput.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') api.run({ type: 'close-find' });
  if (event.key !== 'Enter') return;
  event.preventDefault();
  seek(!event.shiftKey, true);
});
findForm.addEventListener('submit', (event) => {
  event.preventDefault();
});
act(element('find-previous', HTMLButtonElement), () => {
  seek(false, true);
});
act(element('find-next', HTMLButtonElement), () => {
  seek(true, true);
});
act(element('find-close', HTMLButtonElement), () => {
  api.run({ type: 'close-find' });
});

api.onState(render);
api.onFocusFind(() => {
  findForm.hidden = false;
  findInput.focus();
  findInput.select();
});
api.onFocusAddress(() => {
  address.focus();
  address.select();
});
void api.getState().then(render);
