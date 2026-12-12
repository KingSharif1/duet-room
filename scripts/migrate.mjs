#!/usr/bin/env node
/**
 * Idempotent migration runner for duet-room (local or remote D1).
 *
 *   node scripts/migrate.mjs --local
 *   node scripts/migrate.mjs --remote
 *   node scripts/migrate.mjs --local --persist-to=<dir>   (tests)
 *   node scripts/migrate.mjs --remote --db=<database-name>
 *
 * Why not just run the .sql files? SQLite has no
 * ADD COLUMN IF NOT EXISTS, so re-running a migration file against a
 * database that already has the column fails — and a fresh install
 * (schema.sql already current) fails on the very first file. This
 * runner instead:
 *
 *   1. Tracks applied migrations in a schema_migrations table.
 *   2. On a brand-new database (no participants table), applies
 *      schema.sql and marks every migration applied.
 *   3. On an existing database, applies only unrecorded migrations,
 *      skipping ADD COLUMN statements whose column already exists
 *      (so databases migrated by hand before this runner existed
 *      converge instead of erroring).
 *
 * Safe to re-run any number of times; a second run is a no-op.
 * Migrations never rename participants — names are seed/popup config.
 */

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const remote = args.includes("--remote");
const persistTo = args.find((a) => a.startsWith("--persist-to="))?.slice(13);
const dbName =
  args.find((a) => a.startsWith("--db="))?.slice(5) ?? "duet-room";

const env = { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" };
for (const key of Object.keys(env)) {
  if (/proxy/i.test(key)) delete env[key];
}

/** Run one SQL statement via wrangler, return its result rows. */
function sql(statement) {
  const wranglerArgs = [
    "wrangler", "d1", "execute", dbName,
    remote ? "--remote" : "--local",
    "--json",
    "--command", statement,
  ];
  if (persistTo && !remote) wranglerArgs.push(`--persist-to=${persistTo}`);
  const out = execFileSync("npx", wranglerArgs, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  // wrangler prints a JSON array; tolerate any leading log lines.
  const start = out.indexOf("[");
  const parsed = JSON.parse(out.slice(start));
  return parsed[0]?.results ?? [];
}

/** Split a .sql file into statements (our files: no ';' in strings). */
function statementsOf(file) {
  return readFileSync(join(root, file), "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

const migrationFiles = readdirSync(join(root, "migrations"))
  .filter((f) => f.endsWith(".sql"))
  .sort();

sql(
  `CREATE TABLE IF NOT EXISTS schema_migrations (
     id TEXT PRIMARY KEY,
     applied_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
);
const applied = new Set(
  sql("SELECT id FROM schema_migrations").map((r) => r.id),
);
const markApplied = (id) =>
  sql(
    `INSERT OR IGNORE INTO schema_migrations (id) VALUES ('${id.replaceAll("'", "''")}')`,
  );

const hasParticipants = sql(
  "SELECT name FROM sqlite_master WHERE type='table' AND name='participants'",
).length > 0;

if (!hasParticipants) {
  console.log("Fresh database: applying schema.sql ...");
  for (const statement of statementsOf("schema.sql")) sql(statement);
  for (const file of migrationFiles) markApplied(file);
  console.log(
    `Done. schema.sql applied; ${migrationFiles.length} migrations marked applied.`,
  );
  process.exit(0);
}

/** Existing columns per table, for ADD COLUMN skip checks. */
const columnCache = new Map();
function columnsOf(table) {
  if (!columnCache.has(table)) {
    columnCache.set(
      table,
      new Set(sql(`PRAGMA table_info(${table})`).map((r) => r.name)),
    );
  }
  return columnCache.get(table);
}

let ran = 0;
for (const file of migrationFiles) {
  if (applied.has(file)) {
    console.log(`skip  ${file} (already applied)`);
    continue;
  }
  for (const statement of statementsOf(join("migrations", file))) {
    const addColumn = statement.match(
      /^ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+(\w+)/i,
    );
    if (addColumn && columnsOf(addColumn[1]).has(addColumn[2])) {
      console.log(
        `      ${addColumn[1]}.${addColumn[2]} already exists, skipping`,
      );
      continue;
    }
    sql(statement);
    if (addColumn) columnsOf(addColumn[1]).add(addColumn[2]);
  }
  markApplied(file);
  ran++;
  console.log(`apply ${file}`);
}
console.log(
  ran === 0
    ? "Already up to date; nothing to apply."
    : `Done. Applied ${ran} migration(s).`,
);
