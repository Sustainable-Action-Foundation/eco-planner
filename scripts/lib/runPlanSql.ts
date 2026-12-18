/**
 * Runs a plan's SQL (scripts/lib/planSql.ts) straight against DATABASE_URL: the
 * same statements the SQL file holds, on one connection of the driver's own, so the
 * transaction is the plan's and nothing else's (no pool, no Prisma in between).
 */
import pg from "pg";
import type { PlanSql } from "./planSql";
import { SQL_BEGIN, SQL_COMMIT, sqlIdentifier } from "./sqlLiterals";

/**
 * One transaction: the guards, the statements, the check, the commit. Any error rolls all of
 * it back and is thrown. Then the stored counts are read back and compared; throws on any mismatch.
 */
export async function runPlanSql(sql: PlanSql): Promise<void> {
  const url = new URL(process.env.DATABASE_URL ?? "");
  // Prisma's own parameters are not the driver's (see src/lib/prisma/postgres-adapter.ts)
  const schema = url.searchParams.get("schema");
  for (const name of ["connection_limit", "pool_timeout", "connect_timeout", "schema"]) url.searchParams.delete(name);
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    if (schema) await client.query(`SET search_path TO ${sqlIdentifier(schema)}`);
    await client.query(SQL_BEGIN);
    try {
      // One statement per call, without parameters: sent as written, like the file
      for (const guard of sql.guards) await client.query(guard);
      for (const statement of sql.statements) await client.query(statement);
      await client.query(sql.check);
      await client.query(SQL_COMMIT);
    }
    catch (err) {
      // Closing the connection rolls back too, should this fail
      await client.query("ROLLBACK;").catch(() => undefined);
      throw err;
    }
    // Read back after the commit: trust the rows, not the absence of errors
    const { rows } = await client.query<{ count: string, stored: string | number | null, expected: string | number }>(sql.verify);
    console.error(rows.map(row => `${row.count}: ${row.stored} (väntat ${row.expected})`).join("\n"));
    // COUNT is a bigint, which the driver hands over as a string
    const mismatches = rows.filter(row => row.stored === null || Number(row.stored) !== Number(row.expected)).map(row => row.count);
    if (mismatches.length > 0) throw new Error(`Stored rows do not match the plan: ${mismatches.join(", ")}`);
  }
  finally {
    await client.end();
  }
}
