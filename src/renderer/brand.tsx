export function Logo() {
  return (
    <picture class="logo">
      <source srcset="/renderer/logo-dark.png" media="(prefers-color-scheme: dark)" />
      <img src="/renderer/logo.png" alt="" />
    </picture>
  );
}

export function Name() {
  return (
    <span class="name">
      browser<span>claw</span> desktop
    </span>
  );
}

export function Brand() {
  return (
    <h1 class="brand">
      <Logo />
      <Name />
    </h1>
  );
}
