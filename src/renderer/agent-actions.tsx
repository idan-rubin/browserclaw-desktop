import type { AgentBrowserState } from '../shared/api';

interface AgentActionsProps {
  state: AgentBrowserState;
  onTake: () => void;
  onHandBack: () => void;
  disabled?: boolean;
  toolbar?: boolean;
}

export function AgentActions({ state, onTake, onHandBack, disabled, toolbar = false }: AgentActionsProps) {
  const style = toolbar ? 'pill' : 'primary';
  return (
    <>
      <button
        id={toolbar ? 'window-take-control' : 'take-control'}
        type="button"
        class={style}
        hidden={!state.running || state.control !== 'agent'}
        disabled={disabled}
        onClick={onTake}
      >
        Take control
      </button>
      <button
        id={toolbar ? 'window-hand-back' : 'hand-back'}
        type="button"
        class={style}
        hidden={!state.running || state.control !== 'user'}
        disabled={disabled}
        onClick={onHandBack}
      >
        {toolbar ? 'Hand back' : 'Hand back to agent'}
      </button>
    </>
  );
}
