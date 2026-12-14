import { useState } from 'preact/hooks';
import type { TabState } from '../../shared/api';
import { api, command } from './api';
import { CROSS, Icon } from './icons';

const DRAG_THRESHOLD = 6;
const GLOBE =
  'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM4 12h16M12 4c2.4 2.2 3.6 4.9 3.6 8s-1.2 5.8-3.6 8c-2.4-2.2-3.6-4.9-3.6-8s1.2-5.8 3.6-8z';

function Favicon({ tab }: { tab: TabState }) {
  const [failed, setFailed] = useState(false);
  if (tab.loading) return <span class="spinner" />;
  if (tab.favicon === undefined || failed) return <Icon path={GLOBE} className="favicon" />;
  return (
    <img
      class="favicon"
      alt=""
      src={tab.favicon}
      onError={() => {
        setFailed(true);
      }}
    />
  );
}

interface Drag {
  id: number;
  index: number;
}

function orderedTabs(tabs: TabState[], drag: Drag | undefined) {
  if (drag === undefined) return tabs;
  const moving = tabs.find((tab) => tab.id === drag.id);
  if (moving === undefined) return tabs;
  const ordered = tabs.filter((tab) => tab !== moving);
  ordered.splice(drag.index, 0, moving);
  return ordered;
}

export function Tabs({ tabs, activeId }: { tabs: TabState[]; activeId: number }) {
  const [drag, setDrag] = useState<Drag>();

  function select(item: HTMLElement, id: number, origin: number) {
    api.run({ type: 'select-tab', id });
    const list = item.parentElement;
    if (list === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    let index: number | undefined;
    const move = (event: PointerEvent) => {
      if (index === undefined && Math.abs(event.clientX - origin) < DRAG_THRESHOLD) return;
      let next = 0;
      for (const other of list.children) {
        if (other === item) continue;
        const box = other.getBoundingClientRect();
        if (event.clientX < box.left + box.width / 2) break;
        next++;
      }
      if (next !== index) setDrag({ id, index: next });
      index = next;
    };
    const drop = () => {
      controller.abort();
      if (index === undefined) return;
      setDrag(undefined);
      if (item.isConnected) api.run({ type: 'move-tab', id, index });
    };
    window.addEventListener('pointermove', move, { signal });
    window.addEventListener('pointerup', drop, { signal });
    window.addEventListener('pointercancel', drop, { signal });
  }

  return (
    <div class="tabs" id="tabs" role="tablist" aria-label="Tabs">
      {orderedTabs(tabs, drag).map((tab) => (
        <div
          key={tab.id}
          class={drag?.id === tab.id ? 'tab dragging' : 'tab'}
          role="tab"
          tabIndex={-1}
          aria-selected={tab.id === activeId}
          title={tab.title}
          onPointerDown={(event) => {
            if (event.button === 0 && !event.ctrlKey) select(event.currentTarget, tab.id, event.clientX);
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            api.run({ type: 'tab-menu', id: tab.id });
          }}
          onAuxClick={(event) => {
            if (event.button === 1) api.run({ type: 'close-tab', id: tab.id });
          }}
        >
          <Favicon key={tab.loading ? 'loading' : tab.favicon} tab={tab} />
          <span class="title">{tab.title}</span>
          <button
            type="button"
            class="close"
            title="Close Tab"
            aria-label="Close Tab"
            onPointerDown={(event) => {
              event.stopPropagation();
            }}
            onClick={command({ type: 'close-tab', id: tab.id })}
          >
            <Icon path={CROSS} />
          </button>
        </div>
      ))}
    </div>
  );
}
