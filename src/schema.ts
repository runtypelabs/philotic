import { readFileSync, readdirSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

const directory = new URL("../migrations/", import.meta.url);

export function listMigrations(): string[] {
  const migrations = readdirSync(directory)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  // user_version is the length of the applied prefix, not a file timestamp.
  if (
    !migrations.length ||
    migrations.some(
      (name, i) => name !== String(i + 1).padStart(4, "0") + ".sql",
    )
  ) {
    throw new Error("Expected consecutive migrations starting with 0001.sql.");
  }
  return migrations;
}

export function migrate(db: DatabaseSync): void {
  const migrations = listMigrations();
  db.exec("BEGIN IMMEDIATE");
  try {
    const version = Number(
      db.prepare("PRAGMA user_version").get()?.user_version,
    );
    if (version > migrations.length)
      throw new Error(
        "Database version is newer than this Philotic installation.",
      );
    for (const file of migrations.slice(version)) {
      db.exec(readFileSync(new URL(file, directory), "utf8"));
    }
    if (version !== migrations.length)
      db.exec(`PRAGMA user_version = ${migrations.length}`);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
