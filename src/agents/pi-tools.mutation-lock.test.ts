import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import { describe, expect, it } from "vitest";
import { wrapToolMutationLock } from "./pi-tools.read.js";
import type { AnyAgentTool } from "./pi-tools.types.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function textResult(text: string): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text }],
    details: undefined,
  };
}

async function waitUntil(assertFn: () => void, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  let lastError: unknown;
  while (Date.now() - start < timeoutMs) {
    try {
      assertFn();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("waitUntil assertion timed out");
}

describe("wrapToolMutationLock", () => {
  it("serializes same-path write calls", async () => {
    const firstGate = deferred();
    const events: string[] = [];
    let firstStarted = false;

    const base: AnyAgentTool = {
      name: "write",
      label: "write",
      description: "test write",
      parameters: {},
      execute: async (_toolCallId, params) => {
        const record = params as Record<string, unknown>;
        const content = typeof record.content === "string" ? record.content : "";
        events.push(`start:${content}`);
        if (!firstStarted) {
          firstStarted = true;
          await firstGate.promise;
        }
        events.push(`end:${content}`);
        return textResult(content);
      },
    };

    const wrapped = wrapToolMutationLock(base, process.cwd());

    const p1 = wrapped.execute("call-1", { path: "same.txt", content: "one" });
    const p2 = wrapped.execute("call-2", { file_path: "same.txt", content: "two" });

    await waitUntil(() => {
      expect(events).toHaveLength(1);
      expect(events[0]).toMatch(/^start:(one|two)$/);
    });

    firstGate.resolve();

    await expect(p1).resolves.toMatchObject({ content: [{ type: "text", text: "one" }] });
    await expect(p2).resolves.toMatchObject({ content: [{ type: "text", text: "two" }] });
    expect(events.filter((entry) => entry.startsWith("start:"))).toHaveLength(2);
    expect(events.filter((entry) => entry.startsWith("end:"))).toHaveLength(2);
  });

  it("canonicalizes container/host path aliases to the same lock key", async () => {
    const gate = deferred();
    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    let firstStarted = false;

    const base: AnyAgentTool = {
      name: "write",
      label: "write",
      description: "test write",
      parameters: {},
      execute: async (_toolCallId, params) => {
        const record = params as Record<string, unknown>;
        const content = typeof record.content === "string" ? record.content : "";
        active += 1;
        maxActive = Math.max(maxActive, active);
        events.push(`start:${content}`);
        if (!firstStarted) {
          firstStarted = true;
          await gate.promise;
        }
        events.push(`end:${content}`);
        active -= 1;
        return textResult(content);
      },
    };

    const wrapped = wrapToolMutationLock(base, process.cwd(), {
      containerWorkdir: "/workspace",
    });

    const p1 = wrapped.execute("call-1", { path: "a.txt", content: "one" });
    const p2 = wrapped.execute("call-2", { path: "/workspace/a.txt", content: "two" });

    await waitUntil(() => {
      expect(events.length).toBe(1);
    });

    gate.resolve();
    await Promise.all([p1, p2]);

    expect(maxActive).toBe(1);
    expect(events).toHaveLength(4);
  });

  it("serializes symlink aliases to the same file path", async () => {
    const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-mutation-lock-"));
    const realDir = path.join(fixtureRoot, "real");
    const linkDir = path.join(fixtureRoot, "link");
    await fs.mkdir(realDir, { recursive: true });
    await fs.symlink(realDir, linkDir);

    const gate = deferred();
    const events: string[] = [];
    let firstStarted = false;

    const base: AnyAgentTool = {
      name: "write",
      label: "write",
      description: "test write",
      parameters: {},
      execute: async (_toolCallId, params) => {
        const record = params as Record<string, unknown>;
        const content = typeof record.content === "string" ? record.content : "";
        events.push(`start:${content}`);
        if (!firstStarted) {
          firstStarted = true;
          await gate.promise;
        }
        events.push(`end:${content}`);
        return textResult(content);
      },
    };

    const wrapped = wrapToolMutationLock(base, fixtureRoot);
    const p1 = wrapped.execute("call-1", {
      path: path.join("real", "same.txt"),
      content: "one",
    });
    const p2 = wrapped.execute("call-2", {
      path: path.join("link", "same.txt"),
      content: "two",
    });

    await waitUntil(() => {
      expect(events.length).toBe(1);
    });

    gate.resolve();
    await Promise.all([p1, p2]);
    expect(events.filter((entry) => entry.startsWith("start:"))).toHaveLength(2);
    expect(events.filter((entry) => entry.startsWith("end:"))).toHaveLength(2);

    await fs.rm(fixtureRoot, { recursive: true, force: true });
  });

  it("allows different paths to run concurrently", async () => {
    const firstStarted = deferred();
    const releaseBoth = deferred();
    const events: string[] = [];

    const base: AnyAgentTool = {
      name: "edit",
      label: "edit",
      description: "test edit",
      parameters: {},
      execute: async (_toolCallId, params) => {
        const record = params as Record<string, unknown>;
        const filePath =
          typeof record.path === "string"
            ? record.path
            : typeof record.file_path === "string"
              ? record.file_path
              : "";
        events.push(`start:${filePath}`);
        if (filePath === "a.txt") {
          firstStarted.resolve();
        }
        await releaseBoth.promise;
        events.push(`end:${filePath}`);
        return textResult(filePath);
      },
    };

    const wrapped = wrapToolMutationLock(base, process.cwd());

    const p1 = wrapped.execute("call-1", { path: "a.txt", oldText: "a", newText: "A" });
    await firstStarted.promise;
    const p2 = wrapped.execute("call-2", { path: "b.txt", old_string: "b", new_string: "B" });

    await waitUntil(() => {
      expect(events).toEqual(["start:a.txt", "start:b.txt"]);
    });

    releaseBoth.resolve();
    await Promise.all([p1, p2]);

    expect(events).toContain("end:a.txt");
    expect(events).toContain("end:b.txt");
  });
});
