import { render } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { AgentBrowserState, BrowserclawApi, CodexPagePreview, CodexSharingState } from '../shared/api';
import { AgentActions } from './agent-actions';
import { Brand } from './brand';

declare global {
  interface Window {
    browserclaw: BrowserclawApi;
  }
}

const api = window.browserclaw;
const suggested = new URLSearchParams(location.search).get('page') ?? '';

function messageOf(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
}

function CodexSetup() {
  const [copying, setCopying] = useState(false);
  const [status, setStatus] = useState('');

  async function copy(): Promise<void> {
    setCopying(true);
    setStatus('');
    try {
      await api.copyCodexCommand();
      setStatus('Copied. Paste into Terminal to register browserclaw with Codex.');
    } catch (err) {
      setStatus(messageOf(err));
    } finally {
      setCopying(false);
    }
  }

  return (
    <section class="card" aria-labelledby="setup-heading">
      <h2 id="setup-heading">Connect Codex</h2>
      <p class="hint">
        Install Node.js 22 or later. If you previously registered this app under another name, find it with{' '}
        <code>codex mcp list</code> and run <code>codex mcp remove OLD_NAME</code> with that name. Then copy and run the
        setup command in Terminal and start a new Codex session.
      </p>
      <div class="actions">
        <button id="copy-codex-command" type="button" disabled={copying} onClick={() => void copy()}>
          Copy setup command
        </button>
      </div>
      <p id="codex-copy-status" role="status" class="hint">
        {status}
      </p>
    </section>
  );
}

type Page =
  { sharing: false; url: string; preview?: CodexPagePreview } | { sharing: true; url: string; preview?: never };

function CodexSharing() {
  const [{ sharing, url, preview }, setPage] = useState<Page>({ sharing: false, url: suggested });
  const [status, setStatus] = useState('Checking sharing status…');
  const [error, setError] = useState('');
  const [phase, setPhase] = useState<'checking' | 'idle' | 'changing'>('checking');
  const pending = phase === 'changing';
  const revision = useRef(0);

  function update(state: CodexSharingState): void {
    setPage((current) => {
      if (state.sharing) return { sharing: true, url: state.url ?? current.url };
      return current.sharing ? { sharing: false, url: suggested } : current;
    });
    setStatus(
      state.sharing ? 'Sharing the copy you approved. Ask Codex to read it with browserclaw.' : 'Page sharing is off.',
    );
  }

  useLayoutEffect(() => {
    // A focus refresh must not overwrite a newer preview or sharing change.
    if (phase === 'changing') return;
    async function refresh(): Promise<void> {
      const request = ++revision.current;
      try {
        const state = await api.getCodexState();
        if (request === revision.current) update(state);
      } catch (err) {
        if (request === revision.current) setStatus(`Sharing status unavailable. ${messageOf(err)}`);
      } finally {
        if (request === revision.current) setPhase('idle');
      }
    }
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    if (phase === 'checking') void refresh();
    return () => {
      window.removeEventListener('focus', onFocus);
    };
  }, [phase]);

  async function changeSharing(action: 'preview' | 'approve' | 'stop'): Promise<void> {
    if (phase !== 'idle') return;
    revision.current++;
    setPhase('changing');
    setError('');
    try {
      if (action === 'preview') {
        setStatus('Loading preview…');
        const draft = await api.previewCodexPage(url.trim());
        setPage({ sharing: false, url, preview: draft });
        setStatus('Page sharing is off.');
      } else if (action === 'approve' && preview !== undefined) {
        setStatus('Starting to share…');
        update(await api.shareCodexPage(preview.id));
      } else if (action === 'stop') {
        setStatus('Stopping sharing…');
        update(await api.stopCodexSharing());
      }
    } catch (err) {
      if (preview !== undefined) setPage({ sharing: false, url });
      setError(messageOf(err));
      try {
        update(await api.getCodexState());
      } catch {
        setStatus('Sharing status unavailable.');
      }
    } finally {
      setPhase('idle');
    }
  }

  function discardPreview(nextUrl: string): void {
    if (preview !== undefined) {
      void api.discardCodexPreview(preview.id).catch((err: unknown) => {
        setError(messageOf(err));
      });
    }
    setPage({ sharing: false, url: nextUrl });
    setStatus('Page sharing is off.');
  }

  return (
    <form
      id="codex-form"
      class="card"
      aria-labelledby="sharing-heading"
      onSubmit={(event) => {
        event.preventDefault();
        if (!sharing && preview === undefined) void changeSharing('preview');
      }}
    >
      <h2 id="sharing-heading">Share a page with Codex</h2>
      <p class="hint" id="sharing-help">
        Preview opens the site with your sign-in. The site can make requests and save data as it loads. Review the full
        title and text before sharing the copy with Codex.
      </p>
      <label for="shared-url">Page URL</label>
      <input
        id="shared-url"
        type="url"
        placeholder="https://"
        spellcheck={false}
        required
        aria-describedby="sharing-help"
        value={url}
        readOnly={sharing || pending}
        onInput={(event) => {
          discardPreview(event.currentTarget.value);
        }}
      />
      <div class="actions">
        <button id="share-page" type="submit" disabled={phase !== 'idle'} hidden={sharing || preview !== undefined}>
          Preview page
        </button>
        <button
          id="stop-sharing"
          type="button"
          hidden={!sharing}
          disabled={pending}
          onClick={() => void changeSharing('stop')}
        >
          Stop sharing
        </button>
      </div>
      <section id="page-preview" aria-labelledby="preview-heading" hidden={preview === undefined}>
        <h3 id="preview-heading">Text Codex will receive</h3>
        <p id="preview-title">{preview?.title}</p>
        <pre id="preview-text">{preview?.text}</pre>
        <button id="approve-page" type="button" disabled={pending} onClick={() => void changeSharing('approve')}>
          Share this copy
        </button>{' '}
        <button
          id="discard-preview"
          type="button"
          disabled={pending}
          onClick={() => {
            discardPreview(url);
          }}
        >
          Discard preview
        </button>
      </section>
      <p id="sharing-status" role="status" class="hint">
        {status}
      </p>
      <p id="sharing-error" role="alert" class="error" hidden={error === ''}>
        {error}
      </p>
    </form>
  );
}

function describe(state: AgentBrowserState): string {
  if (!state.running) return 'The agent browser is closed.';
  if (state.control === 'user') return 'You have control. Codex can reconnect after you hand the browser back.';
  return state.agentConnected
    ? 'Codex is connected and can act in this browser.'
    : 'Agent access is enabled. Codex can discover open tabs and connect.';
}

const agentProgress = {
  getAgentBrowserState: 'Checking the agent browser…',
  openAgentBrowser: 'Opening the agent window…',
  takeControl: undefined,
  handBack: 'Handing the agent browser back…',
  closeAgentBrowser: 'Closing the agent window…',
};
type AgentAction = keyof typeof agentProgress;

function AgentBrowser() {
  const [state, setState] = useState<AgentBrowserState>({ running: false });
  const [status, setStatus] = useState(agentProgress.getAgentBrowserState);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<AgentAction | undefined>('getAgentBrowserState');
  const sequence = useRef(0);

  function update(next: AgentBrowserState): void {
    setState(next);
    setStatus(describe(next));
  }

  async function run(action: AgentAction): Promise<void> {
    const request = ++sequence.current;
    setPending(action);
    const progress = agentProgress[action];
    setError('');
    if (progress !== undefined) setStatus(progress);
    try {
      const next = await api[action]();
      if (request === sequence.current) update(next);
    } catch (err) {
      if (request !== sequence.current) return;
      try {
        const next = await api.getAgentBrowserState();
        if (request !== sequence.current) return;
        if (action !== 'handBack' || next.running) setError(messageOf(err));
        update(next);
      } catch {
        if (request === sequence.current) setStatus('Agent browser status unavailable.');
      }
    } finally {
      if (request === sequence.current) setPending(undefined);
    }
  }

  useEffect(() => {
    api.onAgentBrowserState(update);
    void run('getAgentBrowserState');
  }, []);

  return (
    <section class="card" aria-labelledby="agent-heading">
      <h2 id="agent-heading">Let Codex act in a browser</h2>
      <p class="hint">
        Use Node.js 22 or later with npm and run <code>npm install browserclaw</code> in your Codex project. The app
        opens a window for Codex. You start in a private sign-in tab. Enter the site’s address yourself. Hand back opens
        a fresh copy of the selected page for Codex and replaces its old agent cookies. Removing a shared domain cookie
        can sign the agent out on related sites. Take control disconnects Codex and opens a new blank sign-in tab.
      </p>
      <div class="actions">
        <button
          id="open-agent-browser"
          type="button"
          hidden={state.running}
          disabled={pending !== undefined}
          onClick={() => void run('openAgentBrowser')}
        >
          Open agent browser
        </button>
        <AgentActions
          state={state}
          disabled={pending !== undefined}
          onTake={() => void run('takeControl')}
          onHandBack={() => void run('handBack')}
        />
        <button
          id="close-agent-browser"
          type="button"
          hidden={!state.running}
          disabled={pending !== undefined && pending !== 'handBack'}
          onClick={() => void run('closeAgentBrowser')}
        >
          Close agent browser
        </button>
      </div>
      <p id="agent-status" role="status" class="hint">
        {status}
      </p>
      <p id="agent-error" role="alert" class="error" hidden={error === ''}>
        {error}
      </p>
    </section>
  );
}

render(
  <>
    <header class="bar">
      <Brand />
    </header>
    <main class="layout">
      <CodexSetup />
      <CodexSharing />
      <AgentBrowser />
    </main>
  </>,
  document.body,
);
