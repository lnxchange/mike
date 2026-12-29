import { spawnSync } from "node:child_process";

/**
 * SQL as the owner of the test stack's database, for the *.supabase.test.ts
 * suites: what the service key may not do, or PostgREST has no request for.
 * Through psql, which scripts/test-stack.sh already requires.
 */
export class OwnerSql {
  static url = process.env.SUPABASE_TEST_DB_URL;

  /** One session, statement by statement. The rows, or the SQLSTATE of the statement that failed. */
  static run(script: string): { rows: string[][]; code: string | null } {
    const { status, stdout, stderr, error } = spawnSync(
      "psql",
      [this.url!, "-XAtq", "--set", "ON_ERROR_STOP=1", "--set", "VERBOSITY=sqlstate", "--field-separator", "\t"],
      { input: script, encoding: "utf8" },
    );
    if (error) throw error;
    const rows = stdout.split("\n").filter(Boolean).map((line) => line.split("\t"));
    if (status === 0) return { rows, code: null };
    const code = /ERROR:\s+([0-9A-Z]{5})/.exec(stderr)?.[1];
    if (!code) throw new Error(`psql failed: ${stderr}`);
    return { rows, code };
  }

  /** The rows of `script`, each value as text. */
  static query(script: string): string[][] {
    const { rows, code } = this.run(script);
    if (code) throw new Error(`SQLSTATE ${code} from: ${script}`);
    return rows;
  }

  /** Undo whatever `script` does, and answer its rows and the SQLSTATE it ended with, if it failed. */
  static undone(script: string): { rows: string[][]; code: string | null } {
    // A session that ends inside a transaction rolls it back.
    return this.run(`begin;\n${script};\nrollback;`);
  }

  /** A value as an SQL literal. */
  static literal(value: string): string {
    return `'${value.replaceAll("'", "''")}'`;
  }
}
