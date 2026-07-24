import { describe, expect, test } from "bun:test";
import { checkpointRef, rewindToCheckpoint, type RebaseCheckpoint } from "../src/rebase/checkpoints.ts";
import { getRebaseProgress, sanitizeRefSegment, type RebaseRuntime, type RebaseState } from "../src/rebase/core.ts";

const baseState: RebaseState = {
  inProgress: true,
  unmergedFiles: [],
  stagedFiles: [],
  unstagedFiles: [],
  untrackedFiles: [],
  todo: [],
  done: [],
  conflictPatch: "",
};

function runtime(exitCode = 0): RebaseRuntime {
  return {
    async runGit() {
      return { stdout: "ok\n", stderr: exitCode === 0 ? "" : "failed", exitCode };
    },
    async readTextFile() { return null; },
  };
}

function checkpoint(step = 1): RebaseCheckpoint {
  return {
    id: `s:${step}`,
    sessionId: "s",
    step,
    totalSteps: 3,
    label: `Step ${step}/3`,
    ref: `refs/rebase-helper/checkpoints/s/step-${step}`,
    head: "abc123",
    doneCount: step,
    todoCount: 3 - step,
    current: false,
    complete: true,
    rewindable: true,
    createdAt: new Date().toISOString(),
  };
}

describe("rebase progress", () => {
  test("counts the current stopped commit once when it is in done", () => {
    const progress = getRebaseProgress({
      ...baseState,
      currentCommit: "b2",
      currentSubject: "second",
      done: [
        { command: "pick", commit: "a1", subject: "first", raw: "pick a1 first" },
        { command: "pick", commit: "b2", subject: "second", raw: "pick b2 second" },
      ],
      todo: [{ command: "pick", commit: "c3", subject: "third", raw: "pick c3 third" }],
    });

    expect(progress.currentStep).toBe(2);
    expect(progress.totalSteps).toBe(3);
    expect(progress.label).toBe("Step 2/3: second");
  });
});

describe("checkpoint refs", () => {
  test("sanitizes session ref segments", () => {
    expect(sanitizeRefSegment("session 1/2")).toBe("session-1-2");
    expect(checkpointRef("session 1/2", 3)).toBe("refs/rebase-helper/checkpoints/session-1-2/step-3");
    expect(() => sanitizeRefSegment("..")).toThrow();
    expect(() => checkpointRef("ok", 0)).toThrow();
  });
});

describe("rewind safety", () => {
  test("requires an earlier clean checkpoint", async () => {
    await expect(rewindToCheckpoint({ runtime: runtime(), cwd: "/repo", state: baseState, checkpoint: undefined })).rejects.toThrow("Checkpoint not found");
    await expect(rewindToCheckpoint({ runtime: runtime(), cwd: "/repo", state: { ...baseState, stagedFiles: ["a.txt"], done: [{ command: "pick", commit: "a", subject: "a", raw: "pick a a" }] }, checkpoint: checkpoint(1) })).rejects.toThrow("Refusing to rewind");
  });
});
