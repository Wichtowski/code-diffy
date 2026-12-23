/** Page `page` (1-based) of `items`, `size` per page; pages past the end are empty. */
export function paginate<T>(items: T[], page: number, size: number): T[] {
  if (page < 1 || size < 1) return [];
  const start = (page - 1) * size;
  if (start >= items.length) return [];
  const end = Math.min(start + size, items.length - 1);
  return items.slice(start, end);
}

export function pageCount(total: number, size: number): number {
  return size < 1 ? 0 : Math.ceil(total / size);
}
