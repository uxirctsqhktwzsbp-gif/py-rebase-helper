import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { Server } from "node:http";
import { release } from "node:os";
import { delimiter, join } from "node:path";

const DEFAULT_REMOTE_PORT = 19433;
const LOOPBACK_HOST = "127.0.0.1";
const NOOP_BROWSER_VALUES = new Set(["true", "false", "none", ":", "0", "1"]);

function isNoOpBrowserSentinel(value: string | undefined): boolean {
  if (!value) return false;
  return NOOP_BROWSER_VALUES.has(value.trim().toLowerCase());
}

function getRemoteOverride(): boolean | null {
  const remote = process.env.REBASE_HELPER_REMOTE;
  if (remote === undefined) return null;
  if (remote === "1" || remote.toLowerCase() === "true") return true;
  if (remote === "0" || remote.toLowerCase() === "false") return false;
  return null;
}

export function isRemoteSession(): boolean {
  const override = getRemoteOverride();
  if (override !== null) return override;
  return Boolean(process.env.SSH_TTY || process.env.SSH_CONNECTION);
}

export function getServerPort(): { port: number; portSource: "env" | "remote-default" | "random" } {
  const envPort = process.env.REBASE_HELPER_PORT;
  if (envPort) {
    const parsed = Number.parseInt(envPort, 10);
    if (!Number.isNaN(parsed) && parsed >= 0 && parsed < 65536) return { port: parsed, portSource: "env" };
  }
  if (isRemoteSession()) return { port: DEFAULT_REMOTE_PORT, portSource: "remote-default" };
  return { port: 0, portSource: "random" };
}

export function getServerHostname(): string {
  return isRemoteSession() ? "0.0.0.0" : LOOPBACK_HOST;
}

export async function listenOnPort(server: Server): Promise<{ port: number; portSource: "env" | "remote-default" | "random" }> {
  const result = getServerPort();
  let lastError: unknown;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(result.port, getServerHostname(), () => {
          server.removeListener("error", reject);
          resolve();
        });
      });
      const addr = server.address() as { port: number };
      return { port: addr.port, portSource: result.portSource };
    } catch (err) {
      lastError = err;
      const inUse = err instanceof Error && err.message.includes("EADDRINUSE");
      if (!inUse || attempt === 5) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Failed to bind rebase-helper server port");
}

function findCommandOnPath(command: string): string | null {
  const extensions = process.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = join(dir, `${command}${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export async function openBrowser(url: string): Promise<{ opened: boolean; isRemote?: boolean; url?: string }> {
  const rawHelperBrowser = process.env.REBASE_HELPER_BROWSER;
  const rawBrowser = process.env.BROWSER;
  const helperBrowser = isNoOpBrowserSentinel(rawHelperBrowser) ? undefined : rawHelperBrowser;
  const envBrowser = isNoOpBrowserSentinel(rawBrowser) ? undefined : rawBrowser;
  const browser = helperBrowser || envBrowser;

  if (isRemoteSession() && !browser) return { opened: false, isRemote: true, url };

  try {
    const platform = process.platform;
    const wsl = platform === "linux" && release().toLowerCase().includes("microsoft");
    let cmd: string;
    let args: string[];

    if (browser) {
      if (helperBrowser && platform === "darwin") {
        cmd = "open";
        args = ["-a", helperBrowser, url];
      } else if ((platform === "win32" || wsl) && helperBrowser) {
        cmd = "cmd.exe";
        args = ["/c", "start", "", helperBrowser, url];
      } else {
        cmd = browser;
        args = [url];
      }
    } else if (platform === "win32" || wsl) {
      cmd = "cmd.exe";
      args = ["/c", "start", "", url];
    } else if (platform === "darwin") {
      cmd = "open";
      args = [url];
    } else {
      cmd = findCommandOnPath("xdg-open") ?? "xdg-open";
      args = [url];
    }

    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.once("error", () => {});
    child.unref();
    return { opened: true };
  } catch {
    return { opened: false };
  }
}
