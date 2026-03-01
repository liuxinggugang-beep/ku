import fs from "node:fs";
import path from "node:path";
import type { Pool } from "pg";
import { resolveStateDir } from "../config/paths.js";
import { normalizeKey } from "./datastore-pg.js";
import { loadJsonFile, saveJsonFile } from "./json-file.js";
import { applyStateDbMigrations } from "./state-db-migrations.js";
import { getStateDbPool, hasStateDbConfigured } from "./state-db.js";

const KV_TABLE = "openclaw_kv";
const UPGRADE_SENTINEL = "_migration/fs-to-db";
const DOWNGRADE_MARKER = ".migrated-from-db";

/** Patterns to exclude from FS→DB migration scan. */
const EXCLUDED_PATTERNS: RegExp[] = [
  /^openclaw\.json$/,
  /^\.env$/,
  /^media\//,
  /^logs\//,
  /^sessions\/.*\.jsonl$/,
  // WhatsApp Baileys auth files
  /^baileys\//,
  /^auth_info/,
  // Temp/backup/lock files
  /\.bak$/,
  /\.tmp$/,
  /\.lock$/,
];

/**
 * Check if a relative file path (from stateDir) should be excluded from migration.
 */
function isExcluded(relPath: string): boolean {
  // Normalize to forward slashes for matching
  const normalized = relPath.replace(/\\/g, "/");
  return EXCLUDED_PATTERNS.some((pat) => pat.test(normalized));
}

/**
 * Recursively collect all .json files under a directory.
 */
function collectJsonFiles(dir: string, base: string): string[] {
  const results: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full);
    if (entry.isDirectory()) {
      results.push(...collectJsonFiles(full, base));
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      if (!isExcluded(rel)) {
        results.push(full);
      }
    }
  }
  return results;
}

/**
 * Migrate filesystem JSON files into the PostgreSQL openclaw_kv table.
 * Uses INSERT ... ON CONFLICT DO NOTHING so existing DB rows are never overwritten.
 */
export async function migrateFsToDb(pool: Pool, stateDir: string): Promise<number> {
  if (!fs.existsSync(stateDir)) {
    return 0;
  }

  const files = collectJsonFiles(stateDir, stateDir);
  if (files.length === 0) {
    return 0;
  }

  let migrated = 0;

  for (const file of files) {
    const data = loadJsonFile(file);
    if (data === undefined) {
      console.warn(`[migrate-datastore] skipping corrupt/unreadable file: ${file}`);
      continue;
    }

    // Build the key the same way the PG datastore would see it:
    // full path → normalizeKey strips the home prefix.
    const fullPath = file;
    const dbKey = normalizeKey(fullPath);

    try {
      await pool.query(
        `insert into ${KV_TABLE} (key, data, updated_at)
				 values ($1, $2, now())
				 on conflict (key) do nothing`,
        [dbKey, data],
      );
      migrated++;
    } catch (err) {
      console.warn(`[migrate-datastore] failed to import ${dbKey}:`, err);
    }
  }

  // Write sentinel to prevent re-runs
  await pool.query(
    `insert into ${KV_TABLE} (key, data, updated_at)
		 values ($1, $2, now())
		 on conflict (key) do nothing`,
    [UPGRADE_SENTINEL, { migratedAt: new Date().toISOString(), count: migrated }],
  );

  console.log(`[migrate-datastore] fs→db: imported ${migrated}/${files.length} files`);
  return migrated;
}

/**
 * Migrate data from the PostgreSQL openclaw_kv table back to filesystem JSON files.
 * Skips files that already exist on disk.
 */
export async function migrateDbToFs(pool: Pool, stateDir: string): Promise<number> {
  const res = await pool.query<{ key: string; data: unknown }>(
    `select key, data from ${KV_TABLE} where key not like '_migration/%'`,
  );

  if (res.rows.length === 0) {
    return 0;
  }

  const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
  let migrated = 0;

  for (const row of res.rows) {
    // Reconstruct file path: prepend home dir to the normalized key
    const filePath = path.join(home, row.key);

    if (fs.existsSync(filePath)) {
      continue;
    }

    try {
      saveJsonFile(filePath, row.data);
      migrated++;
    } catch (err) {
      console.warn(`[migrate-datastore] failed to write ${filePath}:`, err);
    }
  }

  // Write marker file to prevent re-runs
  const markerPath = path.join(stateDir, DOWNGRADE_MARKER);
  const markerDir = path.dirname(markerPath);
  if (!fs.existsSync(markerDir)) {
    fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });
  }
  fs.writeFileSync(
    markerPath,
    JSON.stringify({ migratedAt: new Date().toISOString(), count: migrated }),
    "utf-8",
  );

  console.log(`[migrate-datastore] db→fs: restored ${migrated}/${res.rows.length} keys`);
  return migrated;
}

/**
 * Detect migration direction and run the appropriate migration if needed.
 *
 * Call after initDatastore() has set up the active datastore.
 *
 * - Upgrade (fs→db): OPENCLAW_DATASTORE=database, check sentinel
 * - Downgrade (db→fs): OPENCLAW_DATASTORE=fs + OPENCLAW_STATE_DB_URL set, check marker file
 */
export async function runDatastoreMigrationIfNeeded(
  direction: "fs-to-db" | "db-to-fs",
): Promise<void> {
  const stateDir = resolveStateDir();

  if (direction === "fs-to-db") {
    await runFsToDbMigration(stateDir);
  } else {
    await runDbToFsMigration(stateDir);
  }
}

async function runFsToDbMigration(stateDir: string): Promise<void> {
  const pool = getStateDbPool();
  if (!pool) {
    return;
  }

  await applyStateDbMigrations(pool);

  // Check sentinel in DB
  const sentinel = await pool.query<{ key: string }>(`select key from ${KV_TABLE} where key = $1`, [
    UPGRADE_SENTINEL,
  ]);
  if (sentinel.rows.length > 0) {
    return; // Already migrated
  }

  // Check if stateDir has any JSON files to migrate
  if (!fs.existsSync(stateDir)) {
    return;
  }

  await migrateFsToDb(pool, stateDir);
}

async function runDbToFsMigration(stateDir: string): Promise<void> {
  if (!hasStateDbConfigured()) {
    return; // No DB URL configured, nothing to downgrade from
  }

  // Check marker file
  const markerPath = path.join(stateDir, DOWNGRADE_MARKER);
  if (fs.existsSync(markerPath)) {
    return; // Already migrated
  }

  const pool = getStateDbPool();
  if (!pool) {
    return;
  }

  await applyStateDbMigrations(pool);

  await migrateDbToFs(pool, stateDir);
}
