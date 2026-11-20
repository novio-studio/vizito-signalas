import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

/** Minimal D1Database stand-in on node:sqlite, with the real migrations applied. */
export function createTestDb(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  const dir = join(import.meta.dirname, "..", "migrations");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(join(dir, file), "utf8"));
  }

  class Statement {
    constructor(
      readonly sql: string,
      readonly params: SQLInputValue[] = [],
    ) {}
    bind(...values: unknown[]) {
      return new Statement(this.sql, values.map((v) => (v === undefined ? null : typeof v === "boolean" ? Number(v) : v)) as SQLInputValue[]);
    }
    async all<T>() {
      const results = sqlite.prepare(this.sql).all(...this.params) as T[];
      return { results, success: true, meta: {} };
    }
    async first<T>(column?: string) {
      const row = sqlite.prepare(this.sql).all(...this.params)[0] as Record<string, unknown> | undefined;
      if (!row) return null;
      return (column ? row[column] : row) as T;
    }
    async run() {
      const r = sqlite.prepare(this.sql).run(...this.params);
      return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    }
  }

  const db = {
    prepare: (sql: string) => new Statement(sql),
    async batch(statements: Statement[]) {
      sqlite.exec("BEGIN");
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        sqlite.exec("COMMIT");
        return out;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    },
  };
  return db as unknown as D1Database;
}
