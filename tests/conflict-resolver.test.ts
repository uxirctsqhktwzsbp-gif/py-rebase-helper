import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, test } from "bun:test";
import { applyConflictDecisions, readConflictFiles } from "../src/rebase/conflict-resolver.ts";

describe("conflict resolver", () => {
  test("reads and applies conflict choices", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rebase-helper-"));
    const file = "app.txt";
    await writeFile(join(dir, file), [
      "before",
      "<<<<<<< HEAD",
      "ours line",
      "=======",
      "theirs line",
      ">>>>>>> abc123",
      "after",
      "",
    ].join("\n"));

    const conflicts = await readConflictFiles(dir, [file]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].id).toBe("app.txt:1");
    expect(conflicts[0].ours).toEqual(["ours line"]);
    expect(conflicts[0].theirs).toEqual(["theirs line"]);

    const result = await applyConflictDecisions(dir, file, {
      "app.txt:1": { choice: "theirs" },
    });

    expect(result).toEqual({ applied: 1, manual: 0, remaining: 0 });
    expect(await readFile(join(dir, file), "utf-8")).toBe("before\ntheirs line\nafter\n");
  });

  test("rejects conflict paths that escape the repo", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rebase-helper-"));

    await expect(readConflictFiles(dir, ["../outside.txt"])).rejects.toThrow("escapes the repository");
    await expect(applyConflictDecisions(dir, "/tmp/outside.txt", {})).rejects.toThrow("repo-relative");
  });

  test("preserves CRLF newlines when applying choices", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rebase-helper-"));
    const file = "app.txt";
    await writeFile(join(dir, file), [
      "before",
      "<<<<<<< HEAD",
      "ours line",
      "=======",
      "theirs line",
      ">>>>>>> abc123",
      "after",
      "",
    ].join("\r\n"));

    await applyConflictDecisions(dir, file, {
      "app.txt:1": { choice: "ours" },
    });

    expect(await readFile(join(dir, file), "utf-8")).toBe("before\r\nours line\r\nafter\r\n");
  });

  test("rejects diff3 conflict markers instead of applying an unsafe resolution", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rebase-helper-"));
    const file = "app.txt";
    await writeFile(join(dir, file), [
      "<<<<<<< HEAD",
      "ours line",
      "||||||| base",
      "base line",
      "=======",
      "theirs line",
      ">>>>>>> abc123",
      "",
    ].join("\n"));

    await expect(readConflictFiles(dir, [file])).rejects.toThrow("diff3/zdiff3");
    await expect(applyConflictDecisions(dir, file, {
      "app.txt:1": { choice: "theirs" },
    })).rejects.toThrow("diff3/zdiff3");
  });
});
