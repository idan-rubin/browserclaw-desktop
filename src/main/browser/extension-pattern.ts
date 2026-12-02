export function wildcard(pattern: string): (value: string) => boolean {
  const parts = pattern.split('*');
  if (parts.length === 1) return (value) => value === pattern;
  const start = parts.shift() ?? '';
  const end = parts.pop() ?? '';
  return (value) => {
    if (!value.startsWith(start) || !value.endsWith(end)) return false;
    let offset = start.length;
    for (const part of parts) {
      offset = value.indexOf(part, offset);
      if (offset < 0) return false;
      offset += part.length;
    }
    return offset <= value.length - end.length;
  };
}
