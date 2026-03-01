import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock state-db and state-db-migrations before importing migration module
vi.mock("./state-db.js", () => {
  let mockPool: unknown = null;
  return {
    getStateDbPool: () => mockPool,
    hasStateDbConfigured: () => Boolean(mockPool),
    resolveStateDbUrl: () => (mockPool ? "postgres://mock" : null),
    __setMockPool: (pool: unknown) => {
      mockPool = pool;
    },
  };
});

vi.mock("./state-db-migrations.js", () => ({
  applyStateDbMigrations: vi.fn().mockResolvedValue(undefined),
}));

// Mock resolveStateDir to return our temp directory
let mockStateDir = "/tmp/test-state";
vi.mock("../config/paths.js", () => ({
  resolveStateDir: () => mockStateDir,
}));

describe("migrate-datastore", () => {
  let tmpDir: string;
  let queries: Array<{ text: string; values?: unknown[] }>;
  let insertedRows: Map<string, unknown>;
  let mockPool: { query: ReturnType<typeof vi.fn> };
  let __setMockPool: (pool: unknown) => void;

  let migrateFsToDb: typeof import("./migrate-datastore.js").migrateFsToDb;
  let migrateDbToFs: typeof import("./migrate-datastore.js").migrateDbToFs;
  let runDatastoreMigrationIfNeeded: typeof import("./migrate-datastore.js").runDatastoreMigrationIfNeeded;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join("/tmp", "migrate-ds-test-"));
    mockStateDir = tmpDir;
    queries = [];
    insertedRows = new Map();

    mockPool = {
      query: vi.fn(async (text: string, values?: unknown[]) => {
        queries.push({ text, values });
        // Simulate INSERT ... ON CONFLICT DO NOTHING
        if (typeof text === "string" && text.includes("insert into openclaw_kv")) {
          const key = values?.[0] as string;
          const data = values?.[1];
          if (!insertedRows.has(key)) {
            insertedRows.set(key, data);
          }
          return { rows: [], rowCount: 1 };
        }
        // Simulate SELECT for sentinel check
        if (typeof text === "string" && text.includes("select key from openclaw_kv")) {
          const key = values?.[0] as string;
          if (insertedRows.has(key)) {
            return { rows: [{ key }] };
          }
          return { rows: [] };
        }
        // Simulate SELECT all for db→fs
        if (typeof text === "string" && text.includes("select key, data from openclaw_kv")) {
          const rows = [...insertedRows.entries()]
            .filter(([k]) => !k.startsWith("_migration/"))
            .map(([key, data]) => ({ key, data }));
          return { rows };
        }
        return { rows: [], rowCount: 0 };
      }),
    };

    const stateDb = await import("./state-db.js");
    __setMockPool = (stateDb as Record<string, unknown>).__setMockPool as (pool: unknown) => void;
    __setMockPool(mockPool);

    const mod = await import("./migrate-datastore.js");
    migrateFsToDb = mod.migrateFsToDb;
    migrateDbToFs = mod.migrateDbToFs;
    runDatastoreMigrationIfNeeded = mod.runDatastoreMigrationIfNeeded;
  });

  afterEach(() => {
    __setMockPool(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // -----------------------------------------------------------------------
  // migrateFsToDb
  // -----------------------------------------------------------------------

  describe("migrateFsToDb", () => {
    it("imports JSON files from the state directory", async () => {
      // Create some JSON files in the temp dir
      const credDir = path.join(tmpDir, "credentials");
      fs.mkdirSync(credDir, { recursive: true });
      fs.writeFileSync(path.join(credDir, "auth.json"), JSON.stringify({ token: "abc" }));
      fs.writeFileSync(path.join(tmpDir, "agents.json"), JSON.stringify({ list: [1, 2] }));

      const count = await migrateFsToDb(mockPool as never, tmpDir);

      expect(count).toBe(2);
      // Sentinel row should be written
      expect(insertedRows.has("_migration/fs-to-db")).toBe(true);
      // Both data files should be inserted
      const insertQueries = queries.filter(
        (q) =>
          q.text.includes("insert into openclaw_kv") &&
          !q.values?.[0]?.toString().startsWith("_migration/"),
      );
      expect(insertQueries.length).toBe(2);
    });

    it("skips excluded files (media, logs, bak, tmp, lock, sessions)", async () => {
      // Create files that should be excluded
      fs.mkdirSync(path.join(tmpDir, "media"), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, "media", "photo.json"), "{}");
      fs.mkdirSync(path.join(tmpDir, "logs"), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, "logs", "app.json"), "{}");
      fs.writeFileSync(path.join(tmpDir, "openclaw.json"), "{}");
      fs.writeFileSync(path.join(tmpDir, "something.bak"), "{}");
      fs.writeFileSync(path.join(tmpDir, "something.tmp"), "{}");
      fs.writeFileSync(path.join(tmpDir, "something.lock"), "{}");
      fs.mkdirSync(path.join(tmpDir, "sessions"), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, "sessions", "s1.jsonl"), "not json");

      // Create one valid file that should be included
      fs.writeFileSync(path.join(tmpDir, "valid.json"), JSON.stringify({ ok: true }));

      const count = await migrateFsToDb(mockPool as never, tmpDir);

      expect(count).toBe(1);
    });

    it("returns 0 when state directory does not exist", async () => {
      const count = await migrateFsToDb(mockPool as never, "/nonexistent/path");
      expect(count).toBe(0);
    });

    it("returns 0 when state directory is empty", async () => {
      const emptyDir = fs.mkdtempSync(path.join("/tmp", "empty-"));
      try {
        const count = await migrateFsToDb(mockPool as never, emptyDir);
        expect(count).toBe(0);
      } finally {
        fs.rmSync(emptyDir, { recursive: true, force: true });
      }
    });

    it("skips corrupt JSON files with a warning", async () => {
      fs.writeFileSync(path.join(tmpDir, "corrupt.json"), "not valid json {{{");
      fs.writeFileSync(path.join(tmpDir, "valid.json"), JSON.stringify({ ok: true }));

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const count = await migrateFsToDb(mockPool as never, tmpDir);
      warnSpy.mockRestore();

      // Only the valid file should be imported
      expect(count).toBe(1);
    });

    it("uses ON CONFLICT DO NOTHING so existing DB rows are preserved", async () => {
      // Pre-populate a row in the mock DB
      insertedRows.set("/.openclaw/existing.json", { original: true });

      fs.writeFileSync(path.join(tmpDir, "existing.json"), JSON.stringify({ overwritten: true }));

      // Adjust HOME so normalizeKey produces the right key
      const origHome = process.env.HOME;
      process.env.HOME = "/";
      try {
        await migrateFsToDb(mockPool as never, tmpDir);
      } finally {
        process.env.HOME = origHome;
      }

      // The original DB value should be preserved (ON CONFLICT DO NOTHING)
      expect(insertedRows.get("/.openclaw/existing.json")).toEqual({ original: true });
    });
  });

  // -----------------------------------------------------------------------
  // migrateDbToFs
  // -----------------------------------------------------------------------

  describe("migrateDbToFs", () => {
    it("writes DB rows as JSON files on the filesystem", async () => {
      insertedRows.set("/.openclaw/credentials/auth.json", { token: "xyz" });
      insertedRows.set("/.openclaw/agents/agent1.json", { name: "bot" });

      const count = await migrateDbToFs(mockPool as never, tmpDir);

      expect(count).toBe(2);
      // Verify the marker file was created
      const markerPath = path.join(tmpDir, ".migrated-from-db");
      expect(fs.existsSync(markerPath)).toBe(true);
    });

    it("skips files that already exist on disk", async () => {
      const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
      const existingFile = path.join(home, ".openclaw", "test-migrate-skip.json");
      insertedRows.set("/.openclaw/test-migrate-skip.json", { fromDb: true });

      // Pre-create the file
      const dir = path.dirname(existingFile);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(existingFile, JSON.stringify({ existing: true }));

      try {
        const count = await migrateDbToFs(mockPool as never, tmpDir);

        // File should not have been overwritten
        const content = JSON.parse(fs.readFileSync(existingFile, "utf-8"));
        expect(content).toEqual({ existing: true });
        expect(count).toBe(0);
      } finally {
        fs.unlinkSync(existingFile);
      }
    });

    it("excludes sentinel keys from export", async () => {
      insertedRows.set("_migration/fs-to-db", { migratedAt: "2026-03-01" });
      insertedRows.set("/.openclaw/real-data.json", { real: true });

      const count = await migrateDbToFs(mockPool as never, tmpDir);

      // Only the real data key should be written
      expect(count).toBe(1);
    });

    it("returns 0 when DB is empty", async () => {
      const count = await migrateDbToFs(mockPool as never, tmpDir);
      expect(count).toBe(0);
      // Marker file should NOT be written for empty DB
    });

    it("writes marker file after successful migration", async () => {
      insertedRows.set("/.openclaw/some-data.json", { data: true });

      await migrateDbToFs(mockPool as never, tmpDir);

      const markerPath = path.join(tmpDir, ".migrated-from-db");
      expect(fs.existsSync(markerPath)).toBe(true);
      const marker = JSON.parse(fs.readFileSync(markerPath, "utf-8"));
      expect(marker).toHaveProperty("migratedAt");
      expect(marker).toHaveProperty("count");
    });
  });

  // -----------------------------------------------------------------------
  // runDatastoreMigrationIfNeeded
  // -----------------------------------------------------------------------

  describe("runDatastoreMigrationIfNeeded", () => {
    it("fs-to-db: skips when sentinel exists in DB", async () => {
      insertedRows.set("_migration/fs-to-db", { migratedAt: "2026-03-01" });

      // Create a file that would normally be migrated
      fs.writeFileSync(
        path.join(tmpDir, "should-not-migrate.json"),
        JSON.stringify({ skip: true }),
      );

      await runDatastoreMigrationIfNeeded("fs-to-db");

      // No insert queries for user data should have been issued
      const dataInserts = queries.filter(
        (q) =>
          q.text.includes("insert into openclaw_kv") &&
          !q.values?.[0]?.toString().startsWith("_migration/"),
      );
      expect(dataInserts.length).toBe(0);
    });

    it("fs-to-db: runs migration when sentinel is absent", async () => {
      fs.writeFileSync(path.join(tmpDir, "data.json"), JSON.stringify({ migrate: true }));

      await runDatastoreMigrationIfNeeded("fs-to-db");

      // Should have inserted at least the data file + sentinel
      const inserts = queries.filter((q) => q.text.includes("insert into openclaw_kv"));
      expect(inserts.length).toBeGreaterThanOrEqual(2);
    });

    it("db-to-fs: skips when marker file exists", async () => {
      insertedRows.set("/.openclaw/data.json", { restore: true });

      // Pre-create marker file
      fs.writeFileSync(path.join(tmpDir, ".migrated-from-db"), "{}");

      await runDatastoreMigrationIfNeeded("db-to-fs");

      // No SELECT query for data export should have been issued
      const selectAll = queries.filter((q) => q.text.includes("select key, data from openclaw_kv"));
      expect(selectAll.length).toBe(0);
    });

    it("db-to-fs: skips when no DB is configured", async () => {
      __setMockPool(null);

      await runDatastoreMigrationIfNeeded("db-to-fs");

      expect(queries.length).toBe(0);
    });
  });
});
