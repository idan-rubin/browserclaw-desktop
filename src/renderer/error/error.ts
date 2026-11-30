const details = new URLSearchParams(location.search);
const url = details.get('url') ?? '';

function show(id: string, text: string): void {
  const target = document.getElementById(id);
  if (target !== null) target.textContent = text;
}

show('address', url);
show('reason', details.get('reason') ?? '');
document.getElementById('retry')?.addEventListener('click', () => {
  if (/^https?:\/\//.test(url)) location.replace(url);
});
