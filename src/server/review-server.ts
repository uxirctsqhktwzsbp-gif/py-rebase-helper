import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listenOnPort } from "../browser.js";
import { applyConflictDecisions, readConflictFiles, type ConflictBlock, type ConflictDecision, type ConflictChoice } from "../rebase/conflict-resolver.js";
import { getRebaseProgress, getRebaseState, type RebaseState } from "../rebase/core.js";
import { createCheckpointSessionId, RebaseCheckpointStore, CheckpointError, rewindToCheckpoint } from "../rebase/checkpoints.js";
import { gitRuntime, runGit } from "../runtime.js";

export interface ReviewDecision {
  approved: boolean;
  feedback: string;
  annotations: unknown[];
  agentSwitch?: string;
  exit?: boolean;
  continueRebase?: boolean;
}

export interface RebaseReviewServer {
  url: string;
  waitForDecision: () => Promise<ReviewDecision>;
  stop: () => void;
}

export interface AiConflictSuggestion {
  choice: ConflictChoice;
  label: string;
  confidence: "low" | "medium" | "high";
  reason: string;
}

export interface SuggestConflictInput {
  conflict: ConflictBlock;
  state: RebaseState;
  choices: Array<{ choice: ConflictChoice; label: string }>;
}

export type SuggestConflictCallback = (input: SuggestConflictInput) => Promise<AiConflictSuggestion>;

export interface StartRebaseReviewServerOptions {
  rawPatch: string;
  gitRef: string;
  htmlContent?: string;
  origin?: string;
  agentCwd: string;
  state: RebaseState;
  suggestConflict?: SuggestConflictCallback;
}

function json(res: ServerResponse, data: unknown, status = 200): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

function html(res: ServerResponse, content: string): void {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(content);
}

function css(res: ServerResponse, content: string): void {
  res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
  res.end(content);
}

function gif(res: ServerResponse, content: Buffer): void {
  res.writeHead(200, { "Content-Type": "image/gif" });
  res.end(content);
}

function text(res: ServerResponse, content: string, status = 200): void {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(content);
}

const MAX_BODY_BYTES = 1_000_000;

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function createSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

function safeTokenEqual(a: string, b: string): boolean {
  const aBuffer = Buffer.from(a);
  const bBuffer = Buffer.from(b);
  return aBuffer.length === bBuffer.length && timingSafeEqual(aBuffer, bBuffer);
}

export function isAuthorizedRequest(req: IncomingMessage, url: URL, sessionToken: string): boolean {
  const headerToken = req.headers["x-rebase-helper-token"];
  const token = typeof headerToken === "string" ? headerToken : url.searchParams.get("token") ?? "";
  return Boolean(token) && safeTokenEqual(token, sessionToken);
}

function parseBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, reject) => {
    let data = "";
    let bytes = 0;
    let tooLarge = false;
    req.setEncoding("utf-8");
    req.on("data", (chunk) => {
      if (tooLarge) return;
      bytes += Buffer.byteLength(chunk, "utf-8");
      if (bytes > MAX_BODY_BYTES) {
        tooLarge = true;
        reject(new HttpError(413, "Request body is too large"));
        req.destroy();
        return;
      }
      data += chunk;
    });
    req.on("end", () => {
      if (tooLarge) return;
      if (!data.trim()) return resolveBody({});
      try {
        const parsed = JSON.parse(data) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new HttpError(400, "Request body must be a JSON object"));
          return;
        }
        resolveBody(parsed as Record<string, unknown>);
      } catch {
        reject(new HttpError(400, "Malformed JSON request body"));
      }
    });
    req.on("error", (err) => reject(err));
  });
}

const ASSET_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../public");

async function loadDefaultHtml(): Promise<string> {
  return await readFile(resolve(ASSET_DIR, "review-editor.html"), "utf-8");
}

async function loadDefaultCss(): Promise<string> {
  return await readFile(resolve(ASSET_DIR, "review-editor.css"), "utf-8");
}

async function loadDefaultAvatar(): Promise<Buffer> {
  return await readFile(resolve(ASSET_DIR, "ai_buddy_avatar.gif"));
}

const REBASE_CHOICES: Array<{ choice: ConflictChoice; label: string }> = [
  { choice: "ours", label: "Accept current" },
  { choice: "theirs", label: "Accept incoming" },
  { choice: "both", label: "Keep both" },
  { choice: "manual", label: "Leave manual" },
];

function validateSuggestion(value: unknown): AiConflictSuggestion {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, "AI suggestion was malformed. Please try again or choose manually.");
  }
  const raw = value as Partial<Record<keyof AiConflictSuggestion, unknown>>;
  if (raw.choice !== "ours" && raw.choice !== "theirs" && raw.choice !== "both" && raw.choice !== "manual") {
    throw new HttpError(502, "AI suggested an unknown action. Please choose manually.");
  }
  return {
    choice: raw.choice,
    label: typeof raw.label === "string" && raw.label.trim()
      ? raw.label.trim()
      : REBASE_CHOICES.find((choice) => choice.choice === raw.choice)?.label ?? raw.choice,
    confidence: raw.confidence === "low" || raw.confidence === "medium" || raw.confidence === "high" ? raw.confidence : "low",
    reason: typeof raw.reason === "string" && raw.reason.trim()
      ? raw.reason.trim()
      : "AI did not provide a reason. Review both sides before applying.",
  };
}

function parseDecisions(value: unknown): Record<string, ConflictDecision> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const decisions: Record<string, ConflictDecision> = {};
  for (const [id, raw] of Object.entries(value)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const choice = (raw as { choice?: unknown }).choice;
    if (choice !== "ours" && choice !== "theirs" && choice !== "both" && choice !== "manual") continue;
    const note = (raw as { note?: unknown }).note;
    decisions[id] = { choice, ...(typeof note === "string" && note.trim() ? { note } : {}) };
  }
  return decisions;
}

function summarizeApply(result: {
  applied: number;
  stagedFiles: string[];
  remaining: number;
  continued: boolean;
  advancedToConflicts?: string[];
  continueError?: string;
}): string {
  const parts = [`Applied ${result.applied} conflict choice${result.applied === 1 ? "" : "s"}.`];
  if (result.stagedFiles.length > 0) parts.push(`Staged ${result.stagedFiles.length} resolved file${result.stagedFiles.length === 1 ? "" : "s"}: ${result.stagedFiles.join(", ")}.`);
  if (result.remaining > 0) parts.push(`${result.remaining} conflict${result.remaining === 1 ? "" : "s"} remain unresolved.`);
  if (result.continued) parts.push("Ran `git rebase --continue` successfully.");
  if (result.advancedToConflicts?.length) {
    parts.push(`Advanced to the next rebase conflict${result.advancedToConflicts.length === 1 ? "" : "s"}: ${result.advancedToConflicts.join(", ")}.`);
  }
  if (result.continueError) parts.push(`Could not continue rebase: ${result.continueError}`);
  return parts.join(" ");
}

function summarizeContinue(result: {
  continued: boolean;
  advancedToConflicts?: string[];
  continueError?: string;
}): string {
  const parts: string[] = [];
  if (result.continued) parts.push("Ran `git rebase --continue` successfully.");
  if (result.advancedToConflicts?.length) {
    parts.push(`Advanced to the next rebase conflict${result.advancedToConflicts.length === 1 ? "" : "s"}: ${result.advancedToConflicts.join(", ")}.`);
  }
  if (result.continueError) parts.push(`Could not continue rebase: ${result.continueError}`);
  return parts.join(" ") || "Rebase continue finished.";
}

export async function startRebaseReviewServer(options: StartRebaseReviewServerOptions): Promise<RebaseReviewServer> {
  const htmlContent = options.htmlContent ?? await loadDefaultHtml();
  const cssContent = await loadDefaultCss();
  const avatarContent = await loadDefaultAvatar();
  const sessionToken = createSessionToken();
  const checkpointStore = new RebaseCheckpointStore(createCheckpointSessionId());
  try {
    await checkpointStore.create(gitRuntime, options.agentCwd, options.state);
  } catch {
    // Checkpoints are experimental; the session should still open if the initial
    // checkpoint cannot be created. The checkpoint API will expose the empty list.
  }

  let resolveDecision!: (decision: ReviewDecision) => void;
  let decided = false;
  const decisionPromise = new Promise<ReviewDecision>((resolvePromise) => {
    resolveDecision = resolvePromise;
  });

  const settle = (decision: ReviewDecision) => {
    if (decided) return;
    decided = true;
    resolveDecision(decision);
  };

  let stopped = false;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");

    if (url.pathname.startsWith("/api/") && !isAuthorizedRequest(req, url, sessionToken)) {
      json(res, { error: "Unauthorized" }, 401);
      return;
    }

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      html(res, htmlContent);
      return;
    }

    if (req.method === "GET" && url.pathname === "/review-editor.css") {
      css(res, cssContent);
      return;
    }

    if (req.method === "GET" && url.pathname === "/ai_buddy_avatar.gif") {
      gif(res, avatarContent);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/diff") {
      json(res, {
        rawPatch: options.rawPatch,
        gitRef: options.gitRef,
        origin: options.origin ?? "pi",
        reviewMode: "rebase",
        diffType: "uncommitted",
        sharingEnabled: false,
        repoInfo: undefined,
        agentCwd: options.agentCwd,
        serverConfig: {
          gitUser: null,
          agentsEnabled: false,
          aiEnabled: false,
        },
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/rebase-state") {
      try {
        const currentState = await getRebaseState(gitRuntime, options.agentCwd);
        json(res, {
          branch: currentState.branch,
          currentCommit: currentState.currentCommit,
          currentSubject: currentState.currentSubject,
          unmergedFiles: currentState.unmergedFiles,
          stagedFiles: currentState.stagedFiles,
          todo: currentState.todo,
          done: currentState.done,
          progress: getRebaseProgress(currentState),
          inProgress: currentState.inProgress,
          conflicts: currentState.unmergedFiles.length > 0
            ? await readConflictFiles(options.agentCwd, currentState.unmergedFiles)
            : [],
        });
      } catch (err) {
        json(res, { error: err instanceof Error ? err.message : String(err) }, 500);
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/rebase/suggest") {
      try {
        const body = await parseBody(req);
        const conflictId = typeof body.conflictId === "string" ? body.conflictId : "";
        if (!conflictId) throw new HttpError(400, "A conflictId is required for AI suggestions");
        if (!options.suggestConflict) throw new HttpError(503, "AI suggestions are not available in this session. You can still choose a resolution manually.");

        const currentState = await getRebaseState(gitRuntime, options.agentCwd);
        const conflicts = currentState.unmergedFiles.length > 0
          ? await readConflictFiles(options.agentCwd, currentState.unmergedFiles)
          : [];
        const conflict = conflicts.find((item) => item.id === conflictId);
        if (!conflict) throw new HttpError(404, "That conflict is no longer available. Reload the page and try again.");

        const suggestion = validateSuggestion(await options.suggestConflict({
          conflict,
          state: currentState,
          choices: REBASE_CHOICES,
        }));
        json(res, { ok: true, suggestion });
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 500;
        const message = err instanceof Error ? err.message : String(err);
        json(res, { error: message || "AI suggestion failed. Please choose manually." }, status);
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/rebase-checkpoints") {
      try {
        const currentState = await getRebaseState(gitRuntime, options.agentCwd);
        json(res, { checkpoints: checkpointStore.list(currentState), progress: getRebaseProgress(currentState) });
      } catch (err) {
        json(res, { error: err instanceof Error ? err.message : String(err) }, 500);
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/rebase/rewind") {
      try {
        const body = await parseBody(req);
        const step = Number(body.step);
        if (!Number.isInteger(step) || step < 1) throw new HttpError(400, "A positive integer checkpoint step is required");
        const currentState = await getRebaseState(gitRuntime, options.agentCwd);
        const result = await rewindToCheckpoint({
          runtime: gitRuntime,
          cwd: options.agentCwd,
          state: currentState,
          checkpoint: checkpointStore.get(step),
        });
        const refreshedState = await getRebaseState(gitRuntime, options.agentCwd);
        json(res, {
          ok: true,
          message: result.message,
          checkpoint: result.checkpoint,
          progress: getRebaseProgress(refreshedState),
          unmergedFiles: refreshedState.unmergedFiles,
        });
      } catch (err) {
        const status = err instanceof CheckpointError ? err.status : err instanceof HttpError ? err.status : 500;
        const message = err instanceof Error ? err.message : String(err);
        json(res, { error: message }, status);
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/rebase/continue") {
      try {
        const currentState = await getRebaseState(gitRuntime, options.agentCwd);
        if (currentState.unmergedFiles.length > 0) {
          throw new HttpError(409, `Unresolved conflicts remain: ${currentState.unmergedFiles.join(", ")}`);
        }

        try { await checkpointStore.create(gitRuntime, options.agentCwd, currentState); } catch {}
        const continuedResult = await runGit(["rebase", "--continue"], { cwd: options.agentCwd, timeoutMs: 60_000 });
        const continued = continuedResult.exitCode === 0;
        let continueError: string | undefined;
        let advancedToConflicts: string[] = [];
        if (!continued) {
          const nextConflicts = await runGit(["diff", "--name-only", "--diff-filter=U"], { cwd: options.agentCwd });
          advancedToConflicts = nextConflicts.exitCode === 0
            ? nextConflicts.stdout.split(/\r?\n/).filter(Boolean)
            : [];
          if (advancedToConflicts.length === 0) {
            continueError = continuedResult.stderr || continuedResult.stdout || "git rebase --continue failed";
          } else {
            try {
              const advancedState = await getRebaseState(gitRuntime, options.agentCwd);
              await checkpointStore.create(gitRuntime, options.agentCwd, advancedState);
            } catch {}
          }
        }

        const summary = summarizeContinue({ continued, advancedToConflicts, continueError });
        const advancedToNextConflict = advancedToConflicts.length > 0;
        if (!continueError && !advancedToNextConflict) {
          settle({ approved: true, feedback: summary, annotations: [], continueRebase: true });
        }
        json(res, { ok: !continueError, summary, continued, advancedToConflicts, continueError, finished: !continueError && !advancedToNextConflict }, continueError ? 409 : 200);
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 500;
        const message = err instanceof Error ? err.message : String(err);
        json(res, { error: message }, status);
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/rebase/apply") {
      try {
        const body = await parseBody(req);
        const decisions = parseDecisions(body.decisions);
        const shouldStage = Boolean(body.stage);
        const shouldContinue = Boolean(body.continueRebase);
        const currentState = await getRebaseState(gitRuntime, options.agentCwd);
        const selectedFiles = new Set(Object.keys(decisions).map((id) => id.replace(/:\d+$/, "")));
        let applied = 0;
        let remaining = 0;
        const stagedFiles: string[] = [];

        for (const filePath of currentState.unmergedFiles.filter((file) => selectedFiles.has(file))) {
          const result = await applyConflictDecisions(options.agentCwd, filePath, decisions);
          applied += result.applied;
          remaining += result.remaining;
          if (shouldStage && result.remaining === 0) {
            const add = await runGit(["add", "--", filePath], { cwd: options.agentCwd });
            if (add.exitCode !== 0) throw new Error(add.stderr || `git add failed for ${filePath}`);
            stagedFiles.push(filePath);
          }
        }

        const refreshedState = await getRebaseState(gitRuntime, options.agentCwd);
        remaining = refreshedState.unmergedFiles.length;

        let continued = false;
        let continueError: string | undefined;
        let advancedToConflicts: string[] = [];
        if (shouldContinue) {
          if (remaining > 0) {
            try { await checkpointStore.create(gitRuntime, options.agentCwd, refreshedState); } catch {}
            continueError = `unresolved conflicts remain: ${refreshedState.unmergedFiles.join(", ")}`;
          } else {
            try { await checkpointStore.create(gitRuntime, options.agentCwd, refreshedState); } catch {}
            const continuedResult = await runGit(["rebase", "--continue"], { cwd: options.agentCwd, timeoutMs: 60_000 });
            continued = continuedResult.exitCode === 0;
            if (!continued) {
              const nextConflicts = await runGit(["diff", "--name-only", "--diff-filter=U"], { cwd: options.agentCwd });
              advancedToConflicts = nextConflicts.exitCode === 0
                ? nextConflicts.stdout.split(/\r?\n/).filter(Boolean)
                : [];
              if (advancedToConflicts.length === 0) {
                continueError = continuedResult.stderr || continuedResult.stdout || "git rebase --continue failed";
              } else {
                try {
                  const advancedState = await getRebaseState(gitRuntime, options.agentCwd);
                  await checkpointStore.create(gitRuntime, options.agentCwd, advancedState);
                } catch {}
              }
            }
          }
        }

        const summary = summarizeApply({ applied, stagedFiles, remaining, continued, advancedToConflicts, continueError });
        const advancedToNextConflict = advancedToConflicts.length > 0;
        if (shouldContinue && !continueError && !advancedToNextConflict) {
          settle({
            approved: true,
            feedback: summary,
            annotations: [],
            continueRebase: true,
          });
        }
        json(res, { ok: !continueError, summary, applied, stagedFiles, remaining, continued, advancedToConflicts, continueError, finished: !continueError && !advancedToNextConflict }, continueError ? 409 : 200);
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 500;
        const message = err instanceof Error ? err.message : String(err);
        json(res, { error: message }, status);
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/feedback") {
      try {
        const body = await parseBody(req);
        const feedback = typeof body.feedback === "string" ? body.feedback : "";
        const annotations = Array.isArray(body.annotations) ? body.annotations : [];
        settle({
          approved: Boolean(body.approved),
          feedback,
          annotations,
          ...(typeof body.agentSwitch === "string" && { agentSwitch: body.agentSwitch }),
          ...(typeof body.continueRebase === "boolean" && { continueRebase: body.continueRebase }),
        });
        json(res, { ok: true });
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 500;
        const message = err instanceof Error ? err.message : String(err);
        json(res, { error: message }, status);
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/exit") {
      settle({ approved: false, feedback: "", annotations: [], exit: true });
      json(res, { ok: true });
      return;
    }

    // Stubs for optional features in the copied Plannotator review asset.
    if (req.method === "GET" && url.pathname === "/api/ai/capabilities") {
      json(res, { available: false, providers: [] });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/agents") {
      json(res, { agents: [] });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/config") {
      json(res, {});
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/editor-annotations") {
      json(res, { annotations: [] });
      return;
    }
    if (url.pathname === "/api/draft") {
      if (req.method === "GET") json(res, null);
      else json(res, { ok: true });
      return;
    }

    text(res, "Not found", 404);
  });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    server.close(() => {});
  };

  const { port } = await listenOnPort(server);
  return {
    url: `http://localhost:${port}/?token=${encodeURIComponent(sessionToken)}`,
    waitForDecision: () => decisionPromise,
    stop,
  };
}
