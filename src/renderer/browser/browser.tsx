import { createRef, h, render } from 'preact';
import type { RefObject } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import type { AgentBrowserState, WindowState } from '../../shared/api';
import { AgentActions } from '../agent-actions';
import { AddressBar } from './address-bar';
import { api, command } from './api';
import { FindBar } from './find-bar';
import { CROSS, Icon, IconButton } from './icons';
import { Tabs } from './tabs';

const address = createRef<HTMLInputElement>();
const find = createRef<HTMLInputElement>();

function AgentStatus({ state }: { state: AgentBrowserState }) {
  if (!state.running) return null;
  const status =
    state.control === 'user' ? 'You have control' : state.agentConnected ? 'Agent connected' : 'Agent access enabled';
  return (
    <div class="agent" id="agent">
      <span id="agent-status" role="status">
        {status}
      </span>
      <AgentActions
        toolbar
        state={state}
        onTake={command({ type: 'take-control' })}
        onHandBack={command({ type: 'hand-back' })}
      />
    </div>
  );
}

function Extensions({ contentsId }: { contentsId: number }) {
  const list = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = list.current;
    if (element === null) return;
    if (contentsId < 0) {
      element.removeAttribute('tab');
      return;
    }
    // Update existing buttons synchronously, before the extension list fetches new state.
    const tab = String(contentsId);
    element.setAttribute('tab', tab);
    for (const action of element.shadowRoot?.querySelectorAll('button') ?? []) action.setAttribute('tab', tab);
  }, [contentsId]);

  return h('browser-action-list', {
    ref: list,
    id: 'extensions',
    partition: 'persist:browser',
    alignment: 'bottom left',
    hidden: contentsId < 0,
  });
}

function Toolbar({ state }: { state: WindowState }) {
  return (
    <div class="window">
      <div class="strip">
        <Tabs tabs={state.tabs} activeId={state.activeId} />
        <IconButton id="new-tab" title="New Tab" onClick={command({ type: 'new-tab' })}>
          <Icon path="M12 5v14M5 12h14" />
        </IconButton>
        <div class="grip" />
        <span class="badge" id="agent-badge" hidden={!state.agent}>
          Agent window
        </span>
      </div>
      <div class="bar">
        <IconButton id="back" title="Back" disabled={!state.canGoBack} onClick={command({ type: 'back' })}>
          <Icon path="M19 12H6M11 6l-6 6 6 6" />
        </IconButton>
        <IconButton id="forward" title="Forward" disabled={!state.canGoForward} onClick={command({ type: 'forward' })}>
          <Icon path="M5 12h13M13 6l6 6-6 6" />
        </IconButton>
        <IconButton
          id="reload"
          title={state.loading ? 'Stop' : 'Reload'}
          onClick={command({ type: state.loading ? 'stop' : 'reload' })}
        >
          <Icon className="when-idle" path="M19 12a7 7 0 1 1-2.1-5M19 4.5V8h-3.5" />
          <Icon className="when-loading" path={CROSS} />
        </IconButton>
        <AddressBar state={state} input={address} />
        {state.agent && <AgentStatus state={state.agentBrowser} />}
        <Extensions contentsId={state.agent ? -1 : state.activeContentsId} />
        <IconButton id="open-agents" title="Agents" onClick={command({ type: 'open-agents' })}>
          <Icon path="M11 4l1.7 4.8L17.5 10.5l-4.8 1.7L11 17l-1.7-4.8L4.5 10.5l4.8-1.7zM18.5 15l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z" />
        </IconButton>
      </div>
      {state.find !== undefined && <FindBar found={state.find} input={find} />}
    </div>
  );
}

// Electron can request focus before the first state or the new find bar arrives.
let pendingFocus: RefObject<HTMLInputElement> | undefined;
function focus(field: RefObject<HTMLInputElement>) {
  pendingFocus = field.current === null ? field : undefined;
  field.current?.focus();
  field.current?.select();
}

function show(state: WindowState) {
  document.body.classList.toggle('mac', state.mac);
  document.body.classList.toggle('fullscreen', state.fullscreen);
  document.body.classList.toggle('loading', state.loading);
  document.body.style.setProperty('--frame-width', `${String(state.frame.width)}px`);
  document.body.style.setProperty('--frame-radius', `${String(state.frame.radius)}px`);
  render(<Toolbar state={state} />, document.body);
  if (pendingFocus !== undefined) focus(pendingFocus);
}

function attend() {
  document.body.classList.toggle('focused', document.hasFocus());
}

window.addEventListener('focus', attend);
window.addEventListener('blur', attend);
attend();

api.onFocusAddress(() => {
  focus(address);
});
api.onFocusFind(() => {
  focus(find);
});
api.onState(show);
void api.getState().then((initial) => {
  if (address.current === null) show(initial);
});
