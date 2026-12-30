import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { listMigrations, migrate } from "../src/schema.ts";

// Run via pnpm exec tsx for the pinned Wrangler on PATH. Never use a deployment config.
const cwd = mkdtempSync(resolve(".d1-check-"));
const db = new DatabaseSync(":memory:");
try {
  const files = listMigrations();
  const sql = files.map((file) =>
    readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"),
  );
  const inspect =
    "SELECT type,name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf*' ORDER BY type,name";
  migrate(db);
  const expected = db
    .prepare(inspect)
    .all()
    .map((row) => ({ ...row }));
  writeFileSync(
    resolve(cwd, "wrangler.json"),
    JSON.stringify({
      name: "philotic-check",
      compatibility_date: "2026-12-01",
      d1_databases: [
        {
          binding: "DB",
          database_name: "synthetic",
          database_id: "00000000-0000-0000-0000-000000000000",
        },
      ],
    }),
  );
  writeFileSync(resolve(cwd, "apply.sql"), [...sql, inspect + ";"].join("\n"));
  const out = execFileSync(
    "wrangler",
    [
      "d1",
      "execute",
      "DB",
      "--config",
      "wrangler.json",
      "--local",
      "--persist-to",
      ".state",
      "--file",
      "apply.sql",
      "--json",
    ],
    {
      cwd,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        TMPDIR: cwd,
        CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_LOG_PATH: resolve(cwd, "logs"),
      },
    },
  );
  const result = JSON.parse(out);
  assert.deepEqual(result.at(-1).results, expected);
  console.log(
    `${files.length} migrations, ${expected.length} schema objects matched between local SQLite and local D1.`,
  );
} finally {
  db.close();
  rmSync(cwd, { recursive: true, force: true });
}
