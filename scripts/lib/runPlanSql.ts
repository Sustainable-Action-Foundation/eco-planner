/**
 * Runs a plan's SQL (scripts/lib/planSql.ts) straight against DATABASE_URL: the
 * same statements the SQL file holds, on one connection, so the transaction is
 * a real one (the Prisma adapter has leaked statements out of transactions before).
 */
import mariadb from "mariadb";
import type { PlanSql } from "./planSql";

/** Guards, one transaction checked before it commits, then the stored counts read back and compared. Throws on any mismatch. */
export async function runPlanSql(sql: PlanSql): Promise<void> {
  const url = new URL(process.env.DATABASE_URL ?? "");
  const connection = await mariadb.createConnection({
    host: decodeURIComponent(url.hostname),
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
    charset: "utf8mb4",
  });
  try {
    for (const guard of sql.guards) await connection.query(guard);
    await connection.query("START TRANSACTION");
    try {
      // Without their trailing semicolons: the driver takes one statement per call
      for (const statement of sql.statements) await connection.query(statement.replace(/;$/, ""));
      await connection.query(sql.check);
      await connection.query("COMMIT");
    }
    catch (err) {
      await connection.query("ROLLBACK");
      throw err;
    }
    // Read back after the commit: trust the rows, not the absence of errors
    const [stored] = await connection.query<Record<string, bigint | number>[]>(sql.verify.replace(/;$/, ""));
    const names = Object.keys(stored).filter(key => !key.endsWith("_expected"));
    console.error(names.map(key => `${key}: ${stored[key]} (väntat ${stored[`${key}_expected`]})`).join("\n"));
    const mismatches = names.filter(key => Number(stored[key]) !== Number(stored[`${key}_expected`]));
    if (mismatches.length > 0) throw new Error(`Stored rows do not match the plan: ${mismatches.join(", ")}`);
  }
  finally {
    await connection.end();
  }
}
