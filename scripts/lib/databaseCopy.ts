/**
 * The pure half of the MariaDB → PostgreSQL copy (scripts/maintenance/copy-mariadb-to-postgres.ts):
 * how a column's values are read on each side, written to the target and compared, in which order
 * tables load, and what normalising e-mail addresses and org domains would do.
 *
 * Nothing here talks to a database.
 */
import { createHash } from "node:crypto";

/** What a column holds, as far as copying and comparing it goes */
export const ColumnKind = {
  Text: "TEXT",
  Boolean: "BOOLEAN",
  Integer: "INTEGER",
  Double: "DOUBLE",
  Date: "DATE",
  Timestamp: "TIMESTAMP",
  Json: "JSON",
  Enum: "ENUM",
} as const;
export type ColumnKind = (typeof ColumnKind)[keyof typeof ColumnKind];

export type Column = {
  name: string;
  kind: ColumnKind;
  nullable: boolean;
  /** Enum columns: the labels, in declaration order */
  labels?: string[];
  /** Target enum columns: the name of the PostgreSQL type */
  enumType?: string;
  hasDefault?: boolean;
};

export type ForeignKey = {
  name: string;
  table: string;
  columns: string[];
  parentTable: string;
  parentColumns: string[];
};

/** A value as a driver hands it over; everything else is a bug in the select list */
export type RawValue = string | number | boolean | bigint | null;

/* MariaDB */

export function mariadbIdentifier(name: string): string {
  return `\`${name.replace(/`/g, "``")}\``;
}

/** The kind of a MariaDB column from information_schema.COLUMNS; `isJson` for a longtext with a json_valid check */
export function mariadbColumnKind(dataType: string, columnType: string, isJson: boolean): ColumnKind {
  const type = dataType.toLowerCase();
  if (isJson) return ColumnKind.Json;
  if (["varchar", "char", "text", "tinytext", "mediumtext", "longtext"].includes(type)) return ColumnKind.Text;
  if (type === "tinyint" && columnType.toLowerCase().startsWith("tinyint(1)")) return ColumnKind.Boolean;
  if (["tinyint", "smallint", "mediumint", "int", "bigint"].includes(type)) return ColumnKind.Integer;
  if (type === "double" || type === "float") return ColumnKind.Double;
  if (type === "date") return ColumnKind.Date;
  if (type === "datetime" || type === "timestamp") return ColumnKind.Timestamp;
  if (type === "enum") return ColumnKind.Enum;
  throw new Error(`No rule for copying a MariaDB column of type ${columnType}`);
}

/** `enum('A','B''C')` → ["A", "B'C"] */
export function mariadbEnumLabels(columnType: string): string[] {
  const body = /^enum\((.*)\)$/i.exec(columnType.trim())?.[1];
  if (body === undefined) throw new Error(`Not an enum column type: ${columnType}`);
  return [...body.matchAll(/'((?:[^']|'')*)'/g)].map(match => match[1].replace(/''/g, "'"));
}

/**
 * The select expression that reads a column from MariaDB in a form that does not depend on the
 * driver or on any time zone: days and timestamps as text exactly as stored, JSON as its text.
 */
export function mariadbSelect(column: Column): string {
  const name = mariadbIdentifier(column.name);
  if (column.kind === ColumnKind.Date) return `DATE_FORMAT(${name}, '%Y-%m-%d')`;
  if (column.kind === ColumnKind.Timestamp) return `DATE_FORMAT(${name}, '%Y-%m-%d %H:%i:%s.%f')`;
  if (column.kind === ColumnKind.Json || column.kind === ColumnKind.Enum) return `CAST(${name} AS CHAR)`;
  return name;
}

/* PostgreSQL */

export function postgresIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

const POSTGRES_KINDS: Record<string, ColumnKind> = {
  "text": ColumnKind.Text,
  "character varying": ColumnKind.Text,
  "character": ColumnKind.Text,
  "boolean": ColumnKind.Boolean,
  "smallint": ColumnKind.Integer,
  "integer": ColumnKind.Integer,
  "bigint": ColumnKind.Integer,
  "double precision": ColumnKind.Double,
  "real": ColumnKind.Double,
  "date": ColumnKind.Date,
  "timestamp without time zone": ColumnKind.Timestamp,
  "json": ColumnKind.Json,
  "jsonb": ColumnKind.Json,
  "user-defined": ColumnKind.Enum,
};

/** The kind of a PostgreSQL column from information_schema.columns */
export function postgresColumnKind(dataType: string): ColumnKind {
  const kind = POSTGRES_KINDS[dataType.toLowerCase()] as ColumnKind | undefined;
  if (!kind) throw new Error(`No rule for copying into a PostgreSQL column of type ${dataType}`);
  return kind;
}

/** The select expression that reads a column from PostgreSQL as text, in the same form as `mariadbSelect` */
export function postgresSelect(column: Column): string {
  const name = postgresIdentifier(column.name);
  // Milliseconds always written out, so the text does not depend on trailing zeros
  if (column.kind === ColumnKind.Timestamp) return `to_char(${name}, 'YYYY-MM-DD HH24:MI:SS.MS')`;
  if (column.kind === ColumnKind.Date) return `to_char(${name}, 'YYYY-MM-DD')`;
  return `${name}::text`;
}

const ARRAY_CASTS: Record<Exclude<ColumnKind, typeof ColumnKind.Enum>, string> = {
  [ColumnKind.Text]: "text[]",
  [ColumnKind.Boolean]: "boolean[]",
  [ColumnKind.Integer]: "bigint[]",
  [ColumnKind.Double]: "double precision[]",
  [ColumnKind.Date]: "date[]",
  [ColumnKind.Timestamp]: "timestamp(3) without time zone[]",
  [ColumnKind.Json]: "json[]",
};

/**
 * The array type one column's values are sent as (`INSERT ... SELECT * FROM unnest($1::text[], ...)`).
 * Days, timestamps, JSON and enum labels travel as text and are cast by the server, so no driver
 * and no time zone setting gets to interpret them.
 */
export function postgresArrayCast(column: Column): string {
  if (column.kind === ColumnKind.Enum) {
    if (!column.enumType) throw new Error(`Enum column ${column.name} without a type name`);
    return `${postgresIdentifier(column.enumType)}[]`;
  }
  return ARRAY_CASTS[column.kind];
}

/* Values */

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SOURCE_TIMESTAMP = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\.(\d{3})(\d{3})$/;
const TARGET_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/;

export class UncopyableValue extends Error { }

function bad(column: Column, value: unknown, why: string): never {
  // Never the value itself: it may be personal data
  throw new UncopyableValue(`${column.name} (${column.kind.toLowerCase()}, got ${value === null ? "null" : typeof value}): ${why}`);
}

/**
 * A value read from MariaDB (through `mariadbSelect`) in the one form the rest of the copy uses:
 * text as it is, booleans as booleans, numbers as numbers, days as `YYYY-MM-DD`, timestamps as
 * `YYYY-MM-DD HH:MM:SS.mmm`, JSON as its text, enums as their label. Throws on anything PostgreSQL
 * would refuse or silently change.
 */
export function fromMariadb(column: Column, value: RawValue): string | number | boolean | null {
  if (value === null) {
    if (!column.nullable) bad(column, value, "null in a column that is not nullable");
    return null;
  }
  const kind = column.kind;
  if (kind === ColumnKind.Text) {
    if (typeof value !== "string") return bad(column, value, "expected text");
    if (value.includes("\0")) bad(column, value, "holds a NUL character, which PostgreSQL text cannot store");
    return value;
  }
  if (kind === ColumnKind.Boolean) {
    if (value === true || value === 1 || value === 1n) return true;
    if (value === false || value === 0 || value === 0n) return false;
    return bad(column, value, "a boolean column holding something other than 0 or 1");
  }
  if (kind === ColumnKind.Integer) {
    const number = typeof value === "bigint" ? Number(value) : value;
    if (typeof number !== "number" || !Number.isSafeInteger(number)) return bad(column, value, "expected an integer");
    return number;
  }
  if (kind === ColumnKind.Double) {
    if (typeof value !== "number" || !Number.isFinite(value)) return bad(column, value, "expected a finite number");
    return value;
  }
  if (kind === ColumnKind.Date) {
    if (typeof value !== "string" || !DAY.test(value) || /^0000|-00/.test(value)) return bad(column, value, "not a calendar day");
    return value;
  }
  if (kind === ColumnKind.Timestamp) {
    const parts = typeof value === "string" ? SOURCE_TIMESTAMP.exec(value) : null;
    if (!parts || /^0000|-00/.test(parts[1])) return bad(column, value, "not a timestamp");
    if (parts[3] !== "000") bad(column, value, "has more than millisecond precision, which the target column would round");
    return `${parts[1]}.${parts[2]}`;
  }
  if (kind === ColumnKind.Json) {
    if (typeof value !== "string") return bad(column, value, "expected the JSON text");
    if (value.includes("\0")) bad(column, value, "holds a NUL character");
    try { JSON.parse(value); }
    catch { bad(column, value, "is not valid JSON"); }
    return value;
  }
  // Enum
  if (typeof value !== "string") return bad(column, value, "expected the enum label");
  if (column.labels && !column.labels.includes(value)) bad(column, value, value === "" ? "the empty enum value MariaDB stores for an invalid label" : "a label the enum does not have");
  return value;
}

/** A value read from PostgreSQL as text (through `postgresSelect`), in the same form as `fromMariadb` gives */
export function fromPostgres(column: Column, value: string | null): string | number | boolean | null {
  if (value === null) return null;
  const kind = column.kind;
  if (kind === ColumnKind.Boolean) {
    if (value === "true" || value === "t") return true;
    if (value === "false" || value === "f") return false;
    return bad(column, value, "not a boolean");
  }
  if (kind === ColumnKind.Integer || kind === ColumnKind.Double) {
    const number = Number(value);
    if (value.trim() === "" || Number.isNaN(number)) bad(column, value, "not a number");
    return number;
  }
  if (kind === ColumnKind.Timestamp && !TARGET_TIMESTAMP.test(value)) bad(column, value, "not a timestamp");
  if (kind === ColumnKind.Date && !DAY.test(value)) bad(column, value, "not a calendar day");
  return value;
}

/* Comparing tables */

const DIGEST_MODULUS = 1n << 256n;

/**
 * A checksum over a set of rows that does not depend on their order: the number of rows and the sum
 * of each row's SHA-256. Two sides agree when both numbers do. (Rows are unique by primary key, so
 * a sum cannot hide a swapped pair.)
 */
export class RowDigest {
  rows = 0;
  private sum = 0n;

  add(values: readonly (string | number | boolean | null)[]): void {
    // JSON keeps null, "null", 1 and "1" apart; numbers print in their shortest exact form
    const hash = createHash("sha256").update(JSON.stringify(values)).digest("hex");
    this.sum = (this.sum + BigInt(`0x${hash}`)) % DIGEST_MODULUS;
    this.rows++;
  }

  get checksum(): string {
    return this.sum.toString(16).padStart(64, "0");
  }

  equals(other: RowDigest): boolean {
    return this.rows === other.rows && this.checksum === other.checksum;
  }
}

/* Totals each database computes itself */

export const TotalComparison = {
  /** Whole numbers as text: must be identical */
  Exact: "EXACT",
  /** A float printed by each database: must parse to the same number */
  Number: "NUMBER",
  /** A sum of floats, which depends on the order of addition: must agree to nine digits */
  Approximate: "APPROXIMATE",
} as const;
export type TotalComparison = (typeof TotalComparison)[keyof typeof TotalComparison];

export type ColumnTotal = { label: string, mariadb: string, postgres: string, comparison: TotalComparison };

/**
 * Aggregates over one column that both databases can compute natively and that must come out the
 * same: how many values, and a total that depends on every value (bytes of text, sum of integers,
 * days and milliseconds since 1970). A second witness next to the row checksums, which pass through
 * this script's own reading of the source: these never leave the databases until they are totals.
 */
export function columnTotals(column: Column): ColumnTotal[] {
  const m = mariadbIdentifier(column.name);
  const p = postgresIdentifier(column.name);
  const exact = (label: string, mariadb: string, postgres: string): ColumnTotal => ({
    label, mariadb: `CAST(COALESCE(${mariadb}, 0) AS CHAR)`, postgres: `COALESCE(${postgres}, 0)::text`, comparison: TotalComparison.Exact,
  });
  const totals = [exact("values", `COUNT(${m})`, `COUNT(${p})`)];
  const kind = column.kind;
  if (kind === ColumnKind.Text) totals.push(exact("bytes", `SUM(LENGTH(${m}))`, `SUM(octet_length(${p}))`));
  if (kind === ColumnKind.Json || kind === ColumnKind.Enum) totals.push(exact("bytes", `SUM(LENGTH(CAST(${m} AS CHAR)))`, `SUM(octet_length(${p}::text))`));
  if (kind === ColumnKind.Integer) totals.push(exact("sum", `SUM(${m})`, `SUM(${p}::bigint)`));
  if (kind === ColumnKind.Boolean) totals.push(exact("true", `SUM(${m})`, `COUNT(*) FILTER (WHERE ${p})`));
  if (kind === ColumnKind.Date) totals.push(exact("days since 1970", `SUM(DATEDIFF(${m}, '1970-01-01'))`, `SUM(${p} - DATE '1970-01-01')`));
  if (kind === ColumnKind.Timestamp) {
    totals.push(exact(
      "milliseconds since 1970",
      `SUM(TIMESTAMPDIFF(SECOND, '1970-01-01 00:00:00', ${m}) * 1000 + MICROSECOND(${m}) DIV 1000)`,
      `SUM((EXTRACT(EPOCH FROM ${p}) * 1000)::bigint)`,
    ));
  }
  if (kind === ColumnKind.Double) {
    totals.push({ label: "smallest", mariadb: `CAST(MIN(${m}) AS CHAR)`, postgres: `MIN(${p})::text`, comparison: TotalComparison.Number });
    totals.push({ label: "largest", mariadb: `CAST(MAX(${m}) AS CHAR)`, postgres: `MAX(${p})::text`, comparison: TotalComparison.Number });
    totals.push({ label: "sum", mariadb: `CAST(SUM(${m}) AS CHAR)`, postgres: `SUM(${p})::text`, comparison: TotalComparison.Approximate });
  }
  return totals;
}

/** Whether two totals, as each database printed them, are the same under the total's comparison */
export function sameTotal(comparison: TotalComparison, mariadb: string | null, postgres: string | null): boolean {
  if (mariadb === null || postgres === null) return mariadb === postgres;
  if (comparison === TotalComparison.Exact) {
    // MariaDB prints a decimal sum, PostgreSQL an integer: compare the whole numbers
    const whole = (text: string) => /^-?\d+(\.0*)?$/.test(text.trim()) ? BigInt(text.trim().replace(/\..*$/, "")) : null;
    const [a, b] = [whole(mariadb), whole(postgres)];
    return a !== null && a === b;
  }
  const [a, b] = [Number(mariadb), Number(postgres)];
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  if (comparison === TotalComparison.Number) return a === b;
  return a === b || Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));
}

/* Load order */

/**
 * Tables in an order that satisfies the foreign keys: every table after all the tables it refers
 * to. References from a table to itself are left out (those columns are filled in a second pass).
 * Ties are broken by name, so the order is the same on every run.
 */
export function loadOrder(tables: readonly string[], foreignKeys: readonly ForeignKey[]): string[] {
  const remaining = new Set(tables);
  const parents = new Map<string, Set<string>>(tables.map(table => [table, new Set<string>()]));
  for (const key of foreignKeys) {
    if (key.table === key.parentTable || !remaining.has(key.table)) continue;
    if (!remaining.has(key.parentTable)) throw new Error(`${key.table} refers to ${key.parentTable}, which is not being copied (${key.name})`);
    parents.get(key.table)?.add(key.parentTable);
  }

  const order: string[] = [];
  while (remaining.size > 0) {
    const ready = [...remaining].filter(table => [...(parents.get(table) ?? [])].every(parent => !remaining.has(parent))).sort();
    if (ready.length === 0) throw new Error(`Foreign keys form a cycle among: ${[...remaining].sort().join(", ")}`);
    for (const table of ready) {
      order.push(table);
      remaining.delete(table);
    }
  }
  return order;
}

/** Columns of `table` that refer to `table` itself; they are written as NULL first and set afterwards */
export function selfReferences(table: string, foreignKeys: readonly ForeignKey[]): string[] {
  return [...new Set(foreignKeys.filter(key => key.table === table && key.parentTable === table).flatMap(key => key.columns))];
}

/* Normalisation */

/** An org's e-mail domain as the enrolment lookup asks for it: trimmed and lowercased */
export function normalizeDomain(raw: string): string {
  return raw.trim().toLowerCase();
}

/** What kind of difference normalising makes, without quoting the value */
export function describeChange(before: string, after: string): string {
  if (before.trim() !== before && before.trim().toLowerCase() === after) {
    return before.trim() === after ? "surrounding whitespace" : "surrounding whitespace and letter case";
  }
  if (before.toLowerCase() === after) return "letter case";
  return "more than case and whitespace (an address wrapped in a display name)";
}

export type NormalisedRow = {
  /** What identifies the row to an operator: its primary key, never the value */
  id: string;
  /** Rows may only collide within the same scope (e.g. the org of a guest invite); "" for a table-wide unique value */
  scope: string;
  before: string;
  after: string;
};

export type NormalisationPlan = {
  /** Rows whose stored value changes */
  changes: NormalisedRow[];
  /** Groups of rows that would end up with the same value in the same scope: the copy must not pick one */
  collisions: NormalisedRow[][];
};

/** What normalising a unique column does to its rows: which change, and which would become duplicates */
export function planNormalisation(rows: readonly { id: string, scope?: string, value: string | null }[], normalise: (value: string) => string): NormalisationPlan {
  const changes: NormalisedRow[] = [];
  const byResult = new Map<string, NormalisedRow[]>();
  for (const row of rows) {
    if (row.value === null) continue;
    const normalised: NormalisedRow = { id: row.id, scope: row.scope ?? "", before: row.value, after: normalise(row.value) };
    if (normalised.after !== normalised.before) changes.push(normalised);
    const key = JSON.stringify([normalised.scope, normalised.after]);
    byResult.set(key, [...(byResult.get(key) ?? []), normalised]);
  }
  return { changes, collisions: [...byResult.values()].filter(group => group.length > 1) };
}
