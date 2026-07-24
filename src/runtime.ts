import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { RebaseCommandResult, RebaseRuntime } from "./rebase/core.js";

export const gitRuntime: RebaseRuntime = {
  runGit: (args, options = {}) => runGit(args, options),
  readTextFile: async (path) => {
    try {
      return await readFile(path, "utf-8");
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "ENOENT") {
        return null;
      }
      return null;
    }
  },
};

export function runGit(
  args: string[],
  options: { cwd?: string; timeoutMs?: number } = {},
): Promise<RebaseCommandResult> {
  return new Promise((resolve) => {
    const child = spawn("git", args, {
      cwd: options.cwd,
      env: { ...process.env, GIT_EDITOR: process.env.GIT_EDITOR ?? "true" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      resolve({ stdout, stderr: stderr || `git ${args.join(" ")} timed out`, exitCode: 124 });
    }, options.timeoutMs ?? 15_000);

    child.stdout.setEncoding("utf-8");
    child.stderr.setEncoding("utf-8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve({ stdout, stderr: err.message, exitCode: 1 });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });
  });
}
