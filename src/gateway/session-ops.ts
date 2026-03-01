import { randomUUID } from "node:crypto";
import { resolveDefaultAgentId } from "../agents/agent-scope.js";
import { clearBootstrapSnapshot } from "../agents/bootstrap-cache.js";
import { abortEmbeddedPiRun, waitForEmbeddedPiRunEnd } from "../agents/pi-embedded.js";
import { stopSubagentsForRequester } from "../auto-reply/reply/abort.js";
import { clearSessionQueues } from "../auto-reply/reply/queue.js";
import { type OpenClawConfig, loadConfig } from "../config/config.js";
import {
  snapshotSessionOrigin,
  updateSessionStore,
  type SessionEntry,
} from "../config/sessions.js";
import { loadSessionStore } from "../config/sessions/store.js";
import { unbindThreadBindingsBySessionKey } from "../discord/monitor/thread-bindings.js";
import { logVerbose } from "../globals.js";
import { createInternalHookEvent, triggerInternalHook } from "../hooks/internal-hooks.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import {
  isSubagentSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import {
  archiveSessionTranscripts,
  loadSessionEntry,
  resolveGatewaySessionStoreTarget,
  resolveSessionModelRef,
} from "./session-utils.js";

export type ResetSessionResult =
  | {
      ok: true;
      key: string;
      entry: SessionEntry;
      oldSessionId?: string;
    }
  | {
      ok: false;
      key: string;
      error: string;
    };

const ACP_CLEANUP_TIMEOUT_MS = 15_000;

async function runAcpCleanupOp(op: () => Promise<unknown>): Promise<"ok" | "timeout" | "error"> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ACP_CLEANUP_TIMEOUT_MS);
  });
  const result = await Promise.race([
    op()
      .then(() => "ok" as const)
      .catch(() => "error" as const),
    timeout,
  ]);
  if (timer) {
    clearTimeout(timer);
  }
  return result;
}

/**
 * Reset a session by key: fire hooks, clean up runtime, mint a new session ID,
 * archive old transcripts, and emit lifecycle events.
 *
 * This is the shared implementation used by both the `sessions.reset` gateway
 * handler and `api.resetSession()` in the plugin SDK.
 */
export async function resetSessionByKey(params: {
  key: string;
  reason?: "new" | "reset";
  commandSource: string;
  /** When called from the gateway handler, the store mutator needs to run
   *  `migrateAndPruneSessionStoreKey` on the store. Pass the function here
   *  so the gateway can inject its migration logic. When omitted (plugin SDK),
   *  the canonical key from `resolveGatewaySessionStoreTarget` is used directly. */
  migrateStore?: (params: {
    cfg: OpenClawConfig;
    key: string;
    store: Record<string, SessionEntry>;
  }) => { primaryKey: string };
}): Promise<ResetSessionResult> {
  const { key, reason = "new", commandSource, migrateStore } = params;

  const cfg = loadConfig();
  const target = resolveGatewaySessionStoreTarget({ cfg, key });
  let { entry, legacyKey, canonicalKey } = loadSessionEntry(key);

  // If loadSessionEntry didn't find the entry (it only checks canonicalKey and
  // raw key), scan target.storeKeys for alias-only entries so runtime cleanup
  // (ACP, embedded pi) is not skipped.  (#29985 review comment 6)
  if (!entry) {
    const store = loadSessionStore(target.storePath);
    for (const sk of target.storeKeys) {
      if (store[sk]) {
        entry = store[sk];
        legacyKey = sk;
        break;
      }
    }
  }

  const hadExistingEntry = Boolean(entry);
  const commandReason = reason === "reset" ? "reset" : "new";

  // 1. Fire internal hooks
  const hookEvent = createInternalHookEvent("command", commandReason, target.canonicalKey ?? key, {
    sessionEntry: entry,
    previousSessionEntry: entry,
    commandSource,
    cfg,
  });
  await triggerInternalHook(hookEvent);

  // 2. Runtime cleanup
  const sessionId = entry?.sessionId;
  const queueKeys = new Set<string>(target.storeKeys);
  queueKeys.add(target.canonicalKey);
  if (sessionId) {
    queueKeys.add(sessionId);
  }
  clearSessionQueues([...queueKeys]);
  clearBootstrapSnapshot(target.canonicalKey);
  stopSubagentsForRequester({ cfg, requesterSessionKey: target.canonicalKey });

  if (sessionId) {
    abortEmbeddedPiRun(sessionId);
    const ended = await waitForEmbeddedPiRunEnd(sessionId, 15_000);
    if (!ended) {
      return {
        ok: false,
        key: target.canonicalKey ?? key,
        error: `Session ${key} is still active; try again in a moment.`,
      };
    }
  }

  // 3. ACP cleanup
  if (entry?.acp) {
    const sessionKey = legacyKey ?? canonicalKey ?? target.canonicalKey ?? key;
    try {
      const { getAcpSessionManager } = await import("../acp/control-plane/manager.js");
      const acpManager = getAcpSessionManager();

      const cancelResult = await runAcpCleanupOp(() =>
        acpManager.cancelSession({ cfg, sessionKey, reason: "session-reset" }),
      );
      if (cancelResult === "timeout") {
        return {
          ok: false,
          key: target.canonicalKey ?? key,
          error: `Session ${key} is still active; try again in a moment.`,
        };
      }
      if (cancelResult === "error") {
        logVerbose(`sessions.reset: ACP cancel failed for ${sessionKey}`);
      }

      const closeResult = await runAcpCleanupOp(() =>
        acpManager.closeSession({
          cfg,
          sessionKey,
          reason: "session-reset",
          requireAcpSession: false,
          allowBackendUnavailable: true,
        }),
      );
      if (closeResult === "timeout") {
        return {
          ok: false,
          key: target.canonicalKey ?? key,
          error: `Session ${key} is still active; try again in a moment.`,
        };
      }
      if (closeResult === "error") {
        logVerbose(`sessions.reset: ACP close failed for ${sessionKey}`);
      }
    } catch {
      /* best effort — ACP module may not be available */
    }
  }

  // 4. Mint new session
  let oldSessionId: string | undefined;
  let oldSessionFile: string | undefined;
  const next = await updateSessionStore(target.storePath, (store) => {
    let primaryKey: string;
    if (migrateStore) {
      const result = migrateStore({ cfg, key, store });
      primaryKey = result.primaryKey;
    } else {
      primaryKey = target.canonicalKey;
      // When called without migrateStore (plugin SDK path), the entry may live
      // under a legacy key that differs from the canonical key. Copy it over so
      // settings are preserved and the store converges to canonical keys.
      // Check legacyKey from loadSessionEntry first, then scan target.storeKeys
      // to catch alias-only entries (e.g. agent:<id>:main when mainKey was renamed).
      if (!store[primaryKey]) {
        const legacySrc =
          (legacyKey && store[legacyKey] ? legacyKey : undefined) ??
          target.storeKeys.find((k) => k !== primaryKey && store[k]);
        if (legacySrc) {
          store[primaryKey] = store[legacySrc];
          delete store[legacySrc];
        }
      }
      // Clean up any remaining legacy/alias keys that point to stale entries
      for (const sk of target.storeKeys) {
        if (sk !== primaryKey && store[sk]) {
          delete store[sk];
        }
      }
    }
    const existing = store[primaryKey] ?? entry;
    const parsed = parseAgentSessionKey(primaryKey);
    const sessionAgentId = normalizeAgentId(parsed?.agentId ?? resolveDefaultAgentId(cfg));
    const resolvedModel = resolveSessionModelRef(cfg, existing, sessionAgentId);
    oldSessionId = existing?.sessionId;
    oldSessionFile = existing?.sessionFile;
    const now = Date.now();
    const nextEntry: SessionEntry = {
      sessionId: randomUUID(),
      updatedAt: now,
      systemSent: false,
      abortedLastRun: false,
      thinkingLevel: existing?.thinkingLevel,
      verboseLevel: existing?.verboseLevel,
      reasoningLevel: existing?.reasoningLevel,
      responseUsage: existing?.responseUsage,
      model: resolvedModel.model,
      modelProvider: resolvedModel.provider,
      contextTokens: existing?.contextTokens,
      sendPolicy: existing?.sendPolicy,
      label: existing?.label,
      origin: snapshotSessionOrigin(existing),
      lastChannel: existing?.lastChannel,
      lastTo: existing?.lastTo,
      skillsSnapshot: existing?.skillsSnapshot,
      // Reset token counts to 0 on session reset (#1523)
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      totalTokensFresh: true,
    };
    store[primaryKey] = nextEntry;
    return nextEntry;
  });

  // 5. Archive old transcripts
  archiveSessionTranscripts({
    sessionId: oldSessionId ?? "",
    storePath: target.storePath,
    sessionFile: oldSessionFile,
    agentId: target.agentId,
    reason: "reset",
  });

  // 6. Lifecycle events
  if (hadExistingEntry) {
    const targetKind = isSubagentSessionKey(target.canonicalKey) ? "subagent" : "acp";
    unbindThreadBindingsBySessionKey({
      targetSessionKey: target.canonicalKey,
      targetKind,
      reason: "session-reset",
      sendFarewell: true,
    });
    const hookRunner = getGlobalHookRunner();
    if (hookRunner?.hasHooks("subagent_ended")) {
      await hookRunner.runSubagentEnded(
        {
          targetSessionKey: target.canonicalKey,
          targetKind,
          reason: "session-reset",
          sendFarewell: true,
          outcome: "reset",
        },
        {
          childSessionKey: target.canonicalKey,
        },
      );
    }
  }

  return { ok: true, key: target.canonicalKey, entry: next, oldSessionId };
}
