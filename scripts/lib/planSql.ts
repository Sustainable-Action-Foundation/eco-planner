/**
 * SQL for the one-off scripts that plan rows in memory and hand them to prod as
 * a file (scripts/lib/areaCopy.ts, scripts/lib/goalSum.ts, scripts/lib/workshopImport.ts,
 * scripts/lib/workshopOriginals.ts): the inserts for series with their recipes and source
 * links, guards that raise, and the file layout. PostgreSQL, with the literals of
 * scripts/lib/sqlLiterals.ts. One transaction that starts with the guards and is checked
 * before it commits; see scripts/lib/runPlanSql.ts for running the same statements directly.
 */
import type { SerializedRecipe } from "@/functions/recipe/types";
import type { GoalListing } from "@/lib/prisma/generated";
import type { DateValues } from "@/types";
import { SQL_BEGIN, SQL_COMMIT, SQL_UTC_NOW, sqlDate, sqlNumber, sqlString } from "./sqlLiterals";

/** Every part is whole statements, each ending in a semicolon. */
export type PlanSql = {
  /** Statements that raise unless the plan still applies: the first thing the transaction does, before anything is written */
  guards: string[];
  /** The inserts, in dependency order; run inside the same transaction */
  statements: string[];
  /** Statement that raises unless the stored rows match the plan: run before the commit */
  check: string;
  /** What was stored next to what the plan expected, one row per count, for a human */
  verify: string;
};

/**
 * A statement that raises `message` when `condition` holds: an anonymous PL/pgSQL block.
 * The error aborts the transaction it is raised in, and PostgreSQL then refuses every
 * later statement of that transaction; its COMMIT rolls back instead.
 */
export function raiseIf(condition: string, message: string): string {
  const body = `BEGIN\n  IF ${condition} THEN\n    RAISE EXCEPTION USING MESSAGE = ${sqlString(message)};\n  END IF;\nEND`;
  // Dollar-quoted, so the block needs no escaping of its own; the tag must not occur in it (a name may hold anything)
  let tag = "guard";
  for (let n = 2; body.includes(`$${tag}$`); n++) tag = `guard${n}`;
  return `DO $${tag}$\n${body}\n$${tag}$;`;
}

/** `lower(column) = lower(text)`: text is compared exactly in PostgreSQL, and a name in another case is still the same name. */
export function sameIgnoringCase(column: string, text: string): string {
  return `lower(${column}) = lower(${sqlString(text)})`;
}

/**
 * `column NOT IN (ids)`. With no ids that is every row, where `NOT IN (NULL)` is true for
 * none: a guard built on it would never raise.
 */
export function notIn(column: string, ids: string[]): string {
  return ids.length > 0 ? `${column} NOT IN (${ids.map(sqlString).join(", ")})` : "TRUE";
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
 * be a series of this very batch). The timestamps are UTC, as Prisma stores them
 * whatever the server's time zone is (`SQL_UTC_NOW`). Authors are cosmetic: null
 * leaves the rows without one.
 */
export function seriesStatements(series: SeriesRow[], orgId: string, authorId: string | null): string[] {
  const org = sqlString(orgId);
  const author = sqlString(authorId);
  const statements: string[] = [];
  for (const row of series) {
    // The literal becomes the `json` column's text as it is: the document is stored as written
    statements.push(`INSERT INTO "Recipes" ("id", "recipe", "org_id") VALUES (${sqlString(row.recipeId)}, ${sqlString(JSON.stringify(row.recipe))}, ${org});`);
  }
  for (const row of series) {
    statements.push(`INSERT INTO "DataSeries" ("id", "created_at", "updated_at", "org_id", "author_id", "unit", "recipe_used_id") VALUES (${sqlString(row.id)}, ${SQL_UTC_NOW}, ${SQL_UTC_NOW}, ${org}, ${author}, ${sqlString(row.unit)}, ${sqlString(row.recipeId)});`);
    const records = Object.entries(row.dateValues).map(([date, value]) => `(${sqlDate(date)}, ${sqlNumber(value)}, ${sqlString(row.id)})`);
    if (records.length > 0) statements.push(`INSERT INTO "DateRecords" ("timestamp", "value", "data_series_id") VALUES ${records.join(", ")};`);
  }
  // Prisma's implicit relation table: A = DataSeries, B = Recipes
  for (const row of series) {
    if (row.sourceIds.length === 0) continue;
    statements.push(`INSERT INTO "_source_data_series" ("A", "B") VALUES ${row.sourceIds.map(id => `(${sqlString(id)}, ${sqlString(row.recipeId)})`).join(", ")};`);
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
  return `INSERT INTO "Goals" ("id", "created_at", "updated_at", "name", "description", "indicator_parameter", "listing", "author_id", "roadmap_iteration_id", "data_series_id", "baseline_id", "historical_id") VALUES (${sqlString(goal.id)}, ${SQL_UTC_NOW}, ${SQL_UTC_NOW}, ${sqlString(goal.name)}, ${sqlString(goal.description)}, ${sqlString(goal.indicatorParameter)}, ${sqlString(goal.listing)}, ${sqlString(goal.authorId)}, ${sqlString(goal.iterationId)}, ${sqlString(goal.dataSeriesId)}, ${sqlString(goal.baselineId)}, ${sqlString(goal.historicalId)});`;
}

/** A named count to read back, with what the plan expects it to be. */
export type StoredCount = [name: string, query: string, expected: number];

/**
 * The check that raises on any mismatch, and the SELECT that shows every count next to its
 * expectation: one row per count, since a count's name is free text and PostgreSQL cuts a
 * column name at 63 bytes.
 */
export function storedChecks(stored: StoredCount[]): Pick<PlanSql, "check" | "verify"> {
  return {
    check: raiseIf(
      // IS DISTINCT FROM, so that a count that came back as NULL is a mismatch too
      stored.map(([, query, expected]) => `(${query}) IS DISTINCT FROM ${expected}`).join("\n     OR "),
      "The stored rows do not match the plan; rolled back",
    ),
    verify: `SELECT * FROM (VALUES\n  ${stored.map(([name, query, expected]) => `(${sqlString(name)}, (${query}), ${expected})`).join(",\n  ")}\n) AS counts ("count", "stored", "expected");`,
  };
}

/**
 * The SQL as a file for psql (`psql --file`, or on its standard input). The guards run
 * inside the transaction, so even a file applied without ON_ERROR_STOP writes nothing when
 * one of them raises. The file switches that setting on itself all the same: psql then
 * stops at the first error and exits non-zero, with the guard's message as the last thing
 * said, instead of going on to report every later statement as refused. `header` lines
 * become comments.
 */
export function sqlFile(header: string[], sql: PlanSql): string {
  return [
    ...header.map(line => `-- ${line}`),
    "-- Apply with psql. The first error stops the run and nothing is written:",
    "--   psql --no-psqlrc --set ON_ERROR_STOP=1 --file this-file.sql \"<connection string>\"",
    "\\set ON_ERROR_STOP on",
    "SET client_encoding = 'UTF8';",
    SQL_BEGIN,
    ...sql.guards,
    ...sql.statements,
    sql.check,
    SQL_COMMIT,
    "-- Stored next to expected; every row should match",
    sql.verify,
    "",
  ].join("\n");
}
