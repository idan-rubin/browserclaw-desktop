import type { RefObject } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { resolveAddress } from '../../shared/address';
import type { WindowState } from '../../shared/api';
import { api, command } from './api';
import { Icon } from './icons';

interface AddressBarProps {
  state: WindowState;
  input: RefObject<HTMLInputElement>;
}

export function AddressBar({ state, input }: AddressBarProps) {
  const [edit, setEdit] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  const draft = useRef<{ text: string; over: string }>();

  useLayoutEffect(() => {
    draft.current = undefined;
    setEdit(undefined);
    setInvalid(false);
  }, [state.activeId]);

  useLayoutEffect(() => {
    document.body.classList.toggle('secure', edit === undefined && state.secure);
  }, [edit, state.secure]);

  function finish(address: HTMLInputElement) {
    address.value = state.address;
    address.blur();
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    const address = input.current;
    if (address === null) return;
    const text = address.value.trim();
    if (text === '') return;
    if (resolveAddress(text) === undefined) {
      setInvalid(true);
      return;
    }
    finish(address);
    api.run({ type: 'navigate', text });
  }

  return (
    <form class="address" id="address-form" onSubmit={submit}>
      <svg class="scheme when-plain" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="11" cy="11" r="6" />
        <path d="M20 20l-4.4-4.4" />
      </svg>
      <svg class="scheme when-secure" viewBox="0 0 24 24" aria-hidden="true">
        <rect x="6" y="11" width="12" height="9" rx="2" />
        <path d="M9 11V8a3 3 0 0 1 6 0v3" />
      </svg>
      <input
        ref={input}
        id="address"
        type="text"
        inputmode="url"
        spellcheck={false}
        autocomplete="off"
        autocapitalize="off"
        aria-label="Address bar"
        aria-invalid={invalid || undefined}
        placeholder="Enter an address"
        value={edit ?? state.address}
        onInput={(event) => {
          setInvalid(false);
          setEdit(event.currentTarget.value);
        }}
        onFocus={(event) => {
          const address = event.currentTarget;
          if (draft.current?.over === state.address) {
            address.value = draft.current.text;
            setEdit(address.value);
          }
          draft.current = undefined;
          address.select();
        }}
        onBlur={(event) => {
          const text = event.currentTarget.value;
          if (edit !== undefined && text !== state.address) draft.current = { text, over: state.address };
          setInvalid(false);
          setEdit(undefined);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          finish(event.currentTarget);
          api.run({ type: 'focus-page' });
        }}
      />
      <button
        class="icon small"
        id="bookmark"
        type="button"
        title="Bookmark This Tab"
        aria-label="Bookmark This Tab"
        aria-pressed={state.bookmarked}
        hidden={!state.bookmarkable}
        onClick={command({ type: 'toggle-bookmark' })}
      >
        <Icon path="M12 3.8l2.5 5.2 5.7.8-4.1 4 1 5.6-5.1-2.7-5.1 2.7 1-5.6-4.1-4 5.7-.8z" />
      </button>
    </form>
  );
}
