import type { Db } from "./types.js";

export function d1(db: D1Database): Db {
  function prepare(sql: string, ...args: (string | number | null)[]) {
    const statement = db.prepare(sql);
    return args.length ? statement.bind(...args) : statement;
  }
  return {
    async all<T>(
      sql: string,
      ...args: (string | number | null)[]
    ): Promise<T[]> {
      return (await prepare(sql, ...args).all<T>()).results;
    },
    async batch(statements) {
      if (statements.length)
        await db.batch(
          statements.map(([sql, ...args]) => prepare(sql, ...args)),
        );
    },
  };
}
