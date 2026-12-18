/**
 * PostgreSQL literals for the scripts that emit a SQL file to review and run by hand
 * (see docs/context/schema-and-migrations.md, "Bulk writes").
 *
 * The generators were written for MariaDB, where a backslash inside '...' is an escape character.
 * In PostgreSQL it is an ordinary character (`standard_conforming_strings`, on by default), so
 * MariaDB-style escaping is still valid SQL there but stores doubled backslashes and a literal
 * `\n`: silent corruption of indicator paths ("Key\Transport\...") and recipe JSON. Hence one
 * place that knows the dialect.
 */

/**
 * A string literal that reads back as exactly `value`, on one line, whatever the server's
 * `standard_conforming_strings` setting is: plain '...' when nothing needs escaping, otherwise an
 * escape string (E'...'), whose backslash sequences are always interpreted.
 */
export function sqlString(value: string | null): string {
  if (value === null) return "NULL";
  if (value.includes("\0")) throw new Error("PostgreSQL text cannot hold a NUL character");
  const quoted = value.replace(/'/g, "''");
  if (!/[\\\n\r\t]/.test(value)) return `'${quoted}'`;
  return `E'${quoted.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t")}'`;
}

export function sqlNumber(value: number | null): string {
  if (value === null) return "NULL";
  if (!Number.isFinite(value)) throw new Error(`Not a storable number: ${value}`);
  return String(value);
}

/** A calendar day for a `DATE` column, from the app's ISO UTC-midnight date strings */
export function sqlDate(isoIsh: string): string {
  return sqlString(new Date(isoIsh).toISOString().slice(0, 10));
}

/** A `boolean` column takes no 0 or 1 */
export function sqlBoolean(value: boolean): string {
  return value ? "TRUE" : "FALSE";
}

/** A quoted identifier. Always quote: the tables are mixed case, and `order` is a reserved word. */
export function sqlIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * The current time for the `timestamp(3)` (without time zone) columns, which hold UTC wall-clock
 * time as Prisma writes it. A bare `now()` would be stored in the database's own time zone.
 */
export const SQL_UTC_NOW = "(now() AT TIME ZONE 'UTC')";

export const SQL_BEGIN = "BEGIN;";
export const SQL_COMMIT = "COMMIT;";
