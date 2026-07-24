import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionToken, isAuthorizedRequest, startRebaseReviewServer } from "../src/server/review-server.ts";

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || `git ${args.join(" ")} failed`);
}

async function createRebaseConflictRepo(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "rebase-helper-suggest-test-"));
  git(cwd, ["init", "-b", "main"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Test User"]);
  await writeFile(join(cwd, "app.txt"), "base\n", "utf-8");
  git(cwd, ["add", "app.txt"]);
  git(cwd, ["commit", "-m", "base"]);
  git(cwd, ["checkout", "-b", "feature"]);
  await writeFile(join(cwd, "app.txt"), "feature change\n", "utf-8");
  git(cwd, ["commit", "-am", "feature change"]);
  git(cwd, ["checkout", "main"]);
  await writeFile(join(cwd, "app.txt"), "main change\n", "utf-8");
  git(cwd, ["commit", "-am", "main change"]);
  git(cwd, ["checkout", "feature"]);
  const rebase = spawnSync("git", ["rebase", "main"], { cwd, encoding: "utf-8" });
  if (rebase.status === 0) throw new Error("Expected git rebase to stop on a conflict");
  return cwd;
}

const minimalRebaseState = {
  inProgress: true,
  unmergedFiles: [],
  stagedFiles: [],
  unstagedFiles: [],
  untrackedFiles: [],
  todo: [],
  done: [],
  conflictPatch: "",
};

describe("server session auth helpers", () => {
  test("creates non-empty unique session tokens", () => {
    const first = createSessionToken();
    const second = createSessionToken();

    expect(first.length).toBeGreaterThan(20);
    expect(second.length).toBeGreaterThan(20);
    expect(first).not.toBe(second);
  });

  test("authorizes requests with header or query token only", () => {
    const token = createSessionToken();
    const noHeaderReq = { headers: {} } as IncomingMessage;
    const headerReq = { headers: { "x-rebase-helper-token": token } } as unknown as IncomingMessage;

    expect(isAuthorizedRequest(noHeaderReq, new URL("http://localhost/api/rebase-state"), token)).toBe(false);
    expect(isAuthorizedRequest(noHeaderReq, new URL(`http://localhost/api/rebase-state?token=${token}`), token)).toBe(true);
    expect(isAuthorizedRequest(headerReq, new URL("http://localhost/api/rebase-state"), token)).toBe(true);
    expect(isAuthorizedRequest(headerReq, new URL("http://localhost/api/rebase-state?token=wrong"), token)).toBe(true);
  });

  test("protects checkpoint endpoints and validates rewind input", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "rebase-helper-server-test-"));
    const server = await startRebaseReviewServer({
      rawPatch: "diff --git a/a b/a\n",
      gitRef: "test",
      htmlContent: "<html></html>",
      agentCwd: cwd,
      state: {
        inProgress: true,
        unmergedFiles: [],
        stagedFiles: [],
        unstagedFiles: [],
        untrackedFiles: [],
        todo: [],
        done: [],
        conflictPatch: "",
      },
    });
    try {
      const url = new URL(server.url);
      const unauthorized = await fetch(`${url.origin}/api/rebase-checkpoints`);
      expect(unauthorized.status).toBe(401);

      const invalid = await fetch(`${url.origin}/api/rebase/rewind?token=${url.searchParams.get("token")}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ step: 0 }),
      });
      expect(invalid.status).toBe(400);
    } finally {
      server.stop();
    }
  });

  test("rejects unauthorized AI suggestion requests", async () => {
    const cwd = await createRebaseConflictRepo();
    const server = await startRebaseReviewServer({
      rawPatch: "diff --git a/app.txt b/app.txt\n",
      gitRef: "test",
      htmlContent: "<html></html>",
      agentCwd: cwd,
      state: minimalRebaseState,
      suggestConflict: async () => ({
        choice: "theirs",
        label: "Accept incoming",
        confidence: "medium",
        reason: "Mocked suggestion.",
      }),
    });
    try {
      const url = new URL(server.url);
      const unauthorized = await fetch(`${url.origin}/api/rebase/suggest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conflictId: "app.txt:1" }),
      });
      expect(unauthorized.status).toBe(401);
    } finally {
      server.stop();
    }
  });

  test("returns a mocked AI suggestion for a valid conflict id", async () => {
    const cwd = await createRebaseConflictRepo();
    const server = await startRebaseReviewServer({
      rawPatch: "diff --git a/app.txt b/app.txt\n",
      gitRef: "test",
      htmlContent: "<html></html>",
      agentCwd: cwd,
      state: minimalRebaseState,
      suggestConflict: async ({ conflict }) => ({
        choice: "theirs",
        label: "Accept incoming",
        confidence: "high",
        reason: `Mocked suggestion for ${conflict.id}.`,
      }),
    });
    try {
      const url = new URL(server.url);
      const res = await fetch(`${url.origin}/api/rebase/suggest?token=${url.searchParams.get("token")}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conflictId: "app.txt:1" }),
      });
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.suggestion).toEqual({
        choice: "theirs",
        label: "Accept incoming",
        confidence: "high",
        reason: "Mocked suggestion for app.txt:1.",
      });
    } finally {
      server.stop();
    }
  });

  test("returns friendly errors for missing or malformed AI suggestions", async () => {
    const missingCwd = await createRebaseConflictRepo();
    const missingServer = await startRebaseReviewServer({
      rawPatch: "diff --git a/app.txt b/app.txt\n",
      gitRef: "test",
      htmlContent: "<html></html>",
      agentCwd: missingCwd,
      state: minimalRebaseState,
    });
    try {
      const url = new URL(missingServer.url);
      const res = await fetch(`${url.origin}/api/rebase/suggest?token=${url.searchParams.get("token")}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conflictId: "app.txt:1" }),
      });
      const data = await res.json();
      expect(res.status).toBe(503);
      expect(data.error).toContain("AI suggestions are not available");
    } finally {
      missingServer.stop();
    }

    const malformedCwd = await createRebaseConflictRepo();
    const malformedServer = await startRebaseReviewServer({
      rawPatch: "diff --git a/app.txt b/app.txt\n",
      gitRef: "test",
      htmlContent: "<html></html>",
      agentCwd: malformedCwd,
      state: minimalRebaseState,
      suggestConflict: async () => ({ choice: "unknown" }) as any,
    });
    try {
      const url = new URL(malformedServer.url);
      const res = await fetch(`${url.origin}/api/rebase/suggest?token=${url.searchParams.get("token")}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conflictId: "app.txt:1" }),
      });
      const data = await res.json();
      expect(res.status).toBe(502);
      expect(data.error).toContain("AI suggested an unknown action");
    } finally {
      malformedServer.stop();
    }
  });
});
