/** Page `page` (1-based) of `items`, `size` per page. */
export function paginate<T>(items: T[], page: number, size: number): T[] {
  if (page < 1 || size < 1) return [];
  const start = (page - 1) * size;
  return items.slice(start, start + size);
}
