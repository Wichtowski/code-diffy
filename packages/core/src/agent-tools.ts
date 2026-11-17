import { z } from "zod";
import { untrusted, type AgentTool } from "./model/provider.ts";
import type { RepoTools } from "./repo-tools.ts";

/** Read-only repository tools for review agents. Errors come back as `ERROR: …` via runToolSafely. */
export function toAgentTools(tools: RepoTools): AgentTool[] {
  // Everything read from the PR checkout is untrusted: wrap every tool result.
  const wrap = (t: AgentTool): AgentTool => ({ ...t, run: async (i: any) => untrusted("tool_output", await t.run(i), { tool: t.name }) });
  return ([
    {
      name: "read_file",
      description: "Read a file from the PR checkout. Optional 1-based start/end line. Lines are prefixed with their number.",
      input: z.object({ path: z.string(), start: z.number().int().positive().optional(), end: z.number().int().positive().optional() }),
      run: (i: { path: string; start?: number; end?: number }) => tools.readFile(i.path, i.start, i.end),
    },
    {
      name: "list_dir",
      description: "List a directory of the PR checkout (directories end with /).",
      input: z.object({ path: z.string() }),
      run: async (i: { path: string }) => (await tools.listDir(i.path)).join("\n"),
    },
    {
      name: "grep",
      description: "Search the checkout with an extended regex (git grep -E). Optional path glob. Returns path:line:text.",
      input: z.object({ pattern: z.string(), pathGlob: z.string().optional() }),
      run: async (i: { pattern: string; pathGlob?: string }) => (await tools.grep(i.pattern, i.pathGlob)) || "(no matches)",
    },
    {
      name: "git_log",
      description: "Recent commits touching a path.",
      input: z.object({ path: z.string(), limit: z.number().int().min(1).max(100).optional() }),
      run: (i: { path: string; limit?: number }) => tools.gitLog(i.path, i.limit),
    },
    {
      name: "git_blame",
      description: "Blame a line range of a file.",
      input: z.object({ path: z.string(), start: z.number().int().positive(), end: z.number().int().positive() }),
      run: (i: { path: string; start: number; end: number }) => tools.gitBlame(i.path, i.start, i.end),
    },
    {
      name: "git_show",
      description: "Show a commit (stat + patch) by sha.",
      input: z.object({ sha: z.string() }),
      run: (i: { sha: string }) => tools.gitShow(i.sha),
    },
  ] as AgentTool[]).map(wrap);
}
