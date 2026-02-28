import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolvePathViaExistingAncestorSync } from "./boundary-path.js";
import { acquireWorkspaceLock, withWorkspaceLock } from "./workspace-lock-manager.js";

let fixtureRoot = "";
let caseId = 0;

async function makeCaseDir(): Promise<string> {
  const dir = path.join(fixtureRoot, `case-${caseId++}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

function resolveFileLockPathForTest(targetPath: string): string {
  const normalizedTarget = resolvePathViaExistingAncestorSync(path.resolve(targetPath));
  const digest = createHash("sha256").update(normalizedTarget).digest("hex");
  return path.join(tmpdir(), "openclaw-workspace-locks", `${digest}.lock`);
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("workspace lock manager", () => {
  beforeAll(async () => {
    fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-workspace-locks-"));
  });

  afterAll(async () => {
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  });

  it("enforces contention for file locks", async () => {
    const dir = await makeCaseDir();
    const target = path.join(dir, "state.json");

    const probe = await acquireWorkspaceLock(target, {
      kind: "file",
      timeoutMs: 100,
      pollIntervalMs: 5,
      ttlMs: 5_000,
    });
    const lockPath = probe.lockPath;
    await probe.release();

    const livePayload = {
      pid: process.pid,
      ownerId: "other-live-owner",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      targetPath: target,
      kind: "file",
    };
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, JSON.stringify(livePayload), "utf8");

    await expect(
      acquireWorkspaceLock(target, {
        kind: "file",
        timeoutMs: 25,
        pollIntervalMs: 5,
        ttlMs: 5_000,
      }),
    ).rejects.toThrow(/workspace lock timeout/);
  });

  it("reclaims expired lock even when pid is live if lease is stale", async () => {
    const dir = await makeCaseDir();
    const target = path.join(dir, "state.json");
    const lockPath = resolveFileLockPathForTest(target);

    const expiredButLivePayload = {
      pid: process.pid,
      ownerId: "live-owner",
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
      targetPath: target,
      kind: "file",
    };
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, JSON.stringify(expiredButLivePayload), "utf8");

    const lock = await acquireWorkspaceLock(target, {
      kind: "file",
      timeoutMs: 100,
      pollIntervalMs: 5,
      ttlMs: 5_000,
    });
    await lock.release();
  });

  it("refresh extends lease for live lock holders", async () => {
    const dir = await makeCaseDir();
    const target = path.join(dir, "lease.json");

    const lock = await acquireWorkspaceLock(target, {
      kind: "file",
      timeoutMs: 100,
      pollIntervalMs: 5,
      ttlMs: 40,
    });

    const beforeRaw = await fs.readFile(lock.lockPath, "utf8");
    const before = JSON.parse(beforeRaw) as { expiresAt: string };

    await new Promise((resolve) => setTimeout(resolve, 60));
    await lock.refresh();

    const afterRaw = await fs.readFile(lock.lockPath, "utf8");
    const after = JSON.parse(afterRaw) as { expiresAt: string };
    expect(Date.parse(after.expiresAt)).toBeGreaterThan(Date.parse(before.expiresAt));

    await lock.release();
  });

  it("does not recreate lock file when refresh races with release", async () => {
    const dir = await makeCaseDir();
    const target = path.join(dir, "refresh-race.json");

    const lock = await acquireWorkspaceLock(target, {
      kind: "file",
      timeoutMs: 100,
      pollIntervalMs: 5,
      ttlMs: 5_000,
    });

    const openGate = deferred();
    const realOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const [filePath, flags] = args;
      if (String(filePath) === lock.lockPath && flags === "r+") {
        await openGate.promise;
      }
      return await realOpen(...args);
    });

    try {
      const refreshPromise = lock.refresh();
      await lock.release();
      openGate.resolve();
      await refreshPromise;
    } finally {
      openSpy.mockRestore();
    }

    await expect(fs.stat(lock.lockPath)).rejects.toBeTruthy();
  });

  it("reclaims expired live-pid locks that lack ownerId metadata", async () => {
    const dir = await makeCaseDir();
    const target = path.join(dir, "legacy.json");
    const lockPath = resolveFileLockPathForTest(target);

    const legacyPayload = {
      pid: process.pid,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
      targetPath: target,
      kind: "file",
    };
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, JSON.stringify(legacyPayload), "utf8");

    const lock = await acquireWorkspaceLock(target, {
      kind: "file",
      timeoutMs: 100,
      pollIntervalMs: 5,
      ttlMs: 5_000,
    });
    await lock.release();
  });

  it("reclaims stale lock for directory targets", async () => {
    const dir = await makeCaseDir();
    const workspaceDir = path.join(dir, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    const lockPath = path.join(workspaceDir, ".openclaw.workspace.lock");

    const stalePayload = {
      pid: 999_999,
      createdAt: new Date(Date.now() - 20_000).toISOString(),
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
      targetPath: workspaceDir,
      kind: "dir",
    };
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, JSON.stringify(stalePayload), "utf8");

    const lock = await acquireWorkspaceLock(workspaceDir, {
      kind: "dir",
      timeoutMs: 100,
      pollIntervalMs: 5,
      ttlMs: 1_000,
    });

    const refreshedRaw = await fs.readFile(lock.lockPath, "utf8");
    const refreshed = JSON.parse(refreshedRaw) as { pid: number; kind: string; expiresAt: string };
    expect(refreshed.pid).toBe(process.pid);
    expect(refreshed.kind).toBe("dir");
    expect(Date.parse(refreshed.expiresAt)).toBeGreaterThan(Date.now());

    await lock.release();
  });

  it("does not remove a lock file if ownership changed before release", async () => {
    const dir = await makeCaseDir();
    const target = path.join(dir, "ownership.txt");

    const lock = await acquireWorkspaceLock(target, {
      kind: "file",
      timeoutMs: 100,
      pollIntervalMs: 5,
      ttlMs: 5_000,
    });

    const hijackedPayload = {
      pid: process.pid,
      ownerId: "other-owner",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      targetPath: target,
      kind: "file",
    };
    await fs.writeFile(lock.lockPath, JSON.stringify(hijackedPayload), "utf8");

    await lock.release();

    await expect(fs.stat(lock.lockPath)).resolves.toBeTruthy();
  });

  it("canonicalizes file targets through symlink aliases", async () => {
    const dir = await makeCaseDir();
    const realDir = path.join(dir, "real");
    const linkDir = path.join(dir, "link");
    await fs.mkdir(realDir, { recursive: true });
    await fs.symlink(realDir, linkDir);

    const realTarget = path.join(realDir, "same.txt");
    const aliasTarget = path.join(linkDir, "same.txt");

    const first = await acquireWorkspaceLock(realTarget, {
      kind: "file",
      timeoutMs: 100,
      pollIntervalMs: 5,
      ttlMs: 5_000,
    });

    const second = await acquireWorkspaceLock(aliasTarget, {
      kind: "file",
      timeoutMs: 25,
      pollIntervalMs: 5,
      ttlMs: 5_000,
    });

    expect(second.lockPath).toBe(first.lockPath);

    await second.release();
    await first.release();
  });

  it("locks missing nested file targets without creating target directories", async () => {
    const dir = await makeCaseDir();
    const nestedTarget = path.join(dir, "missing", "notes.md");

    const lock = await acquireWorkspaceLock(nestedTarget, {
      kind: "file",
      timeoutMs: 100,
      pollIntervalMs: 5,
      ttlMs: 5_000,
    });

    expect(lock.lockPath).toContain(path.join("openclaw-workspace-locks", ""));
    await expect(fs.stat(path.join(dir, "missing"))).rejects.toBeTruthy();
    await lock.release();
  });

  it("canonicalizes missing nested file targets through existing symlink ancestors", async () => {
    const dir = await makeCaseDir();
    const realDir = path.join(dir, "real");
    const linkDir = path.join(dir, "link");
    await fs.mkdir(realDir, { recursive: true });
    await fs.symlink(realDir, linkDir);

    const realTarget = path.join(realDir, "new", "same.txt");
    const aliasTarget = path.join(linkDir, "new", "same.txt");

    const first = await acquireWorkspaceLock(realTarget, {
      kind: "file",
      timeoutMs: 100,
      pollIntervalMs: 5,
      ttlMs: 5_000,
    });

    const second = await acquireWorkspaceLock(aliasTarget, {
      kind: "file",
      timeoutMs: 100,
      pollIntervalMs: 5,
      ttlMs: 5_000,
    });

    expect(second.lockPath).toBe(first.lockPath);
    await second.release();
    await first.release();
  });

  it("cleans lock artifact when payload write fails", async () => {
    const dir = await makeCaseDir();
    const target = path.join(dir, "write-fail.md");
    const lockPath = resolveFileLockPathForTest(target);

    const openSpy = vi.spyOn(fs, "open").mockImplementation(async (filePath) => {
      await fs.writeFile(String(filePath), "", "utf8");
      return {
        writeFile: async () => {
          throw new Error("synthetic write failure");
        },
        close: async () => {},
      } as unknown as Awaited<ReturnType<typeof fs.open>>;
    });

    try {
      await expect(
        acquireWorkspaceLock(target, {
          kind: "file",
          timeoutMs: 25,
          pollIntervalMs: 5,
          ttlMs: 5_000,
        }),
      ).rejects.toThrow(/synthetic write failure/);
    } finally {
      openSpy.mockRestore();
    }

    await expect(fs.stat(lockPath)).rejects.toBeTruthy();
  });

  it("always releases lock in withWorkspaceLock finally path", async () => {
    const dir = await makeCaseDir();
    const target = path.join(dir, "notes.md");

    await expect(
      withWorkspaceLock(
        target,
        {
          kind: "file",
          timeoutMs: 100,
          pollIntervalMs: 5,
          ttlMs: 5_000,
        },
        async () => {
          throw new Error("boom");
        },
      ),
    ).rejects.toThrow("boom");

    const lock = await acquireWorkspaceLock(target, {
      kind: "file",
      timeoutMs: 100,
      pollIntervalMs: 5,
      ttlMs: 5_000,
    });

    expect(lock.lockPath.toLowerCase()).toContain("openclaw-workspace-locks");

    await lock.release();
  });
});
