import type { DiffFile } from "./diff.ts";

export type Cluster = { id: string; files: DiffFile[] };

const MAX_CLUSTER = 8;

function dirKey(path: string, depth: number): string {
  const parts = path.split("/");
  return parts.slice(0, Math.min(depth, parts.length - 1)).join("/") || ".";
}

function splitGroup(files: DiffFile[], depth: number): DiffFile[][] {
  if (files.length <= MAX_CLUSTER) return [files];
  const byDir = new Map<string, DiffFile[]>();
  for (const f of files) {
    const k = dirKey(f.path, depth);
    byDir.set(k, [...(byDir.get(k) ?? []), f]);
  }
  if (byDir.size > 1) return [...byDir.values()].flatMap((g) => splitGroup(g, depth + 1));
  const out: DiffFile[][] = [];
  for (let i = 0; i < files.length; i += MAX_CLUSTER) out.push(files.slice(i, i + MAX_CLUSTER));
  return out;
}

/**
 * Group changed files: one group per top-two-level directory, merged when a changed
 * file imports another changed file, then split into groups of at most 8.
 */
export function clusterFiles(files: DiffFile[], importsOf: (path: string) => string[]): Cluster[] {
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    const p = parent.get(k) ?? k;
    if (p === k) return k;
    const r = find(p);
    parent.set(k, r);
    return r;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  const keyOf = new Map(sorted.map((f) => [f.path, dirKey(f.path, 2)]));
  for (const f of sorted) {
    for (const target of importsOf(f.path)) {
      const tk = keyOf.get(target);
      if (tk) union(keyOf.get(f.path)!, tk);
    }
  }

  const groups = new Map<string, DiffFile[]>();
  for (const f of sorted) {
    const root = find(keyOf.get(f.path)!);
    groups.set(root, [...(groups.get(root) ?? []), f]);
  }

  const chunks = [...groups.values()].flatMap((g) => splitGroup(g, 3));
  chunks.sort((a, b) => a[0]!.path.localeCompare(b[0]!.path));
  return chunks.map((c, i) => ({ id: `C${i + 1}`, files: c }));
}
