import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getMemorySearchManager, type MemoryIndexManager } from "./index.js";
import "./test-runtime-mocks.js";

// Mock with null provider to simulate FTS-only mode (no embedding API key)
vi.mock("./embeddings.js", () => ({
  createEmbeddingProvider: async () => ({
    requestedProvider: "auto",
    provider: null,
    providerUnavailableReason: 'No API key found for provider "openai"',
  }),
}));

describe("FTS-only memory indexing (no embedding provider)", () => {
  let fixtureRoot = "";
  let workspaceDir = "";
  let memoryDir = "";
  let indexPath = "";
  const managersForCleanup = new Set<MemoryIndexManager>();

  beforeAll(async () => {
    fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-fts-only-"));
    workspaceDir = path.join(fixtureRoot, "workspace");
    memoryDir = path.join(workspaceDir, "memory");
    indexPath = path.join(workspaceDir, "index-fts-only.sqlite");

    await fs.mkdir(memoryDir, { recursive: true });
    await fs.writeFile(
      path.join(workspaceDir, "MEMORY.md"),
      "# Project Notes\nEvoMap integration details.\nAPI endpoint documentation.",
    );
    await fs.writeFile(
      path.join(memoryDir, "2026-02-25.md"),
      "# Daily Log\nDiscussed EvoMap topology changes.\nFixed routing bug in gateway.",
    );
  });

  afterAll(async () => {
    await Promise.all(Array.from(managersForCleanup).map((m) => m.close()));
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.stubEnv("OPENCLAW_TEST_MEMORY_UNSAFE_REINDEX", "1");
  });

  type TestCfg = Parameters<typeof getMemorySearchManager>[0]["cfg"];

  function createCfg(): TestCfg {
    return {
      agents: {
        defaults: {
          workspace: workspaceDir,
          memorySearch: {
            provider: "openai",
            store: { path: indexPath, vector: { enabled: false } },
            chunking: { tokens: 4000, overlap: 0 },
            sync: { watch: false, onSessionStart: false, onSearch: true },
            query: {
              minScore: 0,
              hybrid: { enabled: true, vectorWeight: 0, textWeight: 1 },
            },
          },
        },
        list: [{ id: "main", default: true }],
      },
    };
  }

  it("indexes memory files and populates FTS table without an embedding provider", async () => {
    const cfg = createCfg();
    const result = await getMemorySearchManager({ cfg, agentId: "main" });
    expect(result.manager).not.toBeNull();
    if (!result.manager) {
      throw new Error("manager missing");
    }
    const manager = result.manager as MemoryIndexManager;
    managersForCleanup.add(manager);

    await manager.sync({ reason: "test", force: true });

    const status = manager.status();
    // Files and chunks should be indexed even without an embedding provider
    expect(status.files).toBeGreaterThan(0);
    expect(status.chunks).toBeGreaterThan(0);
    expect(status.provider).toBe("none");
    expect(status.custom?.searchMode).toBe("fts-only");
  });

  it("returns keyword search results in FTS-only mode", async () => {
    const cfg = createCfg();
    const result = await getMemorySearchManager({ cfg, agentId: "main" });
    expect(result.manager).not.toBeNull();
    if (!result.manager) {
      throw new Error("manager missing");
    }
    const manager = result.manager as MemoryIndexManager;
    managersForCleanup.add(manager);

    // FTS may not be available in all test environments
    const status = manager.status();
    if (!status.fts?.available) {
      return;
    }

    await manager.sync({ reason: "test", force: true });

    const results = await manager.search("EvoMap");
    expect(results.length).toBeGreaterThan(0);
    // At least one result should reference a memory file
    expect(results.some((r) => r.path.includes("memory") || r.path === "MEMORY.md")).toBe(true);
  });
});
