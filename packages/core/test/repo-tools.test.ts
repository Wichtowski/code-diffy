import { describe, expect, it } from "vitest";
import { ToolError, Workspace, createRepoTools, parseUnifiedDiff, redactUrl } from "../src/index.ts";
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

describe("checkpoint fixes: git internals and secrets", () => {
  it("refuses to read .git internals, directly or through a symlink", async () => {
    const { root, sha: _s } = makeRepo({ "a.ts": "x\n" }, { symlinks: { "cfg": ".git/config" } });
    const tools = createRepoTools(Workspace.open(root));
    await expect(tools.readFile(".git/config")).rejects.toThrow("path outside repository");
    await expect(tools.readFile("cfg")).rejects.toThrow("path outside repository");
    await expect(tools.listDir(".git")).rejects.toThrow("path outside repository");
  });
  it("does not crash importsOf on a directory", () => {
    const { root } = makeRepo({ "sub/a.ts": "x\n" });
    expect(createRepoTools(Workspace.open(root)).importsOf("sub")).toEqual([]);
  });
  it("redacts credentials from urls", () => {
    expect(redactUrl("https://x-access-token:ghs_secret@github.com/o/r.git")).toBe("https://github.com/o/r.git");
    expect(redactUrl("file:///tmp/r")).toBe("file:///tmp/r");
  });
  it("leaves no credentials in the clone's remote url", async () => {
    const { root, sha } = makeRepo({ "a.ts": "x\n" });
    const ws = await Workspace.clone({ url: "file://" + root, dir: root + "-c2", headSha: sha });
    const { execFileSync } = await import("node:child_process");
    const url = execFileSync("git", ["-C", ws.root, "config", "remote.origin.url"], { encoding: "utf8" }).trim();
    expect(url).toBe(redactUrl("file://" + root));
    await ws.dispose();
  });
});
