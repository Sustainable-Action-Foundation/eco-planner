/**
 * Copies the whole application database from MariaDB into an empty PostgreSQL database that has
 * the baseline migration applied, and proves that the copy is the same data.
 *
 * The runbook around it is docs/context/postgres-cutover.md. In short:
 *
 *   COPY_SOURCE_MARIADB_URL=mysql://...  COPY_TARGET_POSTGRES_URL=postgresql://...
 *   yarn tsx scripts/maintenance/copy-mariadb-to-postgres.ts preflight   # reads the source, writes nothing
 *   yarn tsx scripts/maintenance/copy-mariadb-to-postgres.ts copy        # preflight, copy, verify
 *   yarn tsx scripts/maintenance/copy-mariadb-to-postgres.ts verify      # compare again later, writes nothing
 *
 * `--source <url>` and `--target <url>` do the same as the variables (which keep the passwords out
 * of the process list). DATABASE_URL is never read: the direction cannot follow from where the app
 * happens to point.
 *
 * Guarantees:
 * - The source is opened in a read-only session and a read-only transaction with a consistent
 *   snapshot. The script holds no statement that could write to it, and MariaDB refuses any anyway.
 * - `copy` refuses a target that is not empty or lacks the baseline, and stops before writing when
 *   the preflight finds something PostgreSQL would refuse or that needs a decision (a blocker).
 * - The copy is one transaction on the target, and its contents are compared with the source before
 *   it commits. A failure leaves the target empty, so the command can simply be run again (also
 *   after dropping and recreating the target).
 *
 * What is copied how:
 * - Every table except `_prisma_migrations` (the target has its own) and `LoginTokens` (pending
 *   login links; people ask for a new one).
 * - Tables load in foreign-key order. A column that refers to its own table (parent roadmap, parent
 *   action, origin action, parent area) is written as NULL first and set in a second pass.
 * - Days and timestamps travel as text, exactly as stored: no driver and no time zone converts them.
 *   Timestamps are UTC wall-clock time on both sides.
 * - `Recipes.recipe` travels as the column's text, so the stored JSON is byte for byte the same.
 * - Enum labels and the implicit many-to-many tables (`_goal_tags`, `_inheritance_suggestions`,
 *   `_source_data_series`) have the same shape on both sides and copy like everything else.
 * - Normalised on the way, each row reported: `Users.email` and `GuestInvites.email`
 *   (`normalizeEmail`) and `Orgs.domain` (trimmed, lowercased). MariaDB matched these regardless of
 *   case; PostgreSQL compares exactly and the app looks them up in normalised form. If normalising
 *   would make two rows the same, that is a blocker: the script does not choose which account wins.
 *
 * Reports name tables, columns and row ids, never values, unless `--show-values` is given.
 *
 * `--allow-older-source` accepts a source that lacks columns the target has (nullable or defaulted
 * ones, left at their default). It exists for rehearsing against older dumps; the real source is
 * at the current schema.
 *
 * Exit status: 0 fine, 1 a difference or an error, 2 blockers or wrong usage.
 */
import { performance } from "node:perf_hooks";
import * as mariadb from "mariadb";
import pg from "pg";
// Standalone script: its own client on the target URL, as @/lib/prisma builds it (never DATABASE_URL)
// eslint-disable-next-line @typescript-eslint/no-restricted-imports
import { PrismaClient } from "../../prisma/generated/client";
import { normalizeEmail } from "@/functions/email";
import { ActionFieldHeaders } from "@/functions/fields";
import { usernameKey } from "@/functions/username";
import { makePostgresAdapter } from "@/lib/prisma/postgres-adapter";
import { LikeAspect } from "@/types/enums";
import {
  ColumnKind, RowDigest, UncopyableValue, columnTotals, describeChange, fromMariadb, fromPostgres, loadOrder, mariadbColumnKind,
  mariadbEnumLabels, mariadbIdentifier, mariadbSelect, normalizeDomain, planNormalisation, postgresArrayCast, postgresColumnKind,
  postgresIdentifier, postgresSelect, sameTotal, selfReferences,
} from "../lib/databaseCopy";
import type { Column, ForeignKey, NormalisationPlan, RawValue } from "../lib/databaseCopy";

/* What is not copied, what is normalised, what is withheld from reports */

const MIGRATIONS_TABLE = "_prisma_migrations";
/** The target's baseline: the schema the copy is made into */
const BASELINE_MIGRATION = "0_init_postgres";
/** The last migration of the MariaDB history: a source at this point has the schema the baseline describes */
const LAST_MARIADB_MIGRATION = "20261120090000_org_focus";
/** Tables whose rows stay behind, with the reason shown in reports */
const NOT_COPIED: Record<string, string> = {
  LoginTokens: "pending login links expire within the hour; people ask for a new one",
};
/** Unique values the app looks up in normalised form; `scope` is the column they are unique within, if any */
const NORMALISED: { table: string, column: string, scope?: string, normalise: (value: string) => string, what: string }[] = [
  { table: "Users", column: "email", normalise: normalizeEmail, what: "e-mail address" },
  { table: "GuestInvites", column: "email", scope: "org_id", normalise: normalizeEmail, what: "invited e-mail address" },
  { table: "Orgs", column: "domain", normalise: normalizeDomain, what: "e-mail domain" },
];
/** Tables whose primary key is itself a secret (a capability token): rows are counted, never named */
const SECRET_KEYS = new Set(["GuestInvites", "LoginTokens"]);
/** Timestamps read back through the app's own driver after the copy: `[table, prisma delegate]` */
const TIMESTAMP_SAMPLES = ["AccessControls", "Actions", "Comments", "DataSeries", "Goals", "RoadmapIterations", "Roadmaps"] as const;

const BATCH_ROWS = 5000;
const LISTED_ROWS = 20;

/* Findings */

const FindingLevel = {
  /** PostgreSQL would refuse it, or it needs a decision: the copy does not start */
  Blocker: "BLOCKER",
  /** Copies, but something behaves differently afterwards, or the copy changes a value */
  Change: "CHANGE",
  Info: "INFO",
} as const;
type FindingLevel = (typeof FindingLevel)[keyof typeof FindingLevel];

type Finding = { level: FindingLevel, check: string, where: string, count: number, detail: string, rows?: string[] };

class Report {
  readonly findings: Finding[] = [];

  add(level: FindingLevel, check: string, where: string, count: number, detail: string, rows?: string[]): void {
    this.findings.push({ level, check, where, count, detail, rows });
  }

  count(level: FindingLevel): number {
    return this.findings.filter(finding => finding.level === level).length;
  }

  print(): void {
    for (const level of [FindingLevel.Blocker, FindingLevel.Change, FindingLevel.Info]) {
      const findings = this.findings.filter(finding => finding.level === level);
      say(`\n${level} (${findings.length})`);
      for (const finding of findings) {
        say(`  [${finding.check}] ${finding.where}: ${finding.count} - ${finding.detail}`);
        for (const row of finding.rows ?? []) say(`      ${row}`);
      }
    }
  }
}

function say(text: string): void {
  process.stdout.write(`${text}\n`);
}

function seconds(sinceMs: number): string {
  return `${((performance.now() - sinceMs) / 1000).toFixed(1)} s`;
}

/* Source: MariaDB, read-only */

type Row = RawValue[];
type TableShape = { name: string, columns: Column[], primaryKey: string[] };
type Structure = { tables: Map<string, TableShape>, foreignKeys: ForeignKey[] };

class Source {
  private constructor(private readonly connection: mariadb.Connection, readonly label: string) { }

  static async open(url: string): Promise<Source> {
    const parsed = new URL(url);
    if (parsed.protocol !== "mysql:" && parsed.protocol !== "mariadb:") throw new Usage(`The source must be a mysql:// URL, got the scheme "${parsed.protocol}//"`);
    const connection = await mariadb.createConnection({
      host: decodeURIComponent(parsed.hostname),
      port: Number(parsed.port || 3306),
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
      database: decodeURIComponent(parsed.pathname.slice(1)),
      charset: "utf8mb4",
      rowsAsArray: true,
      bigIntAsNumber: true,
      decimalAsNumber: true,
      insertIdAsNumber: true,
      // Nothing is left to the driver: JSON stays text, days and timestamps are formatted by the server
      autoJsonMap: false,
      dateStrings: true,
      connectTimeout: 15_000,
    });
    // Read-only twice over: the session default, and one snapshot transaction for the whole run,
    // so every table is read as of the same moment (repeatable read, whatever the server's default)
    await connection.query("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await connection.query("SET SESSION TRANSACTION READ ONLY");
    await connection.query("START TRANSACTION READ ONLY, WITH CONSISTENT SNAPSHOT");
    const [[readOnly, isolation]] = await connection.query<Row[]>({ sql: "SELECT @@session.tx_read_only, @@session.tx_isolation", rowsAsArray: true });
    if (Number(readOnly) !== 1 || String(isolation) !== "REPEATABLE-READ") {
      await connection.end();
      throw new Error("Could not put the source session into read-only, repeatable-read mode; not reading from it");
    }
    return new Source(connection, `${parsed.hostname}:${parsed.port || 3306}${parsed.pathname}`);
  }

  private static assertRead(sql: string): void {
    if (!/^\s*(SELECT|SHOW)\b/i.test(sql)) throw new Error(`Refusing to send a statement that is not a read to the source: ${sql.slice(0, 40)}`);
  }

  async read(sql: string, values?: unknown[]): Promise<Row[]> {
    Source.assertRead(sql);
    return await this.connection.query<Row[]>({ sql, rowsAsArray: true }, values);
  }

  async* stream(sql: string): AsyncGenerator<Row> {
    Source.assertRead(sql);
    for await (const row of this.connection.queryStream({ sql, rowsAsArray: true })) yield row as Row;
  }

  async structure(): Promise<Structure> {
    const jsonColumns = new Set((await this.read(
      "SELECT TABLE_NAME, CONSTRAINT_NAME FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND LEVEL = 'Column' AND CHECK_CLAUSE LIKE 'json_valid(%'",
    )).map(([table, column]) => `${String(table)}.${String(column)}`));

    const tables = new Map<string, TableShape>();
    for (const [name] of await this.read("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME")) {
      tables.set(String(name), { name: String(name), columns: [], primaryKey: [] });
    }
    for (const [table, name, dataType, columnType, nullable] of await this.read(
      "SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION",
    )) {
      // The migration history is never copied: its columns need no rule
      if (table === MIGRATIONS_TABLE) continue;
      const kind = mariadbColumnKind(String(dataType), String(columnType), jsonColumns.has(`${String(table)}.${String(name)}`));
      tables.get(String(table))?.columns.push({
        name: String(name),
        kind,
        nullable: nullable === "YES",
        ...(kind === ColumnKind.Enum ? { labels: mariadbEnumLabels(String(columnType)) } : {}),
      });
    }
    for (const [table, column] of await this.read(
      "SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_NAME = 'PRIMARY' ORDER BY TABLE_NAME, ORDINAL_POSITION",
    )) {
      tables.get(String(table))?.primaryKey.push(String(column));
    }

    const keys = new Map<string, ForeignKey>();
    for (const [name, table, column, parentTable, parentColumn] of await this.read(
      "SELECT CONSTRAINT_NAME, TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE"
      + " WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION",
    )) {
      const id = `${String(table)}.${String(name)}`;
      const key = keys.get(id) ?? { name: String(name), table: String(table), columns: [], parentTable: String(parentTable), parentColumns: [] };
      key.columns.push(String(column));
      key.parentColumns.push(String(parentColumn));
      keys.set(id, key);
    }
    return { tables, foreignKeys: [...keys.values()] };
  }

  async close(): Promise<void> {
    await this.connection.query("ROLLBACK").catch(() => undefined);
    await this.connection.end();
  }
}

/* Target: PostgreSQL */

class Target {
  private constructor(readonly client: pg.Client, readonly label: string) { }

  static async open(url: string): Promise<Target> {
    const parsed = new URL(url);
    if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") throw new Usage(`The target must be a postgresql:// URL, got the scheme "${parsed.protocol}//"`);
    // Prisma's own parameters mean nothing to the driver
    const schema = parsed.searchParams.get("schema");
    for (const name of ["connection_limit", "pool_timeout", "connect_timeout", "schema"]) parsed.searchParams.delete(name);
    const client = new pg.Client({ connectionString: parsed.toString(), connectionTimeoutMillis: 15_000 });
    await client.connect();
    if (schema) await client.query(`SET search_path TO ${postgresIdentifier(schema)}`);
    return new Target(client, `${parsed.hostname}:${parsed.port || 5432}${parsed.pathname}`);
  }

  async rows(sql: string, values?: unknown[]): Promise<(string | null)[][]> {
    const result = await this.client.query<(string | null)[]>({ text: sql, values, rowMode: "array" });
    return result.rows;
  }

  async structure(): Promise<Structure> {
    const labels = new Map<string, string[]>();
    for (const [type, label] of await this.rows(
      "SELECT t.typname::text, e.enumlabel::text FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typnamespace = current_schema()::regnamespace ORDER BY t.typname, e.enumsortorder",
    )) {
      labels.set(String(type), [...(labels.get(String(type)) ?? []), String(label)]);
    }

    const tables = new Map<string, TableShape>();
    for (const [name] of await this.rows("SELECT relname::text FROM pg_class WHERE relkind = 'r' AND relnamespace = current_schema()::regnamespace ORDER BY relname")) {
      tables.set(String(name), { name: String(name), columns: [], primaryKey: [] });
    }
    for (const [table, name, dataType, udt, nullable, hasDefault] of await this.rows(
      "SELECT table_name::text, column_name::text, data_type::text, udt_name::text, is_nullable::text, (column_default IS NOT NULL)::text"
      + " FROM information_schema.columns WHERE table_schema = current_schema() ORDER BY table_name, ordinal_position",
    )) {
      if (table === MIGRATIONS_TABLE) continue;
      const kind = postgresColumnKind(String(dataType));
      tables.get(String(table))?.columns.push({
        name: String(name),
        kind,
        nullable: nullable === "YES",
        hasDefault: hasDefault === "true",
        ...(kind === ColumnKind.Enum ? { labels: labels.get(String(udt)) ?? [], enumType: String(udt) } : {}),
      });
    }

    const constraintColumns = (side: "conkey" | "confkey", relation: "conrelid" | "confrelid") =>
      `(SELECT string_agg(a.attname::text, ',' ORDER BY k.ord) FROM unnest(con.${side}) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = con.${relation} AND a.attnum = k.attnum)`;
    for (const [table, columns] of await this.rows(
      `SELECT child.relname::text, ${constraintColumns("conkey", "conrelid")} FROM pg_constraint con JOIN pg_class child ON child.oid = con.conrelid`
      + " WHERE con.contype = 'p' AND child.relnamespace = current_schema()::regnamespace",
    )) {
      const shape = tables.get(String(table));
      if (shape) shape.primaryKey = String(columns).split(",");
    }
    const foreignKeys: ForeignKey[] = (await this.rows(
      `SELECT con.conname::text, child.relname::text, ${constraintColumns("conkey", "conrelid")}, parent.relname::text, ${constraintColumns("confkey", "confrelid")}`
      + " FROM pg_constraint con JOIN pg_class child ON child.oid = con.conrelid JOIN pg_class parent ON parent.oid = con.confrelid"
      + " WHERE con.contype = 'f' AND child.relnamespace = current_schema()::regnamespace ORDER BY 2, 1",
    )).map(([name, table, columns, parentTable, parentColumns]) => ({
      name: String(name), table: String(table), columns: String(columns).split(","), parentTable: String(parentTable), parentColumns: String(parentColumns).split(","),
    }));
    return { tables, foreignKeys };
  }

  async close(): Promise<void> {
    await this.client.end();
  }
}

/* Reading a table the same way on both sides */

/** The copied tables and, per table, the columns to read: the target's, in the target's order */
type Plan = {
  order: string[];
  shapes: Map<string, TableShape>;
  /** Target columns the source does not have (an older source): left at their default */
  absent: Map<string, string[]>;
  foreignKeys: ForeignKey[];
};

function normaliserFor(table: string, column: string): ((value: string) => string) | undefined {
  return NORMALISED.find(entry => entry.table === table && entry.column === column)?.normalise;
}

/** The columns of a table that both sides have, as the target defines them */
function copiedColumns(plan: Plan, table: string): Column[] {
  const absent = plan.absent.get(table) ?? [];
  return (plan.shapes.get(table)?.columns ?? []).filter(column => !absent.includes(column.name));
}

/**
 * Streams a source table as the values the target should hold: converted (`fromMariadb`) and, for
 * the normalised columns, normalised. Throws `UncopyableValue` naming table, column and row.
 */
async function* sourceRows(source: Source, plan: Plan, table: string): AsyncGenerator<(string | number | boolean | null)[]> {
  const columns = copiedColumns(plan, table);
  const shape = plan.shapes.get(table);
  const keyIndexes = (shape?.primaryKey ?? []).map(name => columns.findIndex(column => column.name === name));
  const normalisers = columns.map(column => normaliserFor(table, column.name));
  const sql = `SELECT ${columns.map(mariadbSelect).join(", ")} FROM ${mariadbIdentifier(table)}`;
  for await (const raw of source.stream(sql)) {
    const row = raw.map((value, index) => {
      try {
        const converted = fromMariadb(columns[index], value);
        const normalise = normalisers[index];
        return normalise && typeof converted === "string" ? normalise(converted) : converted;
      }
      catch (error) {
        if (!(error instanceof UncopyableValue)) throw error;
        const key = SECRET_KEYS.has(table) ? "(key withheld)" : keyIndexes.map(keyIndex => String(raw[keyIndex])).join(", ");
        throw new UncopyableValue(`${table} row ${key}: ${error.message}`);
      }
    });
    yield row;
  }
}

async function targetRows(target: Target, plan: Plan, table: string): Promise<(string | number | boolean | null)[][]> {
  const columns = copiedColumns(plan, table);
  const rows = await target.rows(`SELECT ${columns.map(postgresSelect).join(", ")} FROM ${postgresIdentifier(table)}`);
  return rows.map(row => row.map((value, index) => fromPostgres(columns[index], value)));
}

/* Preflight: what the source holds that PostgreSQL treats differently */

function rowLabel(table: string, key: RawValue[]): string {
  return SECRET_KEYS.has(table) ? "(key withheld)" : `${table} ${key.map(part => String(part)).join(", ")}`;
}

async function listRows(source: Source, shape: TableShape, where: string): Promise<string[]> {
  if (shape.primaryKey.length === 0) return [];
  const keys = await source.read(`SELECT ${shape.primaryKey.map(mariadbIdentifier).join(", ")} FROM ${mariadbIdentifier(shape.name)} WHERE ${where} LIMIT ${LISTED_ROWS}`);
  return keys.map(key => rowLabel(shape.name, key));
}

async function preflight(source: Source, structure: Structure, options: Options): Promise<{ report: Report, plans: Map<string, NormalisationPlan> }> {
  const report = new Report();
  const tables = [...structure.tables.values()].filter(table => table.name !== MIGRATIONS_TABLE);

  // The source itself
  const [[version, collation, timeZone, systemTimeZone, sqlMode]] = await source.read("SELECT VERSION(), @@collation_database, @@time_zone, @@system_time_zone, @@sql_mode");
  report.add(FindingLevel.Info, "source", source.label, 1, `MariaDB ${String(version)}, collation ${String(collation)}, sql_mode ${String(sqlMode) || "(empty)"}`);
  const zone = String(timeZone) === "SYSTEM" ? String(systemTimeZone) : String(timeZone);
  if (!["UTC", "+00:00", "GMT", "Etc/UTC"].includes(zone)) {
    report.add(FindingLevel.Info, "time zone", source.label, 1,
      `the server's time zone is ${zone}: timestamps Prisma wrote are UTC, but rows inserted by hand-written SQL with NOW() hold local time. They are copied as they are`);
  }

  if (structure.tables.has(MIGRATIONS_TABLE)) {
    const [[applied, unfinished, last]] = await source.read(`SELECT COUNT(*), COALESCE(SUM(finished_at IS NULL), 0), MAX(migration_name) FROM ${mariadbIdentifier(MIGRATIONS_TABLE)} WHERE rolled_back_at IS NULL`);
    report.add(FindingLevel.Info, "migrations", MIGRATIONS_TABLE, Number(applied), `applied on the source, the last one ${String(last)}`);
    if (Number(unfinished) > 0) report.add(FindingLevel.Blocker, "migrations", MIGRATIONS_TABLE, Number(unfinished), "migrations that never finished: the source schema is in an unknown state");
    if (String(last) !== LAST_MARIADB_MIGRATION) {
      report.add(options.allowOlderSource ? FindingLevel.Change : FindingLevel.Blocker, "migrations", MIGRATIONS_TABLE, 1,
        `the source is not at the last MariaDB migration (${LAST_MARIADB_MIGRATION}); the baseline describes that schema${options.allowOlderSource ? " (accepted: --allow-older-source)" : ""}`);
    }
  }
  else {
    report.add(FindingLevel.Blocker, "migrations", MIGRATIONS_TABLE, 1, "the source has no migration history, so its schema version is unknown");
  }

  // Sizes
  for (const table of tables) {
    const [[rows]] = await source.read(`SELECT COUNT(*) FROM ${mariadbIdentifier(table.name)}`);
    const skipped = NOT_COPIED[table.name];
    report.add(skipped && Number(rows) > 0 ? FindingLevel.Change : FindingLevel.Info, "rows", table.name, Number(rows), skipped ? `rows, not copied: ${skipped}` : "rows");
  }

  // Foreign keys: MariaDB matched them regardless of case and trailing spaces, PostgreSQL does not
  for (const key of structure.foreignKeys) {
    const child = structure.tables.get(key.table);
    if (!child || NOT_COPIED[key.table]) continue;
    const join = key.columns.map((column, index) => `p.${mariadbIdentifier(key.parentColumns[index])} = c.${mariadbIdentifier(column)}`).join(" AND ");
    const exact = key.columns.map((column, index) => `BINARY p.${mariadbIdentifier(key.parentColumns[index])} = BINARY c.${mariadbIdentifier(column)}`).join(" AND ");
    const set = key.columns.map(column => `c.${mariadbIdentifier(column)} IS NOT NULL`).join(" AND ");
    const parentMissing = `p.${mariadbIdentifier(key.parentColumns[0])} IS NULL`;
    const from = `FROM ${mariadbIdentifier(key.table)} c LEFT JOIN ${mariadbIdentifier(key.parentTable)} p ON ${join} WHERE ${set}`;
    const [[orphans, variants]] = await source.read(`SELECT COALESCE(SUM(${parentMissing}), 0), COALESCE(SUM(NOT (${parentMissing}) AND NOT (${exact})), 0) ${from}`);
    const where = `${key.table}(${key.columns.join(", ")}) -> ${key.parentTable}(${key.parentColumns.join(", ")})`;
    // A table without a primary key (the implicit many-to-many tables) is named by the referring columns
    const naming = child.primaryKey.length > 0 ? child.primaryKey : key.columns;
    const list = async (condition: string) => (await source.read(
      `SELECT ${naming.map(column => `c.${mariadbIdentifier(column)}`).join(", ")} ${from} AND ${condition} LIMIT ${LISTED_ROWS}`,
    )).map(row => rowLabel(key.table, row));
    if (Number(variants) > 0) {
      report.add(FindingLevel.Blocker, "foreign key, case", where, Number(variants),
        "rows whose reference differs from the parent's key in case or trailing spaces: MariaDB accepted them, PostgreSQL refuses them", await list(`NOT (${parentMissing}) AND NOT (${exact})`));
    }
    if (Number(orphans) > 0) {
      report.add(FindingLevel.Blocker, "foreign key, orphan", where, Number(orphans), "rows that refer to a parent that does not exist", await list(parentMissing));
    }
  }

  // Values PostgreSQL refuses or changes, one pass per table
  for (const table of tables) {
    if (NOT_COPIED[table.name]) continue;
    const checks: { column: Column, check: string, level: FindingLevel, condition: string, detail: string }[] = [];
    for (const column of table.columns) {
      const name = mariadbIdentifier(column.name);
      const zeroDate = `(YEAR(${name}) = 0 OR MONTH(${name}) = 0 OR DAYOFMONTH(${name}) = 0)`;
      if (column.kind === ColumnKind.Text) {
        checks.push({ column, check: "NUL character", level: FindingLevel.Blocker, condition: `LOCATE(CHAR(0), ${name}) > 0`, detail: "text holding a NUL character, which PostgreSQL cannot store" });
      }
      else if (column.kind === ColumnKind.Json) {
        checks.push({ column, check: "NUL character", level: FindingLevel.Blocker, condition: `LOCATE(CHAR(0), ${name}) > 0`, detail: "JSON text holding a raw NUL character" });
        checks.push({ column, check: "NUL escape in JSON", level: FindingLevel.Info, condition: `LOCATE('\\\\u0000', ${name}) > 0`, detail: "JSON with a \\u0000 escape: fine in a json column, but it could never become jsonb" });
      }
      else if (column.kind === ColumnKind.Enum) {
        checks.push({ column, check: "empty enum value", level: FindingLevel.Blocker, condition: `CAST(${name} AS CHAR) = ''`, detail: "the empty value MariaDB stores for an invalid label; PostgreSQL has no such value" });
      }
      else if (column.kind === ColumnKind.Boolean) {
        checks.push({ column, check: "boolean", level: FindingLevel.Blocker, condition: `${name} NOT IN (0, 1)`, detail: "a tinyint(1) holding something other than 0 or 1" });
      }
      else if (column.kind === ColumnKind.Date) {
        checks.push({ column, check: "zero date", level: FindingLevel.Blocker, condition: zeroDate, detail: "a zero date, which PostgreSQL does not have" });
      }
      else if (column.kind === ColumnKind.Timestamp) {
        checks.push({ column, check: "zero date", level: FindingLevel.Blocker, condition: zeroDate, detail: "a zero timestamp, which PostgreSQL does not have" });
        checks.push({ column, check: "timestamp precision", level: FindingLevel.Blocker, condition: `MICROSECOND(${name}) % 1000 <> 0`, detail: "more than millisecond precision; the target column would round it" });
      }
      else if (column.kind === ColumnKind.Double) {
        checks.push({ column, check: "number as text", level: FindingLevel.Blocker, condition: `CAST(CAST(${name} AS CHAR) AS DOUBLE) <> ${name}`, detail: "numbers whose text form does not read back as the same number, so they cannot be carried over exactly" });
      }
    }
    if (checks.length === 0) continue;
    const [counts] = await source.read(`SELECT ${checks.map(check => `COALESCE(SUM(${check.condition}), 0)`).join(", ")} FROM ${mariadbIdentifier(table.name)}`);
    for (const [index, check] of checks.entries()) {
      const count = Number(counts[index]);
      if (count > 0) report.add(check.level, check.check, `${table.name}.${check.column.name}`, count, check.detail, check.level === FindingLevel.Blocker ? await listRows(source, table, check.condition) : undefined);
    }
  }

  // JSON the target's parser would refuse
  for (const table of tables) {
    for (const column of table.columns.filter(candidate => candidate.kind === ColumnKind.Json)) {
      const invalid: string[] = [];
      let count = 0;
      for await (const row of source.stream(`SELECT ${[...table.primaryKey.map(mariadbIdentifier), `CAST(${mariadbIdentifier(column.name)} AS CHAR)`].join(", ")} FROM ${mariadbIdentifier(table.name)}`)) {
        const text = row[row.length - 1];
        if (text === null) continue;
        try { JSON.parse(String(text)); }
        catch {
          count++;
          if (invalid.length < LISTED_ROWS) invalid.push(rowLabel(table.name, row.slice(0, -1)));
        }
      }
      if (count > 0) report.add(FindingLevel.Blocker, "invalid JSON", `${table.name}.${column.name}`, count, "documents that do not parse as JSON", invalid);
    }
  }

  // Values the copy normalises
  const plans = new Map<string, NormalisationPlan>();
  for (const entry of NORMALISED) {
    const table = structure.tables.get(entry.table);
    if (!table?.columns.some(column => column.name === entry.column)) {
      report.add(FindingLevel.Blocker, "normalise", `${entry.table}.${entry.column}`, 1, "the column to normalise does not exist on the source");
      continue;
    }
    const select = [...table.primaryKey.map(mariadbIdentifier), entry.scope ? mariadbIdentifier(entry.scope) : "''", mariadbIdentifier(entry.column)].join(", ");
    const rows = (await source.read(`SELECT ${select} FROM ${mariadbIdentifier(entry.table)}`)).map(row => ({
      id: rowLabel(entry.table, row.slice(0, table.primaryKey.length)),
      scope: String(row[table.primaryKey.length]),
      value: row[table.primaryKey.length + 1] === null ? null : String(row[table.primaryKey.length + 1]),
    }));
    const plan = planNormalisation(rows, entry.normalise);
    plans.set(`${entry.table}.${entry.column}`, plan);
    const where = `${entry.table}.${entry.column}`;
    if (plan.changes.length > 0) {
      report.add(FindingLevel.Change, "normalise", where, plan.changes.length, `${entry.what} not in its normalised form; the copy stores the normalised form`,
        plan.changes.map(change => `${change.id}: ${describeChange(change.before, change.after)}${options.showValues ? ` (${JSON.stringify(change.before)} -> ${JSON.stringify(change.after)})` : ""}`));
    }
    for (const group of plan.collisions) {
      report.add(FindingLevel.Blocker, "normalise, collision", where, group.length,
        `rows that would share one ${entry.what} once normalised; merging them is a decision, not a copy`,
        group.map(row => `${row.id}${options.showValues ? ` (${JSON.stringify(row.before)})` : ""}`));
    }
  }

  // Keys the app derives in code, where MariaDB's own lowercasing may have disagreed
  const users = structure.tables.get("Users");
  if (users?.columns.some(column => column.name === "username_lower")) {
    const mismatched = (await source.read("SELECT `id`, `username`, `username_lower` FROM `Users`"))
      .filter(([, username, key]) => usernameKey(String(username)) !== String(key))
      .map(([id]) => rowLabel("Users", [id]));
    if (mismatched.length > 0) {
      report.add(FindingLevel.Change, "username key", "Users.username_lower", mismatched.length,
        "keys that are not what the app computes from the username; those profiles are not found by name until the key is corrected (copied as it is)", mismatched.slice(0, LISTED_ROWS));
    }
  }

  // Matched loosely by MariaDB, exactly by PostgreSQL: nothing breaks, but something stops matching
  const looseValues = async (check: string, table: string, column: string, exact: readonly string[], detail: string) => {
    if (!structure.tables.get(table)?.columns.some(candidate => candidate.name === column)) return;
    const name = mariadbIdentifier(column);
    // The IN list is matched with the old collation; BINARY tells the exact matches apart
    const loose = `${name} IN (${exact.map(value => `'${value}'`).join(", ")}) AND NOT (${exact.map(value => `BINARY ${name} = BINARY '${value}'`).join(" OR ")})`;
    const [[count]] = await source.read(`SELECT COUNT(*) FROM ${mariadbIdentifier(table)} WHERE ${loose}`);
    if (Number(count) > 0) report.add(FindingLevel.Change, check, `${table}.${column}`, Number(count), detail);
  };
  await looseValues("built-in header, case", "ActionFields", "header", Object.values(ActionFieldHeaders),
    "field headers that equal a built-in header (description, tag) only regardless of case; the tag and header suggestions match exactly from now on");
  await looseValues("like aspect, case", "GoalLikeAspects", "aspect", Object.values(LikeAspect),
    "aspects that equal a known aspect only regardless of case; they are no longer replaced when the like is edited");
  // Units and indicator paths are vocabulary, not personal data: the spellings are listed
  const variantGroups = async (table: string, column: string, detail: string) => {
    if (!structure.tables.get(table)?.columns.some(candidate => candidate.name === column)) return;
    const name = mariadbIdentifier(column);
    const grouped = `FROM ${mariadbIdentifier(table)} WHERE ${name} IS NOT NULL GROUP BY ${name} HAVING COUNT(DISTINCT BINARY ${name}) > 1`;
    const [[groups]] = await source.read(`SELECT COUNT(*) FROM (SELECT 1 ${grouped}) variants`);
    if (Number(groups) === 0) return;
    const spellings = await source.read(
      `SELECT GROUP_CONCAT(DISTINCT CONCAT('"', ${name} COLLATE utf8mb4_bin, '"') ORDER BY ${name} COLLATE utf8mb4_bin SEPARATOR ' = '), COUNT(*) ${grouped} ORDER BY 2 DESC LIMIT ${LISTED_ROWS}`,
    );
    report.add(FindingLevel.Change, "spelling variants", `${table}.${column}`, Number(groups), detail, spellings.map(([variants, rows]) => `${String(variants)} (${String(rows)} rows)`));
  };
  await variantGroups("Goals", "indicator_parameter",
    "indicators stored in more than one spelling (case, accents or trailing spaces) that MariaDB treated as one; parent/child goals and the duplicate-copy check match exactly from now on");
  await variantGroups("DataSeries", "unit", "units stored in more than one spelling that MariaDB treated as one; the parent/child goal lookup matches units exactly from now on");

  return { report, plans };
}

/* Structure: the source must be what the target's baseline describes */

function buildPlan(sourceStructure: Structure, targetStructure: Structure, report: Report, options: Options): Plan {
  const copied = (structure: Structure) => [...structure.tables.keys()].filter(table => table !== MIGRATIONS_TABLE);
  const sourceTables = new Set(copied(sourceStructure));
  const targetTables = copied(targetStructure);

  for (const table of sourceTables) {
    if (!targetStructure.tables.has(table)) report.add(FindingLevel.Blocker, "structure", table, 1, "a source table the target does not have");
  }
  const absent = new Map<string, string[]>();
  for (const table of targetTables) {
    const sourceTable = sourceStructure.tables.get(table);
    const targetTable = targetStructure.tables.get(table);
    if (!sourceTable || !targetTable) {
      report.add(FindingLevel.Blocker, "structure", table, 1, "a target table the source does not have");
      continue;
    }
    for (const column of sourceTable.columns) {
      if (!targetTable.columns.some(candidate => candidate.name === column.name)) report.add(FindingLevel.Blocker, "structure", `${table}.${column.name}`, 1, "a source column the target does not have");
    }
    for (const column of targetTable.columns) {
      const sourceColumn = sourceTable.columns.find(candidate => candidate.name === column.name);
      const where = `${table}.${column.name}`;
      if (!sourceColumn) {
        if (options.allowOlderSource && (column.nullable || column.hasDefault)) {
          absent.set(table, [...(absent.get(table) ?? []), column.name]);
          report.add(FindingLevel.Change, "structure", where, 1, "the source does not have this column; it is left at its default (accepted: --allow-older-source)");
        }
        else {
          report.add(FindingLevel.Blocker, "structure", where, 1, "a target column the source does not have: the source is not at the current schema");
        }
        continue;
      }
      if (sourceColumn.kind !== column.kind) {
        report.add(FindingLevel.Blocker, "structure", where, 1, `the source holds ${sourceColumn.kind.toLowerCase()}, the target ${column.kind.toLowerCase()}`);
      }
      if (column.kind === ColumnKind.Enum && JSON.stringify(sourceColumn.labels) !== JSON.stringify(column.labels)) {
        report.add(FindingLevel.Blocker, "structure", where, 1, `enum labels differ: source ${JSON.stringify(sourceColumn.labels)}, target ${JSON.stringify(column.labels)}`);
      }
    }
    // Prisma's implicit many-to-many tables have a unique index on MariaDB and a primary key on PostgreSQL: the same columns either way
    if (sourceTable.primaryKey.length > 0 && JSON.stringify([...sourceTable.primaryKey].sort()) !== JSON.stringify([...targetTable.primaryKey].sort())) {
      report.add(FindingLevel.Blocker, "structure", table, 1, "the primary keys differ");
    }
  }

  // The same relations on both sides (names aside): otherwise the foreign-key checks above looked at the wrong ones
  const signature = (key: ForeignKey) => `${key.table}(${key.columns.join(",")})->${key.parentTable}(${key.parentColumns.join(",")})`;
  const sourceKeys = new Set(sourceStructure.foreignKeys.map(signature));
  const targetKeys = new Set(targetStructure.foreignKeys.map(signature));
  for (const key of targetKeys) if (!sourceKeys.has(key)) report.add(FindingLevel.Blocker, "structure", key, 1, "a foreign key of the target that the source does not enforce");
  for (const key of sourceKeys) if (!targetKeys.has(key)) report.add(FindingLevel.Blocker, "structure", key, 1, "a foreign key of the source that the target does not have");

  const copiedTables = targetTables.filter(table => !NOT_COPIED[table]);
  const foreignKeys = targetStructure.foreignKeys.filter(key => !NOT_COPIED[key.table]);
  return { order: loadOrder(copiedTables, foreignKeys), shapes: targetStructure.tables, absent, foreignKeys };
}

/** The target must be the baseline and nothing else: no rows anywhere, no unfinished migrations */
async function assertTargetReady(target: Target, structure: Structure, report: Report): Promise<void> {
  const [[encoding, collation, timeZone, version]] = await target.rows(
    "SELECT current_setting('server_encoding'), (SELECT datcollate FROM pg_database WHERE datname = current_database()), current_setting('TimeZone'), current_setting('server_version')");
  report.add(FindingLevel.Info, "target", target.label, 1, `PostgreSQL ${String(version)}, encoding ${String(encoding)}, collation ${String(collation)}, time zone ${String(timeZone)}`);
  if (encoding !== "UTF8") report.add(FindingLevel.Blocker, "target", target.label, 1, `the database encoding is ${String(encoding)}, not UTF8`);
  if (["C", "POSIX", "C.UTF-8", "C.utf8"].includes(String(collation))) {
    report.add(FindingLevel.Blocker, "target", target.label, 1, `the database collation is ${String(collation)}: names would sort in byte order. Create it with a linguistic collation (en_US.UTF-8)`);
  }
  if (!["UTC", "Etc/UTC", "GMT", "Etc/GMT"].includes(String(timeZone))) {
    report.add(FindingLevel.Change, "target", target.label, 1, `the time zone is ${String(timeZone)}, not UTC: column defaults (hand-written SQL) would store local time. Set it with ALTER DATABASE ... SET timezone = 'UTC'`);
  }

  if (!structure.tables.has(MIGRATIONS_TABLE)) {
    report.add(FindingLevel.Blocker, "target", MIGRATIONS_TABLE, 1, "no migration history: apply the baseline first (yarn prisma migrate deploy)");
  }
  else {
    const migrations = await target.rows(`SELECT migration_name, (finished_at IS NOT NULL AND rolled_back_at IS NULL)::text FROM ${postgresIdentifier(MIGRATIONS_TABLE)} ORDER BY started_at`);
    if (!migrations.some(([name, applied]) => name === BASELINE_MIGRATION && applied === "true")) {
      report.add(FindingLevel.Blocker, "target", MIGRATIONS_TABLE, 1, `the baseline ${BASELINE_MIGRATION} is not applied`);
    }
    const unfinished = migrations.filter(([, applied]) => applied !== "true");
    if (unfinished.length > 0) report.add(FindingLevel.Blocker, "target", MIGRATIONS_TABLE, unfinished.length, "migrations that did not finish");
  }

  for (const table of structure.tables.keys()) {
    if (table === MIGRATIONS_TABLE) continue;
    const [[rows]] = await target.rows(`SELECT COUNT(*)::text FROM ${postgresIdentifier(table)}`);
    if (Number(rows) > 0) report.add(FindingLevel.Blocker, "target not empty", table, Number(rows), "rows already in the target; the copy only goes into an empty database");
  }
}

/* Copy */

type TableResult = { table: string, digest: RowDigest, ms: number };
/** What the app-driver check compares against: built from the source while it streams */
type AppDriverExpectation = { days: RowDigest, timestamps: Map<string, RowDigest> };

function newExpectation(): AppDriverExpectation {
  return { days: new RowDigest(), timestamps: new Map(TIMESTAMP_SAMPLES.map(table => [table, new RowDigest()])) };
}

/** Feeds the app-driver expectation from one source row */
function expectFromRow(expectation: AppDriverExpectation, table: string, columns: Column[], row: (string | number | boolean | null)[]): void {
  const value = (name: string) => row[columns.findIndex(column => column.name === name)];
  if (table === "DateRecords") expectation.days.add([value("data_series_id"), value("timestamp"), value("value")]);
  const sample = expectation.timestamps.get(table);
  if (sample) sample.add([value("id"), isoInstant(value("created_at")), isoInstant(value("updated_at"))]);
}

/** `YYYY-MM-DD HH:MM:SS.mmm` (UTC wall clock) as the ISO instant a JS Date prints */
function isoInstant(value: string | number | boolean | null): string {
  return `${String(value).replace(" ", "T")}Z`;
}

async function insertRows(target: Target, table: string, columns: Column[], rows: (string | number | boolean | null)[][]): Promise<void> {
  if (rows.length === 0) return;
  const arrays = columns.map((_column, index) => rows.map(row => row[index]));
  await target.client.query(
    `INSERT INTO ${postgresIdentifier(table)} (${columns.map(column => postgresIdentifier(column.name)).join(", ")})`
    + ` SELECT * FROM unnest(${columns.map((column, index) => `$${index + 1}::${postgresArrayCast(column)}`).join(", ")})`,
    arrays,
  );
}

async function copyTable(source: Source, target: Target, plan: Plan, table: string, expectation: AppDriverExpectation): Promise<TableResult> {
  const start = performance.now();
  const columns = copiedColumns(plan, table);
  const shape = plan.shapes.get(table);
  if (!shape) throw new Error(`No shape for ${table}`);
  const deferred = selfReferences(table, plan.foreignKeys);
  for (const name of deferred) {
    if (!columns.find(column => column.name === name)?.nullable) throw new Error(`${table}.${name} refers to its own table but is not nullable; it cannot be filled in a second pass`);
  }
  const deferredIndexes = deferred.map(name => columns.findIndex(column => column.name === name));
  const keyColumns = shape.primaryKey.map(name => columns.find(column => column.name === name)).filter(column => column !== undefined);
  const keyIndexes = shape.primaryKey.map(name => columns.findIndex(column => column.name === name));

  const digest = new RowDigest();
  /** Per self-referencing column: the rows that have a value for it, as [key..., value] */
  const secondPass = deferred.map(() => [] as (string | number | boolean | null)[][]);
  let batch: (string | number | boolean | null)[][] = [];
  for await (const row of sourceRows(source, plan, table)) {
    digest.add(row);
    expectFromRow(expectation, table, columns, row);
    const written = [...row];
    for (const [position, index] of deferredIndexes.entries()) {
      if (row[index] !== null) secondPass[position].push([...keyIndexes.map(keyIndex => row[keyIndex]), row[index]]);
      written[index] = null;
    }
    batch.push(written);
    if (batch.length >= BATCH_ROWS) {
      await insertRows(target, table, columns, batch);
      batch = [];
    }
  }
  await insertRows(target, table, columns, batch);

  // References within the table, now that every row exists
  for (const [position, name] of deferred.entries()) {
    const column = columns[deferredIndexes[position]];
    const rows = secondPass[position];
    for (let offset = 0; offset < rows.length; offset += BATCH_ROWS) {
      const slice = rows.slice(offset, offset + BATCH_ROWS);
      const arrays = [...keyColumns, column].map((_column, index) => slice.map(row => row[index]));
      const values = [...keyColumns.map((keyColumn, index) => `$${index + 1}::${postgresArrayCast(keyColumn)}`), `$${keyColumns.length + 1}::${postgresArrayCast(column)}`];
      const aliases = [...keyColumns.map((_keyColumn, index) => `k${index}`), "v"];
      await target.client.query(
        `UPDATE ${postgresIdentifier(table)} AS t SET ${postgresIdentifier(name)} = s.v FROM unnest(${values.join(", ")}) AS s(${aliases.join(", ")})`
        + ` WHERE ${keyColumns.map((keyColumn, index) => `t.${postgresIdentifier(keyColumn.name)} = s.k${index}`).join(" AND ")}`,
        arrays,
      );
    }
  }
  return { table, digest, ms: performance.now() - start };
}

/* Verify */

type Comparison = { table: string, source: RowDigest, target: RowDigest };

function printComparisons(comparisons: Comparison[]): number {
  let differences = 0;
  say("\nRows and checksums per table (source | target)");
  for (const { table, source, target } of comparisons) {
    const same = source.equals(target);
    if (!same) differences++;
    say(`  ${same ? "same" : "DIFF"}  ${table.padEnd(26)} ${String(source.rows).padStart(8)} | ${String(target.rows).padStart(8)}   ${source.checksum.slice(0, 16)} | ${target.checksum.slice(0, 16)}`);
  }
  return differences;
}

async function targetDigest(target: Target, plan: Plan, table: string): Promise<RowDigest> {
  const digest = new RowDigest();
  for (const row of await targetRows(target, plan, table)) digest.add(row);
  return digest;
}

/**
 * Per column, totals that each database computes by itself (see `columnTotals`). The normalised
 * columns are left out: their bytes change on purpose, and the row checksums cover them.
 */
async function compareNativeTotals(source: Source, target: Target, plan: Plan): Promise<number> {
  let differences = 0;
  let compared = 0;
  say("\nTotals computed by each database itself, per column");
  for (const table of plan.order) {
    const totals = copiedColumns(plan, table)
      .filter(column => !normaliserFor(table, column.name))
      .flatMap(column => columnTotals(column).map(total => ({ column: column.name, ...total })));
    if (totals.length === 0) continue;
    const [fromSource] = await source.read(`SELECT ${totals.map(total => total.mariadb).join(", ")} FROM ${mariadbIdentifier(table)}`);
    const [fromTarget] = await target.rows(`SELECT ${totals.map(total => total.postgres).join(", ")} FROM ${postgresIdentifier(table)}`);
    const different = totals.filter((total, index) => !sameTotal(total.comparison, fromSource[index] === null ? null : String(fromSource[index]), fromTarget[index]));
    compared += totals.length;
    differences += different.length;
    for (const total of different) {
      const index = totals.indexOf(total);
      say(`  DIFF  ${table}.${total.column} ${total.label}: ${String(fromSource[index])} | ${String(fromTarget[index])}`);
    }
  }
  say(`  ${differences === 0 ? "same" : "DIFF"}  ${compared} totals over ${plan.order.length} tables, ${differences} different`);
  return differences;
}

/** `Recipes.recipe` compared document by document, as text */
async function compareRecipes(source: Source, target: Target): Promise<number> {
  const stored = new Map((await target.rows('SELECT "id", "recipe"::text FROM "Recipes"')).map(([id, text]) => [String(id), text]));
  let different = 0;
  let rows = 0;
  const listed: string[] = [];
  for await (const [id, text] of source.stream("SELECT `id`, CAST(`recipe` AS CHAR) FROM `Recipes`")) {
    rows++;
    if (stored.get(String(id)) !== text) {
      different++;
      if (listed.length < LISTED_ROWS) listed.push(String(id));
    }
  }
  say(`\nRecipes.recipe as text: ${rows} on the source, ${stored.size} on the target, ${different} different`);
  for (const id of listed) say(`      Recipes ${id}`);
  return different + (rows === stored.size ? 0 : 1);
}

/**
 * Reads the copied days and timestamps back through the app's own client (Prisma with the pg
 * adapter) in this process' time zone and compares them with what the source holds: every
 * `DateRecords.timestamp` must be UTC midnight of the stored day, every sampled timestamp the same
 * instant. This is the date round trip on the real data, read-only.
 */
async function appDriverCheck(targetUrl: string, expectation: AppDriverExpectation): Promise<number> {
  const prisma = new PrismaClient(makePostgresAdapter(targetUrl));
  let differences = 0;
  try {
    const days = new RowDigest();
    let notMidnight = 0;
    const seriesIds = (await prisma.dataSeries.findMany({ select: { id: true } })).map(series => series.id);
    for (let offset = 0; offset < seriesIds.length; offset += 500) {
      for (const record of await prisma.dateRecords.findMany({ where: { data_series_id: { in: seriesIds.slice(offset, offset + 500) } } })) {
        const iso = record.timestamp.toISOString();
        if (!iso.endsWith("T00:00:00.000Z")) notMidnight++;
        days.add([record.data_series_id, iso.slice(0, 10), record.value]);
      }
    }
    const daysSame = days.equals(expectation.days) && notMidnight === 0;
    if (!daysSame) differences++;
    say(`\nThrough the app's driver (process TZ=${process.env.TZ ?? "(unset)"}, offset now ${-new Date().getTimezoneOffset()} min)`);
    say(`  ${daysSame ? "same" : "DIFF"}  DateRecords (series, day, value)  ${expectation.days.rows} | ${days.rows}   ${expectation.days.checksum.slice(0, 16)} | ${days.checksum.slice(0, 16)}   not UTC midnight: ${notMidnight}`);

    const readers: Record<(typeof TIMESTAMP_SAMPLES)[number], () => Promise<{ id: string, created_at: Date, updated_at: Date }[]>> = {
      AccessControls: () => prisma.accessControls.findMany({ select: { id: true, created_at: true, updated_at: true } }),
      Actions: () => prisma.actions.findMany({ select: { id: true, created_at: true, updated_at: true } }),
      Comments: () => prisma.comments.findMany({ select: { id: true, created_at: true, updated_at: true } }),
      DataSeries: () => prisma.dataSeries.findMany({ select: { id: true, created_at: true, updated_at: true } }),
      Goals: () => prisma.goals.findMany({ select: { id: true, created_at: true, updated_at: true } }),
      RoadmapIterations: () => prisma.roadmapIterations.findMany({ select: { id: true, created_at: true, updated_at: true } }),
      Roadmaps: () => prisma.roadmaps.findMany({ select: { id: true, created_at: true, updated_at: true } }),
    };
    for (const table of TIMESTAMP_SAMPLES) {
      const digest = new RowDigest();
      for (const row of await readers[table]()) digest.add([row.id, row.created_at.toISOString(), row.updated_at.toISOString()]);
      const expected = expectation.timestamps.get(table) ?? new RowDigest();
      const same = digest.equals(expected);
      if (!same) differences++;
      say(`  ${same ? "same" : "DIFF"}  ${`${table} (id, created_at, updated_at)`.padEnd(48)} ${expected.rows} | ${digest.rows}`);
    }
  }
  finally {
    await prisma.$disconnect();
  }
  return differences;
}

/* Commands */

class Usage extends Error { }

type Options = { mode: string, sourceUrl?: string, targetUrl?: string, allowOlderSource: boolean, showValues: boolean };

function parseOptions(argv: string[]): Options {
  const value = (flag: string) => {
    const index = argv.indexOf(flag);
    if (index === -1) return undefined;
    if (index + 1 >= argv.length) throw new Usage(`${flag} needs a value`);
    return argv[index + 1];
  };
  const known = ["--source", "--target", "--allow-older-source", "--show-values"];
  const unknown = argv.filter((arg, index) => arg.startsWith("--") ? !known.includes(arg) : index > 0 && !["--source", "--target"].includes(argv[index - 1]));
  if (unknown.length > 0) throw new Usage(`Unknown argument: ${unknown.join(" ")}`);
  return {
    mode: argv[0] ?? "",
    sourceUrl: value("--source") ?? process.env.COPY_SOURCE_MARIADB_URL,
    targetUrl: value("--target") ?? process.env.COPY_TARGET_POSTGRES_URL,
    allowOlderSource: argv.includes("--allow-older-source"),
    showValues: argv.includes("--show-values"),
  };
}

async function runPreflight(options: Options): Promise<number> {
  if (!options.sourceUrl) throw new Usage("preflight needs the source: --source <mysql url> or COPY_SOURCE_MARIADB_URL");
  const source = await Source.open(options.sourceUrl);
  try {
    const start = performance.now();
    say(`Preflight of ${source.label} (read-only; nothing is written anywhere)`);
    const { report } = await preflight(source, await source.structure(), options);
    report.print();
    say(`\nPreflight took ${seconds(start)}: ${report.count(FindingLevel.Blocker)} blockers, ${report.count(FindingLevel.Change)} changes`);
    return report.count(FindingLevel.Blocker) > 0 ? 2 : 0;
  }
  finally {
    await source.close();
  }
}

async function runCopy(options: Options): Promise<number> {
  if (!options.sourceUrl || !options.targetUrl) throw new Usage("copy needs both ends: --source/COPY_SOURCE_MARIADB_URL and --target/COPY_TARGET_POSTGRES_URL");
  const source = await Source.open(options.sourceUrl);
  const target = await Target.open(options.targetUrl);
  try {
    const start = performance.now();
    say(`Copy ${source.label} (MariaDB, read-only) -> ${target.label} (PostgreSQL)`);
    const sourceStructure = await source.structure();
    const targetStructure = await target.structure();

    const { report } = await preflight(source, sourceStructure, options);
    await assertTargetReady(target, targetStructure, report);
    const plan = buildPlan(sourceStructure, targetStructure, report, options);
    report.print();
    say(`\nPreflight took ${seconds(start)}`);
    if (report.count(FindingLevel.Blocker) > 0) {
      say(`\n${report.count(FindingLevel.Blocker)} blockers: nothing was written to the target.`);
      return 2;
    }

    const copyStart = performance.now();
    const expectation = newExpectation();
    const results: TableResult[] = [];
    let differences = 0;
    await target.client.query("BEGIN");
    try {
      say("\nCopying");
      for (const table of plan.order) {
        const result = await copyTable(source, target, plan, table, expectation);
        results.push(result);
        say(`  ${table.padEnd(26)} ${String(result.digest.rows).padStart(8)} rows  ${(result.ms / 1000).toFixed(1).padStart(6)} s`);
      }
      say(`Copied ${results.reduce((sum, result) => sum + result.digest.rows, 0)} rows in ${seconds(copyStart)}`);

      // Compared before anything is committed: a difference leaves the target empty
      const verifyStart = performance.now();
      const comparisons: Comparison[] = [];
      for (const result of results) comparisons.push({ table: result.table, source: result.digest, target: await targetDigest(target, plan, result.table) });
      differences += printComparisons(comparisons);
      differences += await compareNativeTotals(source, target, plan);
      differences += await compareRecipes(source, target);
      for (const table of Object.keys(NOT_COPIED)) {
        const [[rows]] = await target.rows(`SELECT COUNT(*)::text FROM ${postgresIdentifier(table)}`);
        if (Number(rows) > 0) differences++;
      }
      say(`Compared in ${seconds(verifyStart)}`);
      if (differences > 0) {
        await target.client.query("ROLLBACK");
        say(`\n${differences} differences: rolled back, the target is empty again.`);
        return 1;
      }
      await target.client.query("COMMIT");
    }
    catch (error) {
      await target.client.query("ROLLBACK").catch(() => undefined);
      say("\nThe copy failed and was rolled back: the target is empty again.");
      throw error;
    }

    const driverDifferences = await appDriverCheck(options.targetUrl, expectation);
    say(`\nTotal ${seconds(start)}.`);
    if (driverDifferences > 0) {
      say("The copy is committed, but dates do not read back through the app's driver as stored. Do not go live on this database.");
      return 1;
    }
    say("The copy is committed and verified.");
    return 0;
  }
  finally {
    await Promise.all([source.close(), target.close()]);
  }
}

async function runVerify(options: Options): Promise<number> {
  if (!options.sourceUrl || !options.targetUrl) throw new Usage("verify needs both ends: --source/COPY_SOURCE_MARIADB_URL and --target/COPY_TARGET_POSTGRES_URL");
  const source = await Source.open(options.sourceUrl);
  const target = await Target.open(options.targetUrl);
  try {
    const start = performance.now();
    say(`Verify ${target.label} (PostgreSQL) against ${source.label} (MariaDB); nothing is written anywhere`);
    // One snapshot of the target too
    await target.client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const report = new Report();
    const plan = buildPlan(await source.structure(), await target.structure(), report, options);
    if (report.count(FindingLevel.Blocker) > 0) {
      report.print();
      return 2;
    }

    const expectation = newExpectation();
    const comparisons: Comparison[] = [];
    for (const table of plan.order) {
      const columns = copiedColumns(plan, table);
      const digest = new RowDigest();
      for await (const row of sourceRows(source, plan, table)) {
        digest.add(row);
        expectFromRow(expectation, table, columns, row);
      }
      comparisons.push({ table, source: digest, target: await targetDigest(target, plan, table) });
    }
    let differences = printComparisons(comparisons);
    differences += await compareNativeTotals(source, target, plan);
    differences += await compareRecipes(source, target);
    await target.client.query("ROLLBACK");
    differences += await appDriverCheck(options.targetUrl, expectation);
    say(`\nVerified in ${seconds(start)}: ${differences === 0 ? "the target holds the source's data" : `${differences} differences`}.`);
    return differences === 0 ? 0 : 1;
  }
  finally {
    await Promise.all([source.close(), target.close()]);
  }
}

async function main(): Promise<number> {
  const options = parseOptions(process.argv.slice(2));
  if (options.mode === "preflight") return runPreflight(options);
  if (options.mode === "copy") return runCopy(options);
  if (options.mode === "verify") return runVerify(options);
  throw new Usage("Say what to do: preflight, copy or verify (see the head of this file)");
}

main().then(
  (status) => { process.exit(status); },
  (error: unknown) => {
    if (error instanceof Usage) {
      console.error(error.message);
      process.exit(2);
    }
    if (error instanceof UncopyableValue) {
      // Names its table, column and row, never the value
      console.error(error.message);
    }
    else if (error instanceof pg.DatabaseError && !process.argv.includes("--show-values")) {
      // PostgreSQL quotes the offending row in `detail`; that stays out of the output unless asked for
      console.error(`PostgreSQL refused a statement: ${error.message} (code ${error.code ?? "?"}${error.table ? `, table ${error.table}` : ""}${error.constraint ? `, constraint ${error.constraint}` : ""}). Run again with --show-values to see the row.`);
    }
    else {
      console.error(error);
    }
    process.exit(1);
  },
);
