import { randomBytes } from "node:crypto";
import type { RebaseRuntime, RebaseState } from "./core.js";
import { getRebaseProgress, sanitizeRefSegment } from "./core.js";

export interface RebaseCheckpoint {
  id: string;
  sessionId: string;
  step: number;
  totalSteps: number;
  label: string;
  ref: string;
  head: string;
  subject?: string;
  branch?: string;
  doneCount: number;
  todoCount: number;
  current: boolean;
  complete: boolean;
  rewindable: boolean;
  createdAt: string;
}

export class CheckpointError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function createCheckpointSessionId(): string {
  return randomBytes(9).toString("base64url");
}

export function checkpointRef(sessionId: string, step: number): string {
  const safeSession = sanitizeRefSegment(sessionId);
  if (!Number.isInteger(step) || step < 1) throw new Error("Checkpoint step must be a positive integer");
  return `refs/rebase-helper/checkpoints/${safeSession}/step-${step}`;
}

export class RebaseCheckpointStore {
  private checkpoints = new Map<number, RebaseCheckpoint>();

  constructor(private sessionId: string) {}

  list(currentState?: RebaseState): RebaseCheckpoint[] {
    const progress = currentState ? getRebaseProgress(currentState) : undefined;
    return [...this.checkpoints.values()]
      .sort((a, b) => a.step - b.step)
      .map((checkpoint) => ({
        ...checkpoint,
        current: progress ? checkpoint.step === progress.currentStep : checkpoint.current,
        complete: progress ? checkpoint.step < progress.currentStep : checkpoint.complete,
        rewindable: progress ? checkpoint.step < progress.currentStep : checkpoint.rewindable,
      }));
  }

  get(step: number): RebaseCheckpoint | undefined {
    return this.checkpoints.get(step);
  }

  async create(runtime: RebaseRuntime, cwd: string, state: RebaseState): Promise<RebaseCheckpoint> {
    const progress = getRebaseProgress(state);
    const rev = await runtime.runGit(["rev-parse", "--verify", "HEAD"], { cwd });
    if (rev.exitCode !== 0 || !rev.stdout.trim()) {
      throw new CheckpointError(500, rev.stderr || "Unable to resolve HEAD for checkpoint");
    }

    const head = rev.stdout.trim();
    const ref = checkpointRef(this.sessionId, progress.currentStep);
    const update = await runtime.runGit(["update-ref", ref, head], { cwd });
    if (update.exitCode !== 0) {
      throw new CheckpointError(500, update.stderr || `Unable to create checkpoint ref ${ref}`);
    }

    const checkpoint: RebaseCheckpoint = {
      id: `${this.sessionId}:${progress.currentStep}`,
      sessionId: this.sessionId,
      step: progress.currentStep,
      totalSteps: progress.totalSteps,
      label: progress.label,
      ref,
      head,
      subject: state.currentSubject,
      branch: state.branch,
      doneCount: state.done.length,
      todoCount: state.todo.length,
      current: true,
      complete: false,
      rewindable: false,
      createdAt: new Date().toISOString(),
    };
    this.checkpoints.set(progress.currentStep, checkpoint);
    return checkpoint;
  }
}

export async function rewindToCheckpoint(args: {
  runtime: RebaseRuntime;
  cwd: string;
  state: RebaseState;
  checkpoint: RebaseCheckpoint | undefined;
}): Promise<{ ok: true; message: string; checkpoint: RebaseCheckpoint }> {
  const { runtime, cwd, state, checkpoint } = args;
  if (!checkpoint) throw new CheckpointError(404, "Checkpoint not found");
  const progress = getRebaseProgress(state);
  if (checkpoint.step >= progress.currentStep) {
    throw new CheckpointError(409, "Only earlier checkpoints can be rewound to");
  }
  const conflictFiles = new Set(state.unmergedFiles);
  const stagedNonConflict = state.stagedFiles.filter((file) => !conflictFiles.has(file));
  const unstagedNonConflict = state.unstagedFiles.filter((file) => !conflictFiles.has(file));
  if (stagedNonConflict.length > 0 || unstagedNonConflict.length > 0 || state.untrackedFiles.length > 0) {
    throw new CheckpointError(409, "Refusing to rewind with non-conflict staged, unstaged, or untracked changes. Commit/stash/clean them first.");
  }

  const verify = await runtime.runGit(["rev-parse", "--verify", checkpoint.ref], { cwd });
  if (verify.exitCode !== 0) throw new CheckpointError(404, "Checkpoint Git ref no longer exists");

  if (state.inProgress) {
    if (checkpoint.step !== 1) {
      throw new CheckpointError(409, "Replay rewind currently supports returning to the first checkpoint only. Later-step replay needs recorded prior resolutions.");
    }
    if (!state.onto || !state.branch) {
      throw new CheckpointError(409, "Cannot replay this rebase because its onto commit or branch name is unavailable");
    }

    const abort = await runtime.runGit(["rebase", "--abort"], { cwd, timeoutMs: 30_000 });
    if (abort.exitCode !== 0) throw new CheckpointError(500, abort.stderr || abort.stdout || "git rebase --abort failed");

    const replay = await runtime.runGit(["rebase", state.onto, state.branch], { cwd, timeoutMs: 60_000 });
    if (replay.exitCode !== 0) {
      const conflicts = await runtime.runGit(["diff", "--name-only", "--diff-filter=U"], { cwd });
      const hasConflict = conflicts.exitCode === 0 && conflicts.stdout.trim().length > 0;
      if (!hasConflict) throw new CheckpointError(500, replay.stderr || replay.stdout || "git rebase replay failed");
    }

    return { ok: true, message: `Replayed the rebase back to ${checkpoint.label}. Review the restored conflict state before continuing.`, checkpoint };
  }

  const reset = await runtime.runGit(["reset", "--hard", checkpoint.ref], { cwd, timeoutMs: 30_000 });
  if (reset.exitCode !== 0) throw new CheckpointError(500, reset.stderr || reset.stdout || "git reset failed");

  return { ok: true, message: `Rewound working tree to ${checkpoint.label}. Review the state before continuing.`, checkpoint };
}
