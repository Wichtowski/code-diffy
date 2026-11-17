import { describe, expect, it } from "vitest";
import { ToolError, Workspace, createRepoTools, parseUnifiedDiff } from "../src/index.ts";
import { AUTHOR, commitAll, makeRepo, writeFiles } from "./helpers/git-repo.ts";

function setup() {
  const { root, sha } = makeRepo(
    {
      "src/a.ts": "line one\nline two\nline three\nline four\n",
      "src/b.ts": 'import { x } from "./a";\nexport function foo() {}\n',
      "src/c.ts": 'export * from "./lib";\nconst y = require("../src/b");\n',
      "src/lib/index.ts": "export const z = 1;\n",
      "big.txt": "x".repeat(100_000),
    },
    { symlinks: { evil: "/etc" } },
  );
  const ws = Workspace.open(root);
  return { root, sha, ws, tools: createRepoTools(ws) };
}

describe("repo tools", () => {
  it("reads a line range with line numbers", async () => {
    const { tools } = setup();
    expect(await tools.readFile("src/a.ts", 2, 3)).toBe("2\tline two\n3\tline three");
  });
  it("refuses paths outside the repo", async () => {
    const { tools } = setup();
    await expect(tools.readFile("../etc/passwd")).rejects.toThrow(ToolError);
    await expect(tools.readFile("../etc/passwd")).rejects.toThrow("path outside repository");
  });
  it("refuses symlinks that escape the repo", async () => {
    const { tools } = setup();
    await expect(tools.listDir("evil")).rejects.toThrow(ToolError);
    await expect(tools.readFile("evil/hosts")).rejects.toThrow(ToolError);
  });
  it("truncates large output", async () => {
    const { tools } = setup();
    const out = await tools.readFile("big.txt");
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(60_000);
    expect(out).toContain("[truncated");
  });
  it("greps with path:line: prefixes", async () => {
    const { tools } = setup();
    expect(await tools.grep("function\\s+foo")).toBe("src/b.ts:2:export function foo() {}");
  });
  it("blames lines", async () => {
    const { tools } = setup();
    expect(await tools.gitBlame("src/a.ts", 1, 1)).toContain(AUTHOR);
  });
  it("lists directories", async () => {
    const { tools } = setup();
    expect(await tools.listDir("src")).toEqual(["a.ts", "b.ts", "c.ts", "lib/"]);
  });
  it("resolves relative imports to repo paths", () => {
    const { tools } = setup();
    expect(tools.importsOf("src/b.ts")).toEqual(["src/a.ts"]);
    expect(tools.importsOf("src/c.ts").sort()).toEqual(["src/b.ts", "src/lib/index.ts"]);
  });
});

describe("Workspace", () => {
  it("diffs two commits", async () => {
    const { root, sha, ws } = setup();
    writeFiles(root, { "src/a.ts": "line one\nline 2\nline three\nline four\n" });
    const head = commitAll(root, "change");
    const files = parseUnifiedDiff(await ws.diff(sha, head));
    expect(files.map((f) => [f.path, f.status])).toEqual([["src/a.ts", "modified"]]);
    expect(await ws.mergeBase(sha, head)).toBe(sha);
  });
  it("reads text at a ref and lists files", async () => {
    const { sha, ws } = setup();
    expect(await ws.readTextAtRef(sha, "src/lib/index.ts")).toBe("export const z = 1;\n");
    expect(await ws.readTextAtRef(sha, "missing.ts")).toBeNull();
    expect(await ws.lsFiles(sha)).toContain("src/b.ts");
  });
  it("clones a repo at a sha", async () => {
    const { root, sha } = setup();
    const dir = root + "-clone";
    const clone = await Workspace.clone({ url: "file://" + root, dir, headSha: sha });
    expect(await clone.readTextAtRef("HEAD", "src/a.ts")).toContain("line one");
    await clone.dispose();
  });
});
