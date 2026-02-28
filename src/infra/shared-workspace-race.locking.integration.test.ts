import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import { describe, expect, it } from "vitest";
import { wrapToolMutationLock } from "../agents/pi-tools.read.js";
import type { AnyAgentTool } from "../agents/pi-tools.types.js";

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function textResult(text: string): AgentToolResult<unknown> {
  return { content: [{ type: "text", text }], details: undefined };
}

describe("shared-workspace race integration", () => {
  it("shows lost updates without mutation locking", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-race-unlocked-"));
    const file = path.join(dir, "shared.txt");
    await fs.writeFile(file, "seed\n", "utf8");

    const base: AnyAgentTool = {
      name: "write",
      label: "write",
      description: "integration repro",
      parameters: {},
      execute: async (_toolCallId, params) => {
        const record = params as Record<string, unknown>;
        const filePath = typeof record.path === "string" ? record.path : "";
        const marker = typeof record.content === "string" ? record.content : "";
        const snapshot = await fs.readFile(filePath, "utf8");
        await sleep(marker.includes("A") ? 25 : 5);
        await fs.writeFile(filePath, `${snapshot}${marker}\n`, "utf8");
        return textResult(marker);
      },
    };

    await Promise.all([
      base.execute("c1", { path: file, content: "agent-A" }),
      base.execute("c2", { path: file, content: "agent-B" }),
    ]);

    const finalText = await fs.readFile(file, "utf8");
    await fs.rm(dir, { recursive: true, force: true });

    const hasA = finalText.includes("agent-A");
    const hasB = finalText.includes("agent-B");
    expect(hasA && hasB).toBe(false);
  });

  it("preserves both updates when sharedWorkspaceLocking is enabled", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-race-locked-"));
    const file = path.join(dir, "shared.txt");
    await fs.writeFile(file, "seed\n", "utf8");

    const base: AnyAgentTool = {
      name: "write",
      label: "write",
      description: "integration repro",
      parameters: {},
      execute: async (_toolCallId, params) => {
        const record = params as Record<string, unknown>;
        const filePath = typeof record.path === "string" ? record.path : "";
        const marker = typeof record.content === "string" ? record.content : "";
        const snapshot = await fs.readFile(filePath, "utf8");
        await sleep(marker.includes("A") ? 25 : 5);
        await fs.writeFile(filePath, `${snapshot}${marker}\n`, "utf8");
        return textResult(marker);
      },
    };

    // Equivalent behavior to enabling agents.defaults.sharedWorkspaceLocking.enabled
    const locked = wrapToolMutationLock(base, dir);

    await Promise.all([
      locked.execute("c1", { path: file, content: "agent-A" }),
      locked.execute("c2", { path: file, content: "agent-B" }),
    ]);

    const finalText = await fs.readFile(file, "utf8");
    await fs.rm(dir, { recursive: true, force: true });

    expect(finalText).toContain("agent-A");
    expect(finalText).toContain("agent-B");
  });
});
