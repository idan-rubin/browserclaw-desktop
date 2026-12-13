import type { ComponentChildren } from 'preact';

export const CROSS = 'M6 6l12 12M18 6L6 18';

export function Icon({ path, className }: { path: string; className?: string }) {
  return (
    <svg class={className} viewBox="0 0 24 24" aria-hidden="true">
      <path d={path} />
    </svg>
  );
}

interface IconButtonProps {
  id: string;
  title: string;
  label?: string;
  small?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ComponentChildren;
}

export function IconButton({ id, title, label, small, disabled, onClick, children }: IconButtonProps) {
  return (
    <button
      class={small === true ? 'icon small' : 'icon'}
      id={id}
      type="button"
      title={title}
      aria-label={label ?? title}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
