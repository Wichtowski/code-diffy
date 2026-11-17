import { describe, expect, it } from "vitest";
import { capFiles, clusterFiles, filterReviewable, parseUnifiedDiff, type DiffFile } from "../src/index.ts";

const twoHunks = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,4 @@
 const a = 1;
-const b = 2;
+const b = 3;
+const c = 4;
 export { a };
@@ -10,2 +11,3 @@ function foo() {
 line10
+line11new
 line12
`;

const rename = `diff --git a/src/old.ts b/src/new.ts
similarity index 100%
rename from src/old.ts
rename to src/new.ts
`;

const binary = `diff --git a/logo.png b/logo.png
index 1111111..2222222 100644
Binary files a/logo.png and b/logo.png differ
`;

const deleted = `diff --git a/src/gone.ts b/src/gone.ts
deleted file mode 100644
index 1111111..0000000
--- a/src/gone.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-const x = 1;
-const y = 2;
`;

const added = `diff --git a/src/my file.ts b/src/my file.ts
new file mode 100644
index 0000000..1111111
--- /dev/null
+++ b/src/my file.ts
@@ -0,0 +1,2 @@
+export const z = 1;
+export const w = 2;
`;

const lock = `diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml
index 1111111..2222222 100644
--- a/pnpm-lock.yaml
+++ b/pnpm-lock.yaml
@@ -1 +1 @@
-a
+b
`;

describe("parseUnifiedDiff", () => {
  it("collects commentable new-side lines across hunks", () => {
    const [f] = parseUnifiedDiff(twoHunks);
    expect(f!.path).toBe("src/a.ts");
    expect(f!.status).toBe("modified");
    expect([...f!.commentableLines].sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 11, 12, 13]);
    expect(f!.addedLines).toBe(3);
    expect(f!.deletedLines).toBe(1);
  });
  it("detects pure renames", () => {
    const [f] = parseUnifiedDiff(rename);
    expect(f).toMatchObject({ path: "src/new.ts", oldPath: "src/old.ts", status: "renamed" });
    expect(f!.commentableLines.size).toBe(0);
  });
  it("detects binary, deleted and added files", () => {
    const files = parseUnifiedDiff(binary + deleted + added);
    expect(files.map((f) => [f.path, f.status, f.binary])).toEqual([
      ["logo.png", "modified", true],
      ["src/gone.ts", "deleted", false],
      ["src/my file.ts", "added", false],
    ]);
    expect([...files[2]!.commentableLines]).toEqual([1, 2]);
  });
});

describe("filterReviewable", () => {
  it("drops ignored, binary and deleted files", () => {
    const files = parseUnifiedDiff(twoHunks + binary + deleted + lock);
    const r = filterReviewable(files, ["**/pnpm-lock.yaml"]);
    expect(r.reviewable.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(r.ignored).toEqual([
      { path: "logo.png", reason: "binary" },
      { path: "src/gone.ts", reason: "deleted" },
      { path: "pnpm-lock.yaml", reason: "ignored" },
    ]);
  });
});

function fakeFile(path: string, added = 1): DiffFile {
  return { path, status: "modified", binary: false, addedLines: added, deletedLines: 0, commentableLines: new Set([1]), patch: "" };
}

describe("capFiles", () => {
  it("keeps the largest files up to the cap", () => {
    const files = Array.from({ length: 300 }, (_, i) => fakeFile(`f${String(i).padStart(3, "0")}.ts`, i));
    const r = capFiles(files, 40);
    expect(r.kept).toHaveLength(40);
    expect(r.notReviewed).toHaveLength(260);
    expect(r.kept[0]!.path).toBe("f299.ts");
  });
});

describe("clusterFiles", () => {
  it("merges files that import each other", () => {
    const files = [fakeFile("src/services/a.ts"), fakeFile("src/repositories/b.ts"), fakeFile("docs/x.md")];
    const imports = (p: string) => (p === "src/services/a.ts" ? ["src/repositories/b.ts"] : []);
    const clusters = clusterFiles(files, imports);
    expect(clusters.map((c) => c.files.map((f) => f.path))).toEqual([["docs/x.md"], ["src/repositories/b.ts", "src/services/a.ts"]]);
    expect(clusters.map((c) => c.id)).toEqual(["C1", "C2"]);
  });
  it("splits big groups into chunks of 8", () => {
    const files = Array.from({ length: 20 }, (_, i) => fakeFile(`src/lib/f${String(i).padStart(2, "0")}.ts`));
    const clusters = clusterFiles(files, () => []);
    expect(clusters.map((c) => c.files.length)).toEqual([8, 8, 4]);
  });
});
