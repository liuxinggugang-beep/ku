import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isPidAlive } from "../shared/pid-alive.js";
import { resolveProcessScopedMap } from "../shared/process-scoped-map.js";
import { resolvePathViaExistingAncestor } from "./boundary-path.js";

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 50;
const DEFAULT_TTL_MS = 30_000;

export type WorkspaceLockKind = "file" | "dir";

export type WorkspaceLockOptions = {
  kind?: WorkspaceLockKind;
  timeoutMs?: number;
  pollIntervalMs?: number;
  ttlMs?: number;
};

type LockPayload = {
  pid: number;
  ownerId: string;
  createdAt: string;
  expiresAt: string;
  targetPath: string;
  kind: WorkspaceLockKind;
};

type HeldLock = {
  count: number;
  lockPath: string;
  ownerId: string;
};

type StaleCheckResult = {
  stale: boolean;
  payload: LockPayload | null;
  mtimeMs: number | null;
};

export type WorkspaceLockHandle = {
  lockPath: string;
  release: () => Promise<void>;
  refresh: () => Promise<void>;
};

const HELD_WORKSPACE_LOCKS_KEY = Symbol.for("openclaw.workspaceLockManager.heldLocks");
const HELD_WORKSPACE_LOCKS = resolveProcessScopedMap<HeldLock>(HELD_WORKSPACE_LOCKS_KEY);

function lockMapKey(kind: WorkspaceLockKind, normalizedTarget: string): string {
  return `${kind}:${normalizedTarget}`;
}

async function normalizeTargetPath(targetPath: string, kind: WorkspaceLockKind): Promise<string> {
  const resolved = path.resolve(targetPath);
  if (kind === "file") {
    return await resolvePathViaExistingAncestor(resolved);
  }
  await fs.mkdir(resolved, { recursive: true });
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

function resolveFallbackFileLockPath(normalizedTarget: string): string {
  const digest = createHash("sha256").update(normalizedTarget).digest("hex");
  return path.join(tmpdir(), "openclaw-workspace-locks", `${digest}.lock`);
}

function resolveLockPath(normalizedTarget: string, kind: WorkspaceLockKind): string {
  return kind === "file"
    ? resolveFallbackFileLockPath(normalizedTarget)
    : path.join(normalizedTarget, ".openclaw.workspace.lock");
}

async function openLockHandle(lockPath: string): Promise<Awaited<ReturnType<typeof fs.open>>> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  return await fs.open(lockPath, "wx");
}

function isTimestampExpired(isoTimestamp: string | undefined): boolean {
  if (!isoTimestamp) {
    return false;
  }
  const ts = Date.parse(isoTimestamp);
  return Number.isFinite(ts) && Date.now() >= ts;
}

async function readPayload(lockPath: string): Promise<LockPayload | null> {
  try {
    const raw = await fs.readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.createdAt !== "string" ||
      typeof parsed.expiresAt !== "string" ||
      typeof parsed.targetPath !== "string" ||
      (parsed.kind !== "file" && parsed.kind !== "dir")
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      ownerId: typeof parsed.ownerId === "string" ? parsed.ownerId : "",
      createdAt: parsed.createdAt,
      expiresAt: parsed.expiresAt,
      targetPath: parsed.targetPath,
      kind: parsed.kind,
    };
  } catch {
    return null;
  }
}

async function isStaleLock(lockPath: string, ttlMs: number): Promise<StaleCheckResult> {
  const payload = await readPayload(lockPath);
  if (payload) {
    if (!Number.isFinite(Date.parse(payload.createdAt))) {
      const stat = await fs.stat(lockPath).catch(() => null);
      return { stale: true, payload, mtimeMs: stat?.mtimeMs ?? null };
    }

    if (payload.pid && isPidAlive(payload.pid)) {
      // Only treat live PID locks as fresh when owner metadata exists AND the lease is current.
      // This supports lease refresh for long mutations and allows stale reclaim if lease renewal stops.
      if (payload.ownerId && !isTimestampExpired(payload.expiresAt)) {
        const stat = await fs.stat(lockPath).catch(() => null);
        return { stale: false, payload, mtimeMs: stat?.mtimeMs ?? null };
      }
    }

    if (payload.pid && !isPidAlive(payload.pid)) {
      const stat = await fs.stat(lockPath).catch(() => null);
      return { stale: true, payload, mtimeMs: stat?.mtimeMs ?? null };
    }

    if (isTimestampExpired(payload.expiresAt)) {
      const stat = await fs.stat(lockPath).catch(() => null);
      return { stale: true, payload, mtimeMs: stat?.mtimeMs ?? null };
    }
  }

  try {
    const stat = await fs.stat(lockPath);
    return { stale: Date.now() - stat.mtimeMs > ttlMs, payload, mtimeMs: stat.mtimeMs };
  } catch {
    return { stale: true, payload, mtimeMs: null };
  }
}

function payloadEquals(a: LockPayload | null, b: LockPayload | null): boolean {
  if (!a || !b) {
    return a === b;
  }
  return (
    a.pid === b.pid &&
    a.ownerId === b.ownerId &&
    a.createdAt === b.createdAt &&
    a.expiresAt === b.expiresAt &&
    a.targetPath === b.targetPath &&
    a.kind === b.kind
  );
}

async function removeLockIfUnchanged(
  lockPath: string,
  staleCheck: StaleCheckResult,
): Promise<void> {
  if (!staleCheck.stale) {
    return;
  }

  const currentPayload = await readPayload(lockPath);
  let currentMtimeMs: number | null = null;
  try {
    const stat = await fs.stat(lockPath);
    currentMtimeMs = stat.mtimeMs;
  } catch {
    return;
  }

  const payloadMatched = payloadEquals(currentPayload, staleCheck.payload);
  const mtimeMatched =
    staleCheck.mtimeMs === null ||
    currentMtimeMs === staleCheck.mtimeMs ||
    Math.abs(currentMtimeMs - staleCheck.mtimeMs) < 1;

  if (payloadMatched && mtimeMatched) {
    await fs.rm(lockPath, { force: true }).catch(() => undefined);
  }
}

async function refreshLock(mapKey: string, ttlMs: number): Promise<void> {
  const held = HELD_WORKSPACE_LOCKS.get(mapKey);
  if (!held) {
    return;
  }
  const payload = await readPayload(held.lockPath);
  const lockOwnedByThisProcess =
    payload && payload.pid === process.pid && payload.ownerId === held.ownerId;
  if (!lockOwnedByThisProcess) {
    return;
  }

  // Re-check ownership after async reads to avoid a refresh that races with release().
  const stillHeld = HELD_WORKSPACE_LOCKS.get(mapKey);
  if (!stillHeld || stillHeld.ownerId !== held.ownerId || stillHeld.lockPath !== held.lockPath) {
    return;
  }

  const now = Date.now();
  const refreshed: LockPayload = {
    ...payload,
    expiresAt: new Date(now + ttlMs).toISOString(),
  };

  const lockHandle = await fs.open(held.lockPath, "r+").catch(() => null);
  if (!lockHandle) {
    return;
  }
  try {
    await lockHandle.truncate(0);
    await lockHandle.writeFile(JSON.stringify(refreshed), "utf8");
  } catch {
    const currentHeld = HELD_WORKSPACE_LOCKS.get(mapKey);
    if (
      currentHeld &&
      currentHeld.ownerId === held.ownerId &&
      currentHeld.lockPath === held.lockPath
    ) {
      await fs.rm(held.lockPath, { force: true }).catch(() => undefined);
    }
  } finally {
    await lockHandle.close().catch(() => undefined);
  }
}

async function releaseLock(mapKey: string): Promise<void> {
  const held = HELD_WORKSPACE_LOCKS.get(mapKey);
  if (!held) {
    return;
  }

  held.count -= 1;
  if (held.count > 0) {
    return;
  }

  HELD_WORKSPACE_LOCKS.delete(mapKey);
  const payload = await readPayload(held.lockPath);
  const lockOwnedByThisProcess =
    payload && payload.pid === process.pid && payload.ownerId === held.ownerId;
  if (lockOwnedByThisProcess) {
    await fs.rm(held.lockPath, { force: true }).catch(() => undefined);
  }
}

export async function acquireWorkspaceLock(
  targetPath: string,
  options: WorkspaceLockOptions = {},
): Promise<WorkspaceLockHandle> {
  const kind = options.kind ?? "file";
  const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(1, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_TTL_MS);

  const normalizedTarget = await normalizeTargetPath(targetPath, kind);
  const lockPath = resolveLockPath(normalizedTarget, kind);
  const mapKey = lockMapKey(kind, normalizedTarget);

  const held = HELD_WORKSPACE_LOCKS.get(mapKey);
  if (held) {
    held.count += 1;
    return {
      lockPath,
      release: () => releaseLock(mapKey),
      refresh: () => refreshLock(mapKey, ttlMs),
    };
  }

  const startedAt = Date.now();
  while (Date.now() - startedAt <= timeoutMs) {
    try {
      const handle = await openLockHandle(lockPath);
      let payload: LockPayload | null = null;
      try {
        const now = Date.now();
        payload = {
          pid: process.pid,
          ownerId: randomUUID(),
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + ttlMs).toISOString(),
          targetPath: normalizedTarget,
          kind,
        };
        await handle.writeFile(JSON.stringify(payload), "utf8");
      } catch (writeErr) {
        await handle.close().catch(() => undefined);
        await fs.rm(lockPath, { force: true }).catch(() => undefined);
        throw writeErr;
      }
      await handle.close();
      if (!payload) {
        throw new Error(`workspace lock payload creation failed for ${normalizedTarget}`);
      }
      HELD_WORKSPACE_LOCKS.set(mapKey, { count: 1, lockPath, ownerId: payload.ownerId });
      return {
        lockPath,
        release: () => releaseLock(mapKey),
        refresh: () => refreshLock(mapKey, ttlMs),
      };
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== "EEXIST") {
        throw err;
      }

      const staleCheck = await isStaleLock(lockPath, ttlMs);
      if (staleCheck.stale) {
        await removeLockIfUnchanged(lockPath, staleCheck);
        continue;
      }

      if (Date.now() - startedAt >= timeoutMs) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  throw new Error(`workspace lock timeout for ${normalizedTarget}`);
}

export async function withWorkspaceLock<T>(
  targetPath: string,
  options: WorkspaceLockOptions = {},
  fn: () => Promise<T>,
): Promise<T> {
  const ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_TTL_MS);
  const refreshEveryMs = Math.max(1_000, Math.floor(ttlMs / 3));
  const lock = await acquireWorkspaceLock(targetPath, options);
  const timer = setInterval(() => {
    void lock.refresh().catch(() => undefined);
  }, refreshEveryMs);
  timer.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(timer);
    await lock.release();
  }
}
