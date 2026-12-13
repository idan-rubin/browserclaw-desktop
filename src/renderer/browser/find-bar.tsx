import type { RefObject } from 'preact';
import { useState } from 'preact/hooks';
import type { FindState } from '../../shared/api';
import { api } from './api';
import { CROSS, Icon, IconButton } from './icons';

export function FindBar({ found, input }: { found: FindState; input: RefObject<HTMLInputElement> }) {
  const [text, setText] = useState('');
  const count = found.total === 0 ? 'No matches' : `${String(found.current)} of ${String(found.total)}`;
  const next = (forward: boolean) => {
    api.run({ type: 'find', text, forward, again: true });
  };
  const close = () => {
    api.run({ type: 'close-find' });
  };

  return (
    <form
      class="find"
      id="find-form"
      onSubmit={(event) => {
        event.preventDefault();
      }}
    >
      <input
        ref={input}
        id="find"
        type="text"
        spellcheck={false}
        autocomplete="off"
        autocapitalize="off"
        aria-label="Find in page"
        placeholder="Find in page"
        onInput={(event) => {
          const value = event.currentTarget.value;
          setText(value);
          api.run({ type: 'find', text: value, forward: true, again: false });
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') close();
          if (event.key !== 'Enter') return;
          event.preventDefault();
          next(!event.shiftKey);
        }}
      />
      <span id="find-count" role="status">
        {text === '' ? '' : count}
      </span>
      <IconButton
        small
        id="find-previous"
        title="Previous"
        label="Previous match"
        onClick={() => {
          next(false);
        }}
      >
        <Icon path="M6 15l6-6 6 6" />
      </IconButton>
      <IconButton
        small
        id="find-next"
        title="Next"
        label="Next match"
        onClick={() => {
          next(true);
        }}
      >
        <Icon path="M6 9l6 6 6-6" />
      </IconButton>
      <IconButton small id="find-close" title="Close" label="Close find bar" onClick={close}>
        <Icon path={CROSS} />
      </IconButton>
    </form>
  );
}
