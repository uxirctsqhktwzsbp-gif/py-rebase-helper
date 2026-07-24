import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { completeSimple } from "@earendil-works/pi-ai";
import { openBrowser, isRemoteSession } from "./browser.js";
import { formatRebaseFeedbackPrompt, getRebaseState, type RebaseState } from "./rebase/core.js";
import { gitRuntime } from "./runtime.js";
import { startRebaseReviewServer, type AiConflictSuggestion, type ReviewDecision, type SuggestConflictInput } from "./server/review-server.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
let reviewHtmlContent = "";
try {
  reviewHtmlContent = readFileSync(resolve(__dirname, "../public/review-editor.html"), "utf-8");
} catch {
  // The command will report this clearly at runtime.
}

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info"): void {
  try {
    ctx.ui.notify(message, type);
  } catch {
    console.log(`[rebase-helper] ${message}`);
  }
}

function startupError(err: unknown): string {
  return err instanceof Error ? err.message : String(err || "Unknown error");
}

const CHOICE_LABELS: Record<AiConflictSuggestion["choice"], string> = {
  ours: "Accept current",
  theirs: "Accept incoming",
  both: "Keep both",
  manual: "Leave manual",
};

function extractAssistantText(message: { content: Array<{ type: string; text?: string }> }): string {
  return message.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function parseSuggestionJson(text: string): AiConflictSuggestion {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("AI returned a response that was not valid JSON. Please try again or choose manually.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("AI returned an invalid suggestion shape. Please choose manually.");
  }
  const raw = parsed as Partial<Record<keyof AiConflictSuggestion, unknown>>;
  if (raw.choice !== "ours" && raw.choice !== "theirs" && raw.choice !== "both" && raw.choice !== "manual") {
    throw new Error("AI suggested an unknown action. Please choose manually.");
  }
  const confidence = raw.confidence === "low" || raw.confidence === "medium" || raw.confidence === "high" ? raw.confidence : "low";
  return {
    choice: raw.choice,
    label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : CHOICE_LABELS[raw.choice],
    confidence,
    reason: typeof raw.reason === "string" && raw.reason.trim()
      ? raw.reason.trim()
      : "AI did not provide a reason. Review both sides before applying.",
  };
}

function buildSuggestionPrompt(input: SuggestConflictInput): string {
  const { conflict, state, choices } = input;
  return `You are helping resolve one Git rebase conflict. Return ONLY strict JSON with keys: choice, label, confidence, reason.

Available choices:
${choices.map((choice) => `- ${choice.choice}: ${choice.label}`).join("\n")}

Important rebase semantics:
- Current / ours is the current rebase state, usually the branch/commit being rebased onto.
- Incoming / theirs is the commit currently being replayed by the rebase. If the user says they want to keep "my changes" from the rebased commit, that often corresponds to incoming/theirs, but inspect the content.
- Choose both if both sides appear useful and compatible.
- Choose manual if the safe resolution needs human editing.

Rebase context:
Branch: ${state.branch ?? "unknown"}
Current commit: ${state.currentCommit ?? "unknown"}
Current subject: ${state.currentSubject ?? "unknown"}
File: ${conflict.filePath}
Conflict index: ${conflict.index}
Current / ours label: ${conflict.oursLabel}
Incoming / theirs label: ${conflict.theirsLabel}

Current / ours content:
${conflict.ours.join("\n") || "(empty)"}

Incoming / theirs content:
${conflict.theirs.join("\n") || "(empty)"}

Return JSON like:
{"choice":"theirs","label":"Accept incoming","confidence":"medium","reason":"..."}`;
}

async function suggestConflictWithAi(ctx: ExtensionContext, input: SuggestConflictInput): Promise<AiConflictSuggestion> {
  if (!ctx.model) throw new Error("No Pi model is selected, so AI suggestions are unavailable.");
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
  if (!auth.ok) throw new Error(`AI suggestions are unavailable: ${auth.error}`);
  const response = await completeSimple(ctx.model, {
    systemPrompt: "You provide concise, advisory Git conflict resolution suggestions. You never apply changes. You return strict JSON only.",
    messages: [{ role: "user", content: buildSuggestionPrompt(input), timestamp: Date.now() }],
  }, {
    apiKey: auth.apiKey,
    headers: auth.headers,
    signal: ctx.signal,
    maxTokens: 500,
  });
  if (response.stopReason === "error") {
    throw new Error(response.errorMessage || "AI suggestion failed. Please choose manually.");
  }
  return parseSuggestionJson(extractAssistantText(response));
}

async function openBrowserForServer(url: string, ctx: ExtensionContext): Promise<void> {
  const result = await openBrowser(url);
  if (isRemoteSession()) {
    notify(ctx, `[rebase-helper] Open/forward this URL: ${url}`, "info");
  } else if (!result.opened) {
    notify(ctx, `Open this URL to review the rebase conflict: ${url}`, "info");
  }
}

async function startRebaseReviewBrowserSession(ctx: ExtensionContext): Promise<{
  url: string;
  state: RebaseState;
  waitForDecision: () => Promise<ReviewDecision>;
  stop: () => void;
}> {
  if (!reviewHtmlContent) {
    throw new Error("Missing review-editor.html. Run `bun run copy-ui` in the rebase-helper package first.");
  }

  const cwd = ctx.cwd;
  const state = await getRebaseState(gitRuntime, cwd);
  if (!state.inProgress) throw new Error("No git rebase is currently in progress.");
  if (state.unmergedFiles.length === 0) {
    throw new Error("A rebase is in progress, but there are no unresolved conflict files.");
  }

  const rawPatch = state.conflictPatch || state.currentPatch || "";
  if (!rawPatch.trim()) throw new Error("No conflict diff is available for the current rebase state.");

  const current = state.currentCommit?.slice(0, 12) ?? "unknown";
  const server = await startRebaseReviewServer({
    rawPatch,
    gitRef: `rebase conflict ${current}`,
    htmlContent: reviewHtmlContent,
    origin: "pi",
    agentCwd: cwd,
    state,
    suggestConflict: (input) => suggestConflictWithAi(ctx, input),
  });

  await openBrowserForServer(server.url, ctx);
  return { ...server, state };
}

function appliedPrompt(decision: ReviewDecision): string {
  if (decision.continueRebase) {
    return `Rebase Helper applied the selected conflict resolutions and ran the explicit UI-requested \`git rebase --continue\` action.

Result:
${decision.feedback}

Check the current rebase state before deciding the next step.`;
  }

  return `Rebase Helper applied the selected conflict resolutions.

Result:
${decision.feedback}

Check the working tree/rebase state. Do not run \`git rebase --continue\` unless the user explicitly asks.`;
}

function sendFollowUp(pi: ExtensionAPI, content: string): void {
  pi.sendUserMessage(content, { deliverAs: "followUp" });
}

export default function rebaseHelper(pi: ExtensionAPI): void {
  pi.registerCommand("rebase-helper", {
    description: "Open a localhost browser helper for the current Git rebase conflict",
    handler: async (_args, ctx) => {
      let session: Awaited<ReturnType<typeof startRebaseReviewBrowserSession>> | undefined;
      try {
        session = await startRebaseReviewBrowserSession(ctx);
        notify(ctx, "Rebase Helper opened. You can keep chatting while it runs.", "info");
      } catch (err) {
        notify(ctx, `Failed to start Rebase Helper: ${startupError(err)}`, "error");
        return;
      }

      void session.waitForDecision()
        .then((decision) => {
          if (decision.exit) {
            notify(ctx, "Rebase Helper closed.", "info");
            return;
          }
          if (decision.approved) {
            sendFollowUp(pi, appliedPrompt(decision));
            return;
          }
          if (!decision.feedback.trim()) {
            notify(ctx, "Rebase Helper closed with no feedback.", "info");
            return;
          }
          sendFollowUp(pi, formatRebaseFeedbackPrompt(decision.feedback, session.state));
        })
        .catch((err) => {
          notify(ctx, `Rebase Helper session failed: ${startupError(err)}`, "error");
        })
        .finally(() => {
          setTimeout(() => session?.stop(), 1500);
        });
    },
  });
}
