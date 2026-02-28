import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPluginRegistry, type PluginRecord } from "./registry.js";
import type { PluginRuntime } from "./runtime/types.js";

// ---------------------------------------------------------------------------
// Mocked modules – resetSession loads these via dynamic import()
// ---------------------------------------------------------------------------

const mockLoadConfig = vi.fn().mockReturnValue({
  session: {},
  hooks: { internal: { enabled: false } },
});

const mockResolveGatewaySessionStoreTarget = vi.fn();
const mockLoadSessionEntry = vi.fn();
const mockArchiveSessionTranscripts = vi.fn().mockReturnValue([]);
const mockCreateInternalHookEvent = vi.fn().mockReturnValue({ type: "command" });
const mockTriggerInternalHook = vi.fn().mockResolvedValue(undefined);
const mockClearBootstrapSnapshot = vi.fn();
const mockAbortEmbeddedPiRun = vi.fn();
const mockWaitForEmbeddedPiRunEnd = vi.fn().mockResolvedValue(true);
const mockStopSubagentsForRequester = vi.fn();
const mockClearSessionQueues = vi.fn();
const mockIsSubagentSessionKey = vi.fn().mockReturnValue(false);
const mockUnbindThreadBindingsBySessionKey = vi.fn();
const mockGetGlobalHookRunner = vi.fn().mockReturnValue(null);
const mockSnapshotSessionOrigin = vi.fn().mockReturnValue(undefined);
const mockUpdateSessionStore = vi.fn();

vi.mock("../config/config.js", () => ({
  loadConfig: (...args: unknown[]) => mockLoadConfig(...args),
}));

vi.mock("../config/sessions.js", () => ({
  snapshotSessionOrigin: (...args: unknown[]) => mockSnapshotSessionOrigin(...args),
  updateSessionStore: (...args: unknown[]) => mockUpdateSessionStore(...args),
}));

vi.mock("../gateway/session-utils.js", async (importOriginal) => {
  // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- required by tsgo
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    resolveGatewaySessionStoreTarget: (...args: unknown[]) =>
      mockResolveGatewaySessionStoreTarget(...args),
    loadSessionEntry: (...args: unknown[]) => mockLoadSessionEntry(...args),
    archiveSessionTranscripts: (...args: unknown[]) => mockArchiveSessionTranscripts(...args),
  };
});

vi.mock("../hooks/internal-hooks.js", async (importOriginal) => {
  // oxlint-disable-next-line typescript/no-unnecessary-type-assertion -- required by tsgo
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    createInternalHookEvent: (...args: unknown[]) => mockCreateInternalHookEvent(...args),
    triggerInternalHook: (...args: unknown[]) => mockTriggerInternalHook(...args),
  };
});

vi.mock("../agents/bootstrap-cache.js", () => ({
  clearBootstrapSnapshot: (...args: unknown[]) => mockClearBootstrapSnapshot(...args),
}));

vi.mock("../agents/pi-embedded.js", () => ({
  abortEmbeddedPiRun: (...args: unknown[]) => mockAbortEmbeddedPiRun(...args),
  waitForEmbeddedPiRunEnd: (...args: unknown[]) => mockWaitForEmbeddedPiRunEnd(...args),
}));

vi.mock("../auto-reply/reply/abort.js", () => ({
  stopSubagentsForRequester: (...args: unknown[]) => mockStopSubagentsForRequester(...args),
}));

vi.mock("../auto-reply/reply/queue.js", () => ({
  clearSessionQueues: (...args: unknown[]) => mockClearSessionQueues(...args),
}));

vi.mock("../routing/session-key.js", () => ({
  isSubagentSessionKey: (...args: unknown[]) => mockIsSubagentSessionKey(...args),
}));

vi.mock("../discord/monitor/thread-bindings.js", () => ({
  unbindThreadBindingsBySessionKey: (...args: unknown[]) =>
    mockUnbindThreadBindingsBySessionKey(...args),
}));

vi.mock("./hook-runner-global.js", () => ({
  getGlobalHookRunner: (...args: unknown[]) => mockGetGlobalHookRunner(...args),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Generate a unique key per test to avoid cooldown interference. */
let keyCounter = 0;
function uniqueKey(prefix = "test") {
  return `${prefix}-${++keyCounter}-${randomUUID().slice(0, 8)}`;
}

function makePluginRecord(id = "test-plugin"): PluginRecord {
  return {
    id,
    name: id,
    source: `/tmp/${id}/index.js`,
    origin: "global",
    enabled: true,
    status: "loaded",
    toolNames: [],
    hookNames: [],
    channelIds: [],
    providerIds: [],
    gatewayMethods: [],
    cliCommands: [],
    services: [],
    commands: [],
    httpHandlers: 0,
    hookCount: 0,
    configSchema: false,
  };
}

const dummyLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};

const dummyRuntime = {
  version: "test",
} as unknown as PluginRuntime;

function makeSessionEntry(overrides?: Record<string, unknown>) {
  return {
    sessionId: randomUUID(),
    updatedAt: Date.now(),
    systemSent: false,
    abortedLastRun: false,
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    thinkingLevel: "low",
    model: "test-model",
    modelProvider: "test-provider",
    label: "test-label",
    ...overrides,
  };
}

function setupDefaultMocks(key: string, entry?: ReturnType<typeof makeSessionEntry>) {
  const sessionEntry = entry ?? makeSessionEntry();

  mockResolveGatewaySessionStoreTarget.mockReturnValue({
    agentId: "default",
    storePath: "/tmp/test-sessions",
    canonicalKey: key,
    storeKeys: [key],
  });

  mockLoadSessionEntry.mockReturnValue({
    cfg: {},
    storePath: "/tmp/test-sessions",
    store: { [key]: sessionEntry },
    entry: sessionEntry,
    canonicalKey: key,
    legacyKey: undefined,
  });

  const newSessionId = randomUUID();
  mockUpdateSessionStore.mockImplementation(
    async (_storePath: string, mutator: (store: Record<string, unknown>) => unknown) => {
      const store: Record<string, unknown> = { [key]: sessionEntry };
      return mutator(store) ?? { sessionId: newSessionId, updatedAt: Date.now() };
    },
  );

  return { sessionEntry, newSessionId };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("api.resetSession", () => {
  let api: ReturnType<ReturnType<typeof createPluginRegistry>["createApi"]>;

  beforeEach(() => {
    vi.clearAllMocks();

    const reg = createPluginRegistry({
      logger: dummyLogger,
      runtime: dummyRuntime,
    });
    const record = makePluginRecord();
    reg.registry.plugins.push(record);
    api = reg.createApi(record, {
      config: { hooks: { internal: { enabled: false } } } as unknown as typeof api.config,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns error for empty key", async () => {
    const result = await api.resetSession("");
    expect(result.ok).toBe(false);
    expect(result.error).toBe("key required");
    expect(result.key).toBe("");
  });

  it("returns error for whitespace-only key", async () => {
    const result = await api.resetSession("   ");
    expect(result.ok).toBe(false);
    expect(result.error).toBe("key required");
  });

  it("creates a new session ID on successful reset", async () => {
    const key = uniqueKey("new-session");
    setupDefaultMocks(key);
    const result = await api.resetSession(key);
    expect(result.ok).toBe(true);
    expect(result.key).toBe(key);
    expect(result.sessionId).toBeDefined();
  });

  it("fires internal hooks with correct command source", async () => {
    const key = uniqueKey("hooks");
    setupDefaultMocks(key);
    await api.resetSession(key);

    expect(mockCreateInternalHookEvent).toHaveBeenCalledWith(
      "command",
      "new",
      key,
      expect.objectContaining({
        commandSource: "plugin:test-plugin",
      }),
    );
    expect(mockTriggerInternalHook).toHaveBeenCalledOnce();
  });

  it('uses "reset" reason when specified', async () => {
    const key = uniqueKey("reset-reason");
    setupDefaultMocks(key);
    await api.resetSession(key, "reset");

    expect(mockCreateInternalHookEvent).toHaveBeenCalledWith(
      "command",
      "reset",
      key,
      expect.objectContaining({
        commandSource: "plugin:test-plugin",
      }),
    );
  });

  it('defaults to "new" reason', async () => {
    const key = uniqueKey("default-reason");
    setupDefaultMocks(key);
    await api.resetSession(key);

    expect(mockCreateInternalHookEvent).toHaveBeenCalledWith(
      "command",
      "new",
      expect.any(String),
      expect.any(Object),
    );
  });

  it("performs runtime cleanup for existing sessions", async () => {
    const key = uniqueKey("cleanup");
    const entry = makeSessionEntry();
    setupDefaultMocks(key, entry);

    await api.resetSession(key);

    expect(mockClearSessionQueues).toHaveBeenCalledOnce();
    expect(mockClearBootstrapSnapshot).toHaveBeenCalledWith(key);
    expect(mockStopSubagentsForRequester).toHaveBeenCalledWith(
      expect.objectContaining({ requesterSessionKey: key }),
    );
    expect(mockAbortEmbeddedPiRun).toHaveBeenCalledWith(entry.sessionId);
    expect(mockWaitForEmbeddedPiRunEnd).toHaveBeenCalledWith(entry.sessionId, 15_000);
  });

  it("returns error when session is still active", async () => {
    const key = uniqueKey("active");
    setupDefaultMocks(key);
    mockWaitForEmbeddedPiRunEnd.mockResolvedValueOnce(false);

    const result = await api.resetSession(key);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("still active");
  });

  it("archives old transcripts after reset", async () => {
    const key = uniqueKey("archive");
    const entry = makeSessionEntry();
    setupDefaultMocks(key, entry);

    await api.resetSession(key);

    expect(mockArchiveSessionTranscripts).toHaveBeenCalledWith(
      expect.objectContaining({
        storePath: "/tmp/test-sessions",
        reason: "reset",
      }),
    );
  });

  it("emits lifecycle event for existing entries", async () => {
    const key = uniqueKey("lifecycle");
    setupDefaultMocks(key);

    await api.resetSession(key);

    expect(mockUnbindThreadBindingsBySessionKey).toHaveBeenCalledWith(
      expect.objectContaining({
        targetSessionKey: key,
        reason: "session-reset",
        sendFarewell: true,
      }),
    );
  });

  it("does not emit lifecycle event for non-existing entries", async () => {
    const key = uniqueKey("nonexist");
    mockResolveGatewaySessionStoreTarget.mockReturnValue({
      agentId: "default",
      storePath: "/tmp/test-sessions",
      canonicalKey: key,
      storeKeys: [key],
    });
    mockLoadSessionEntry.mockReturnValue({
      cfg: {},
      storePath: "/tmp/test-sessions",
      store: {},
      entry: undefined,
      canonicalKey: key,
      legacyKey: undefined,
    });
    mockUpdateSessionStore.mockImplementation(async (_path: string, mutator: Function) => {
      return mutator({}) ?? { sessionId: randomUUID() };
    });

    await api.resetSession(key);

    expect(mockUnbindThreadBindingsBySessionKey).not.toHaveBeenCalled();
  });

  it("cooldown blocks rapid resets on the same key", async () => {
    const key = uniqueKey("cooldown");
    setupDefaultMocks(key);

    const result1 = await api.resetSession(key);
    expect(result1.ok).toBe(true);

    const result2 = await api.resetSession(key);
    expect(result2.ok).toBe(false);
    expect(result2.error).toContain("reset cooldown");
  });

  it("cooldown allows resets on different keys", async () => {
    const keyA = uniqueKey("cd-a");
    const keyB = uniqueKey("cd-b");
    setupDefaultMocks(keyA);

    const result1 = await api.resetSession(keyA);
    expect(result1.ok).toBe(true);

    setupDefaultMocks(keyB);
    const result2 = await api.resetSession(keyB);
    expect(result2.ok).toBe(true);
  });

  it("returns error on unexpected exceptions", async () => {
    const key = uniqueKey("error");
    mockLoadConfig.mockImplementationOnce(() => {
      throw new Error("config not found");
    });

    const result = await api.resetSession(key);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("config not found");
  });

  it("trims key before processing", async () => {
    const key = uniqueKey("trim");
    setupDefaultMocks(key);
    await api.resetSession(`  ${key}  `);

    expect(mockResolveGatewaySessionStoreTarget).toHaveBeenCalledWith(
      expect.objectContaining({ key }),
    );
  });

  it("checks subagent session key for lifecycle event kind", async () => {
    const key = uniqueKey("subagent");
    setupDefaultMocks(key);
    mockIsSubagentSessionKey.mockReturnValueOnce(true);

    await api.resetSession(key);

    expect(mockIsSubagentSessionKey).toHaveBeenCalledWith(key);
    expect(mockUnbindThreadBindingsBySessionKey).toHaveBeenCalledWith(
      expect.objectContaining({
        targetKind: "subagent",
      }),
    );
  });

  it("runs subagent_ended hook when hook runner has handlers", async () => {
    const key = uniqueKey("hook-runner");
    setupDefaultMocks(key);
    const mockRunSubagentEnded = vi.fn().mockResolvedValue(undefined);
    mockGetGlobalHookRunner.mockReturnValue({
      hasHooks: (name: string) => name === "subagent_ended",
      runSubagentEnded: mockRunSubagentEnded,
    });

    await api.resetSession(key);

    expect(mockRunSubagentEnded).toHaveBeenCalledWith(
      expect.objectContaining({
        targetSessionKey: key,
        reason: "session-reset",
        outcome: "reset",
      }),
      expect.objectContaining({
        childSessionKey: key,
      }),
    );
  });

  it("preserves session settings in the new entry", async () => {
    const key = uniqueKey("preserve");
    const entry = makeSessionEntry({
      thinkingLevel: "high",
      model: "gpt-4",
      modelProvider: "openai",
      label: "my-session",
    });
    setupDefaultMocks(key, entry);

    await api.resetSession(key);

    expect(mockUpdateSessionStore).toHaveBeenCalledOnce();
    const mutator = mockUpdateSessionStore.mock.calls[0][1];
    const store: Record<string, unknown> = { [key]: entry };
    const nextEntry = mutator(store);

    expect(nextEntry.thinkingLevel).toBe("high");
    expect(nextEntry.model).toBe("gpt-4");
    expect(nextEntry.modelProvider).toBe("openai");
    expect(nextEntry.label).toBe("my-session");
    expect(nextEntry.inputTokens).toBe(0);
    expect(nextEntry.outputTokens).toBe(0);
    expect(nextEntry.totalTokens).toBe(0);
    expect(nextEntry.totalTokensFresh).toBe(true);
    expect(nextEntry.sessionId).toBeDefined();
    expect(nextEntry.sessionId).not.toBe(entry.sessionId);
  });
});
