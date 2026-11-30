const details = new URLSearchParams(location.search);

function show(id: string, text: string): void {
  const target = document.getElementById(id);
  if (target !== null) target.textContent = text;
}

show('address', details.get('url') ?? '');
show('reason', details.get('reason') ?? '');
