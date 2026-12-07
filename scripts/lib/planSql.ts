/**
 * SQL for the one-off scripts that plan rows in memory and hand them to prod as
 * a file (scripts/lib/areaCopy.ts, scripts/lib/goalSum.ts): string escaping, the
 * inserts for series with their recipes and source links, guards that raise, and
 * the file layout. One transaction, guarded before it starts and checked before
 * it commits; see scripts/lib/runPlanSql.ts for running the same statements directly.
 */
import type { SerializedRecipe } from "@/functions/recipe/types";
import type { GoalListing } from "@/lib/prisma/generated";
import type { DateValues } from "@/types";

export function sqlString(value: string | null): string {
  return value === null ? "NULL" : `'${value.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}
export function sqlDate(isoIsh: string): string {
  return sqlString(new Date(isoIsh).toISOString().slice(0, 10));
}
export function sqlNumber(value: number): string {
  if (!Number.isFinite(value)) throw new Error(`Refusing to write the non-finite value ${value}`);
  return String(value);
}

export type PlanSql = {
  /** Compound statements that raise unless the plan still applies: run before anything is written */
  guards: string[];
  /** The inserts, in dependency order; run inside one transaction */
  statements: string[];
  /** Compound statement that raises unless the stored rows match the plan: run before the commit */
  check: string;
  /** What was stored next to what the plan expected, for a human */
  verify: string;
};

/** A compound statement that raises `message` when `condition` holds. */
export function raiseIf(condition: string, message: string): string {
  return `BEGIN NOT ATOMIC\n  IF ${condition} THEN\n    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = ${sqlString(message)};\n  END IF;\nEND`;
}

/** A series to store, with the recipe that produces it and the series that recipe reads. */
export type SeriesRow = {
  id: string;
  recipeId: string;
  recipe: SerializedRecipe;
  unit: string | null;
  dateValues: DateValues;
  sourceIds: string[];
};

/**
 * The inserts for the series, in the order the foreign keys need: every recipe,
 * then the series with their values, then what each recipe reads (a source may
 * be a series of this very batch). Prisma stores UTC whatever the server's time
 * zone is, hence UTC_TIMESTAMP rather than NOW. Authors are cosmetic: null
 * leaves the rows without one.
 */
export function seriesStatements(series: SeriesRow[], orgId: string, authorId: string | null): string[] {
  const org = sqlString(orgId);
  const author = sqlString(authorId);
  const statements: string[] = [];
  for (const row of series) {
    statements.push(`INSERT INTO \`Recipes\` (\`id\`, \`recipe\`, \`org_id\`) VALUES (${sqlString(row.recipeId)}, ${sqlString(JSON.stringify(row.recipe))}, ${org});`);
  }
  for (const row of series) {
    statements.push(`INSERT INTO \`DataSeries\` (\`id\`, \`created_at\`, \`updated_at\`, \`org_id\`, \`author_id\`, \`unit\`, \`recipe_used_id\`) VALUES (${sqlString(row.id)}, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), ${org}, ${author}, ${sqlString(row.unit)}, ${sqlString(row.recipeId)});`);
    const records = Object.entries(row.dateValues).map(([date, value]) => `(${sqlDate(date)}, ${sqlNumber(value)}, ${sqlString(row.id)})`);
    if (records.length > 0) statements.push(`INSERT INTO \`DateRecords\` (\`timestamp\`, \`value\`, \`data_series_id\`) VALUES ${records.join(", ")};`);
  }
  // Prisma's implicit relation table: A = DataSeries, B = Recipes
  for (const row of series) {
    if (row.sourceIds.length === 0) continue;
    statements.push(`INSERT INTO \`_source_data_series\` (\`A\`, \`B\`) VALUES ${row.sourceIds.map(id => `(${sqlString(id)}, ${sqlString(row.recipeId)})`).join(", ")};`);
  }
  return statements;
}

export type GoalRow = {
  id: string;
  name: string | null;
  description: string | null;
  indicatorParameter: string;
  listing: GoalListing;
  authorId: string | null;
  iterationId: string;
  dataSeriesId: string;
  baselineId: string | null;
  historicalId: string | null;
};

export function goalStatement(goal: GoalRow): string {
  return `INSERT INTO \`Goals\` (\`id\`, \`created_at\`, \`updated_at\`, \`name\`, \`description\`, \`indicator_parameter\`, \`listing\`, \`author_id\`, \`roadmap_iteration_id\`, \`data_series_id\`, \`baseline_id\`, \`historical_id\`) VALUES (${sqlString(goal.id)}, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), ${sqlString(goal.name)}, ${sqlString(goal.description)}, ${sqlString(goal.indicatorParameter)}, ${sqlString(goal.listing)}, ${sqlString(goal.authorId)}, ${sqlString(goal.iterationId)}, ${sqlString(goal.dataSeriesId)}, ${sqlString(goal.baselineId)}, ${sqlString(goal.historicalId)});`;
}

/** A named count to read back, with what the plan expects it to be. */
export type StoredCount = [name: string, query: string, expected: number];

/** The check that raises on any mismatch, and the SELECT that shows every count next to its expectation. */
export function storedChecks(stored: StoredCount[]): Pick<PlanSql, "check" | "verify"> {
  return {
    check: raiseIf(
      stored.map(([, query, expected]) => `(${query}) <> ${expected}`).join("\n     OR "),
      "The stored rows do not match the plan; rolled back",
    ),
    verify: `SELECT ${stored.map(([name, query, expected]) => `(${query}) AS \`${name}\`, ${expected} AS \`${name}_expected\``).join(",\n       ")};`,
  };
}

/**
 * The SQL as a file for the mariadb client (`mariadb db < file`, without
 * --force: the client then stops at the first error and the open transaction
 * is rolled back when it disconnects). `header` lines become comments.
 */
export function sqlFile(header: string[], sql: PlanSql): string {
  const compound = (statement: string) => `DELIMITER //\n${statement}//\nDELIMITER ;`;
  return [
    ...header.map(line => `-- ${line}`),
    "-- Run with the mariadb client and without --force, so the first error stops the run and the transaction rolls back:",
    "--   mariadb <database> < this-file.sql",
    "SET NAMES utf8mb4;",
    ...sql.guards.map(compound),
    "START TRANSACTION;",
    ...sql.statements,
    compound(sql.check),
    "COMMIT;",
    "-- Stored next to expected; every pair should match",
    sql.verify,
    "",
  ].join("\n");
}
