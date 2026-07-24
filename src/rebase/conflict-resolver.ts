import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

export type ConflictChoice = "ours" | "theirs" | "both" | "manual";

export interface ConflictBlock {
  id: string;
  filePath: string;
  index: number;
  oursLabel: string;
  theirsLabel: string;
  ours: string[];
  theirs: string[];
}

export interface ConflictDecision {
  choice: ConflictChoice;
  note?: string;
}

interface ParsedConflict extends ConflictBlock {
  start: number;
  separator: number;
  end: number;
}

function resolveRepoPath(repoCwd: string, filePath: string): string {
  if (isAbsolute(filePath) || /^[A-Za-z]:[\\/]/.test(filePath) || filePath.startsWith("\\\\")) {
    throw new Error(`Conflict file path must be repo-relative: ${filePath}`);
  }

  const repoRoot = resolve(repoCwd);
  const fullPath = resolve(repoRoot, filePath);
  const repoRelative = relative(repoRoot, fullPath);
  if (!repoRelative || repoRelative.startsWith("..") || isAbsolute(repoRelative)) {
    throw new Error(`Conflict file path escapes the repository: ${filePath}`);
  }
  return fullPath;
}

function detectNewline(content: string): "\n" | "\r\n" {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

function splitLines(content: string): { lines: string[]; trailingNewline: boolean; newline: "\n" | "\r\n" } {
  return {
    lines: content.replace(/\r\n/g, "\n").split("\n"),
    trailingNewline: content.endsWith("\n"),
    newline: detectNewline(content),
  };
}

function joinLines(lines: string[], trailingNewline: boolean, newline: "\n" | "\r\n"): string {
  let output = lines.join(newline);
  if (trailingNewline && !output.endsWith(newline)) output += newline;
  return output;
}

function parseConflictLines(filePath: string, lines: string[]): ParsedConflict[] {
  const conflicts: ParsedConflict[] = [];
  let index = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const startLine = lines[i];
    if (!startLine.startsWith("<<<<<<<")) continue;

    const separator = lines.findIndex((line, offset) => offset > i && line.startsWith("======="));
    if (separator === -1) continue;
    const end = lines.findIndex((line, offset) => offset > separator && line.startsWith(">>>>>>>"));
    if (end === -1) continue;

    index += 1;
    const baseMarker = lines.findIndex((line, offset) => offset > i && offset < separator && line.startsWith("|||||||"));
    if (baseMarker !== -1) {
      throw new Error(`Conflict ${filePath}:${index} uses diff3/zdiff3 base markers, which are not supported by Rebase Helper yet. Please resolve this file manually or switch merge.conflictStyle to merge.`);
    }

    conflicts.push({
      id: `${filePath}:${index}`,
      filePath,
      index,
      start: i,
      separator,
      end,
      oursLabel: startLine.replace(/^<<<<<<<\s*/, "") || "HEAD",
      theirsLabel: lines[end].replace(/^>>>>>>>\s*/, "") || "incoming",
      ours: lines.slice(i + 1, separator),
      theirs: lines.slice(separator + 1, end),
    });
    i = end;
  }

  return conflicts;
}

export async function readConflictFile(repoCwd: string, filePath: string): Promise<ConflictBlock[]> {
  const fullPath = resolveRepoPath(repoCwd, filePath);
  const content = await readFile(fullPath, "utf-8");
  return parseConflictLines(filePath, splitLines(content).lines).map(({ start: _s, separator: _p, end: _e, ...block }) => block);
}

export async function readConflictFiles(repoCwd: string, filePaths: string[]): Promise<ConflictBlock[]> {
  const blocks = await Promise.all(filePaths.map((filePath) => readConflictFile(repoCwd, filePath)));
  return blocks.flat();
}

function replacementFor(conflict: ParsedConflict, decision: ConflictDecision | undefined): string[] | null {
  if (!decision || decision.choice === "manual") return null;
  if (decision.choice === "ours") return conflict.ours;
  if (decision.choice === "theirs") return conflict.theirs;
  return [...conflict.ours, ...conflict.theirs];
}

export async function applyConflictDecisions(
  repoCwd: string,
  filePath: string,
  decisions: Record<string, ConflictDecision>,
): Promise<{ applied: number; manual: number; remaining: number }> {
  const fullPath = resolveRepoPath(repoCwd, filePath);
  const content = await readFile(fullPath, "utf-8");
  const { lines, trailingNewline, newline } = splitLines(content);
  const conflicts = parseConflictLines(filePath, lines);
  let applied = 0;
  let manual = 0;

  for (const conflict of [...conflicts].reverse()) {
    const decision = decisions[conflict.id];
    if (decision?.choice === "manual") manual += 1;
    const replacement = replacementFor(conflict, decision);
    if (!replacement) continue;
    lines.splice(conflict.start, conflict.end - conflict.start + 1, ...replacement);
    applied += 1;
  }

  await writeFile(fullPath, joinLines(lines, trailingNewline, newline), "utf-8");
  const remaining = parseConflictLines(filePath, lines).length;
  return { applied, manual, remaining };
}
