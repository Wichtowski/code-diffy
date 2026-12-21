import type { CliName } from "../../provider.ts";
import type { CliDriver } from "../driver.ts";
import { claudeCode } from "./claude-code.ts";
import { codex } from "./codex.ts";
import { copilot } from "./copilot.ts";
import { devin } from "./devin.ts";

export const DRIVERS: Record<CliName, CliDriver> = { "claude-code": claudeCode, codex, copilot, devin };

/** The CLIs Diffy may use; Copilot only with DIFFY_COPILOT=1 until its isolation is proven. */
export function enabledClis(env: NodeJS.ProcessEnv): CliName[] {
  return (["claude-code", "codex", "copilot", "devin"] as CliName[]).filter((c) => c !== "copilot" || env.DIFFY_COPILOT === "1");
}
