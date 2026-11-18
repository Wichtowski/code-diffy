import { minimatch } from "minimatch";

export type DiffFile = {
  path: string;
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  binary: boolean;
  addedLines: number;
  deletedLines: number;
  /** New-side line numbers of added and context lines inside hunks. */
  commentableLines: Set<number>;
  patch: string;
};

function unquote(p: string): string {
  return p.startsWith('"') && p.endsWith('"') ? JSON.parse(p) : p;
}

/** Split `a/x b/x` from a `diff --git` header; handles spaces in paths when both sides are equal. */
function pathsFromHeader(rest: string): { a: string; b: string } {
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === " ") {
    const a = rest.slice(0, half);
    const b = rest.slice(half + 1);
    if (a.slice(2) === b.slice(2)) return { a: unquote(a).slice(2), b: unquote(b).slice(2) };
  }
  const i = rest.indexOf(" b/");
  return { a: unquote(rest.slice(0, i)).slice(2), b: unquote(rest.slice(i + 1)).slice(2) };
}

export function parseUnifiedDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  let cur: DiffFile | null = null;
  let lines: string[] = [];
  let newLine = 0;
  let inHunk = false;

  const flush = () => {
    if (cur) {
      cur.patch = lines.join("\n");
      files.push(cur);
    }
  };

  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      const { a, b } = pathsFromHeader(line.slice("diff --git ".length));
      cur = { path: b, status: "modified", binary: false, addedLines: 0, deletedLines: 0, commentableLines: new Set(), patch: "" };
      if (a !== b) cur.oldPath = a;
      lines = [line];
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    lines.push(line);

    if (line.startsWith("@@")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      newLine = m ? Number(m[1]) : 0;
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith("new file mode")) cur.status = "added";
      else if (line.startsWith("deleted file mode")) cur.status = "deleted";
      else if (line.startsWith("rename from ")) {
        cur.oldPath = line.slice("rename from ".length);
        cur.status = "renamed";
      } else if (line.startsWith("rename to ")) {
        cur.path = line.slice("rename to ".length);
        cur.status = "renamed";
      } else if (line.startsWith("Binary files ") || line === "GIT binary patch") cur.binary = true;
      continue;
    }
    if (line.startsWith("+")) {
      cur.addedLines++;
      cur.commentableLines.add(newLine++);
    } else if (line.startsWith("-")) {
      cur.deletedLines++;
    } else if (line.startsWith(" ")) {
      cur.commentableLines.add(newLine++);
    } else if (line.startsWith("\\")) {
      // "\ No newline at end of file"
    } else if (line === "") {
      // trailing newline of the diff text
    }
  }
  flush();
  return files;
}

export function filterReviewable(
  files: DiffFile[],
  ignore: string[],
  testPaths: string[] = [],
): { reviewable: DiffFile[]; ignored: { path: string; reason: "ignored" | "binary" | "deleted" | "test" }[] } {
  const isIgnored = (p: string) => ignore.some((g) => minimatch(p, g, { dot: true }));
  const isTest = (p: string) => testPaths.some((g) => minimatch(p, g, { dot: true }));
  const reviewable: DiffFile[] = [];
  const ignored: { path: string; reason: "ignored" | "binary" | "deleted" | "test" }[] = [];
  for (const f of files) {
    if (f.binary) ignored.push({ path: f.path, reason: "binary" });
    else if (f.status === "deleted") ignored.push({ path: f.path, reason: "deleted" });
    else if (isIgnored(f.path)) ignored.push({ path: f.path, reason: "ignored" });
    else if (isTest(f.path)) ignored.push({ path: f.path, reason: "test" });
    else reviewable.push(f);
  }
  return { reviewable, ignored };
}

export function capFiles(files: DiffFile[], max: number): { kept: DiffFile[]; notReviewed: string[] } {
  const sorted = [...files].sort((x, y) => y.addedLines + y.deletedLines - (x.addedLines + x.deletedLines) || x.path.localeCompare(y.path));
  return { kept: sorted.slice(0, max), notReviewed: sorted.slice(max).map((f) => f.path) };
}
