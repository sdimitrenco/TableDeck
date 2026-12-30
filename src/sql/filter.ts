export function matchesFilter(name: string, filter: string): boolean {
  const lower = name.toLowerCase();
  return filter.toLowerCase().split(/\s+/).every((word) => lower.includes(word));
}
