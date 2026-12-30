import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { migrate } from "./schema.js";
import type { Db } from "./types.js";

export function openDb(path: string): Db & { close(): void } {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, "a", 0o600));
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON",
    );
    migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return {
    async all<T>(
      sql: string,
      ...args: (string | number | null)[]
    ): Promise<T[]> {
      return db.prepare(sql).all(...args) as T[];
    },
    async batch(statements) {
      if (!statements.length) return;
      db.exec("BEGIN IMMEDIATE");
      try {
        const prepared = new Map<string, StatementSync>();
        for (const [sql, ...args] of statements) {
          let statement = prepared.get(sql);
          if (!statement) {
            statement = db.prepare(sql);
            prepared.set(sql, statement);
          }
          statement.run(...args);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    close: () => db.close(),
  };
}
