/** 1234 → "$12.34" */
export function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
