import { expect, test } from "playwright/test";

import {
  ColumnKind, RowDigest, TotalComparison, UncopyableValue, columnTotals, describeChange, fromMariadb, fromPostgres, loadOrder, mariadbColumnKind,
  mariadbEnumLabels, mariadbSelect, normalizeDomain, planNormalisation, postgresArrayCast, postgresColumnKind, postgresSelect, sameTotal, selfReferences,
} from "../../scripts/lib/databaseCopy";
import type { Column, ForeignKey, RawValue } from "../../scripts/lib/databaseCopy";
import { normalizeEmail } from "../../src/functions/email";

/*
 * The pure half of scripts/maintenance/copy-mariadb-to-postgres.ts: how values are carried from
 * MariaDB to PostgreSQL and compared, the load order, and what normalising unique values does.
 * The copy itself is rehearsed against real databases; see docs/context/postgres-cutover.md.
 */

const column = (kind: ColumnKind, extra: Partial<Column> = {}): Column => ({ name: "c", kind, nullable: true, ...extra });

test.describe("column kinds", () => {
  test("mariadb types map to kinds; a longtext with a json check is json; tinyint(1) is a boolean", () => {
    expect(mariadbColumnKind("varchar", "varchar(191)", false)).toBe(ColumnKind.Text);
    expect(mariadbColumnKind("tinytext", "tinytext", false)).toBe(ColumnKind.Text);
    expect(mariadbColumnKind("longtext", "longtext", true)).toBe(ColumnKind.Json);
    expect(mariadbColumnKind("tinyint", "tinyint(1)", false)).toBe(ColumnKind.Boolean);
    expect(mariadbColumnKind("int", "int(11)", false)).toBe(ColumnKind.Integer);
    expect(mariadbColumnKind("double", "double", false)).toBe(ColumnKind.Double);
    expect(mariadbColumnKind("date", "date", false)).toBe(ColumnKind.Date);
    expect(mariadbColumnKind("datetime", "datetime(3)", false)).toBe(ColumnKind.Timestamp);
    expect(mariadbColumnKind("enum", "enum('A','B')", false)).toBe(ColumnKind.Enum);
    expect(() => mariadbColumnKind("blob", "blob", false)).toThrow();
  });

  test("postgres types map to the same kinds; an unknown type is refused rather than guessed", () => {
    expect(postgresColumnKind("text")).toBe(ColumnKind.Text);
    expect(postgresColumnKind("character varying")).toBe(ColumnKind.Text);
    expect(postgresColumnKind("timestamp without time zone")).toBe(ColumnKind.Timestamp);
    expect(postgresColumnKind("USER-DEFINED")).toBe(ColumnKind.Enum);
    expect(postgresColumnKind("json")).toBe(ColumnKind.Json);
    // A zoned timestamp would be converted on the way in: there is deliberately no rule for it
    expect(() => postgresColumnKind("timestamp with time zone")).toThrow();
  });

  test("enum labels are read from the column type", () => {
    expect(mariadbEnumLabels("enum('PARAGRAPH','DATE','SHORT')")).toEqual(["PARAGRAPH", "DATE", "SHORT"]);
    expect(mariadbEnumLabels("enum('it''s','b')")).toEqual(["it's", "b"]);
  });

  test("days, timestamps and json are read as text on both sides and cast by the target", () => {
    expect(mariadbSelect(column(ColumnKind.Date, { name: "timestamp" }))).toBe("DATE_FORMAT(`timestamp`, '%Y-%m-%d')");
    expect(mariadbSelect(column(ColumnKind.Json, { name: "recipe" }))).toBe("CAST(`recipe` AS CHAR)");
    expect(postgresSelect(column(ColumnKind.Timestamp, { name: "created_at" }))).toBe(`to_char("created_at", 'YYYY-MM-DD HH24:MI:SS.MS')`);
    expect(postgresSelect(column(ColumnKind.Json, { name: "recipe" }))).toBe(`"recipe"::text`);
    expect(postgresArrayCast(column(ColumnKind.Timestamp))).toBe("timestamp(3) without time zone[]");
    expect(postgresArrayCast(column(ColumnKind.Enum, { enumType: "OrgRole" }))).toBe(`"OrgRole"[]`);
    expect(() => postgresArrayCast(column(ColumnKind.Enum))).toThrow();
  });
});

test.describe("values", () => {
  test("a day and a timestamp keep their wall-clock text: nothing converts them", () => {
    expect(fromMariadb(column(ColumnKind.Date), "2020-01-01")).toBe("2020-01-01");
    // 02:30 on the night the clocks go forward does not exist as Swedish local time; it is UTC here
    expect(fromMariadb(column(ColumnKind.Timestamp), "2026-03-29 02:30:00.123000")).toBe("2026-03-29 02:30:00.123");
    expect(fromPostgres(column(ColumnKind.Timestamp), "2026-03-29 02:30:00.123")).toBe("2026-03-29 02:30:00.123");
    expect(fromPostgres(column(ColumnKind.Date), "2020-01-01")).toBe("2020-01-01");
  });

  test("booleans and numbers come out the same from both sides", () => {
    expect(fromMariadb(column(ColumnKind.Boolean), 1)).toBe(true);
    expect(fromMariadb(column(ColumnKind.Boolean), 0)).toBe(false);
    expect(fromPostgres(column(ColumnKind.Boolean), "true")).toBe(true);
    expect(fromMariadb(column(ColumnKind.Integer), 42n)).toBe(42);
    expect(fromPostgres(column(ColumnKind.Integer), "42")).toBe(42);
    expect(fromMariadb(column(ColumnKind.Double), 1e-7)).toBe(fromPostgres(column(ColumnKind.Double), "1e-07"));
    expect(fromMariadb(column(ColumnKind.Double), 1e21)).toBe(fromPostgres(column(ColumnKind.Double), "1e+21"));
  });

  test("json travels as its text, spacing and key order included", () => {
    const text = `{"zeta": 1,  "alpha": {"b": 2}}`;
    expect(fromMariadb(column(ColumnKind.Json), text)).toBe(text);
    expect(fromMariadb(column(ColumnKind.Json), `"{\\"a\\":1}"`), "a JSON string wrapping a serialised recipe").toBe(`"{\\"a\\":1}"`);
  });

  const refused: [string, ColumnKind, RawValue, Partial<Column>][] = [
    ["a NUL character in text", ColumnKind.Text, "a\0b", {}],
    ["the empty enum value", ColumnKind.Enum, "", { labels: ["A", "B"] }],
    ["an unknown enum label", ColumnKind.Enum, "C", { labels: ["A", "B"] }],
    ["a boolean that is neither 0 nor 1", ColumnKind.Boolean, 2, {}],
    ["a zero date", ColumnKind.Date, "0000-00-00", {}],
    ["a zero timestamp", ColumnKind.Timestamp, "0000-00-00 00:00:00.000000", {}],
    ["a timestamp finer than a millisecond", ColumnKind.Timestamp, "2026-01-01 00:00:00.123456", {}],
    ["invalid json", ColumnKind.Json, "{not json", {}],
    ["a number that is not finite", ColumnKind.Double, Number.NaN, {}],
    ["null where the target does not allow it", ColumnKind.Text, null, { nullable: false }],
  ];
  for (const [what, kind, value, extra] of refused) {
    test(`${what} is refused, without quoting the value`, () => {
      let message = "";
      try { fromMariadb(column(kind, { name: "secret_column", ...extra }), value); }
      catch (error) {
        expect(error).toBeInstanceOf(UncopyableValue);
        message = (error as Error).message;
      }
      expect(message).toContain("secret_column");
      if (typeof value === "string" && value.length > 3) expect(message).not.toContain(value);
    });
  }
});

test.describe("row digest", () => {
  test("the same rows in another order give the same digest; any changed value a different one", () => {
    const rows: (string | number | boolean | null)[][] = [["a", 1, null], ["b", 2.5, true], ["c", 0.30000000000000004, false]];
    const digest = (list: typeof rows) => {
      const result = new RowDigest();
      for (const row of list) result.add(row);
      return result;
    };
    expect(digest(rows).equals(digest([...rows].reverse()))).toBe(true);
    expect(digest(rows).equals(digest([["a", 1, null], ["b", 2.5, true], ["c", 0.3, false]]))).toBe(false);
    expect(digest(rows).equals(digest(rows.slice(0, 2)))).toBe(false);
    // null, the text "null", a number and its text are all different values
    expect(digest([[null]]).equals(digest([["null"]]))).toBe(false);
    expect(digest([[1]]).equals(digest([["1"]]))).toBe(false);
    expect(digest([["a", "b"]]).equals(digest([["a,b"]]))).toBe(false);
    expect(digest(rows).rows).toBe(3);
  });
});

test.describe("native totals", () => {
  test("every kind gets a count and a total that depends on each value", () => {
    expect(columnTotals(column(ColumnKind.Text)).map(total => total.label)).toEqual(["values", "bytes"]);
    expect(columnTotals(column(ColumnKind.Timestamp)).map(total => total.label)).toEqual(["values", "milliseconds since 1970"]);
    expect(columnTotals(column(ColumnKind.Double)).map(total => total.comparison)).toEqual([TotalComparison.Exact, TotalComparison.Number, TotalComparison.Number, TotalComparison.Approximate]);
  });

  test("totals are compared as numbers, not as each database prints them", () => {
    expect(sameTotal(TotalComparison.Exact, "3540585600000", "3540585600000")).toBe(true);
    expect(sameTotal(TotalComparison.Exact, "19000000000000001", "19000000000000002"), "beyond what a float tells apart").toBe(false);
    expect(sameTotal(TotalComparison.Exact, "12.0000", "12")).toBe(true);
    expect(sameTotal(TotalComparison.Exact, "12.5", "12")).toBe(false);
    expect(sameTotal(TotalComparison.Number, "0.0000001", "1e-07")).toBe(true);
    expect(sameTotal(TotalComparison.Number, "1e21", "1e+21")).toBe(true);
    expect(sameTotal(TotalComparison.Number, "0.30000000000000004", "0.3")).toBe(false);
    expect(sameTotal(TotalComparison.Approximate, "1000000.0000001", "1000000.0000002")).toBe(true);
    expect(sameTotal(TotalComparison.Approximate, "1000000", "1000001")).toBe(false);
    expect(sameTotal(TotalComparison.Number, null, null)).toBe(true);
    expect(sameTotal(TotalComparison.Number, null, "0")).toBe(false);
  });
});

test.describe("load order", () => {
  const key = (table: string, parentTable: string, columns = ["x"]): ForeignKey => ({ name: `${table}_${parentTable}`, table, columns, parentTable, parentColumns: ["id"] });

  test("every table comes after the tables it refers to; references to itself do not count", () => {
    const tables = ["Goals", "Actions", "Orgs", "Users", "Roadmaps", "Effects"];
    const keys = [key("Goals", "Roadmaps"), key("Roadmaps", "Orgs"), key("Roadmaps", "Roadmaps", ["parent_roadmap_id"]), key("Actions", "Orgs"), key("Actions", "Actions", ["parent_action_id"]), key("Actions", "Actions", ["origin_action_id"]), key("Effects", "Goals"), key("Effects", "Actions"), key("Roadmaps", "Users")];
    const order = loadOrder(tables, keys);
    expect([...order].sort()).toEqual([...tables].sort());
    for (const { table, parentTable } of keys) expect(order.indexOf(parentTable)).toBeLessThanOrEqual(order.indexOf(table));
    expect(order, "the same on every run").toEqual(loadOrder([...tables].reverse(), [...keys].reverse()));
    expect(selfReferences("Actions", keys)).toEqual(["parent_action_id", "origin_action_id"]);
    expect(selfReferences("Goals", keys)).toEqual([]);
  });

  test("a cycle between tables, or a parent that is not copied, stops the plan", () => {
    expect(() => loadOrder(["A", "B"], [key("A", "B"), key("B", "A")])).toThrow(/cycle/);
    expect(() => loadOrder(["A"], [key("A", "Elsewhere")])).toThrow(/not being copied/);
  });
});

test.describe("normalisation", () => {
  test("only rows that are not already normalised change", () => {
    const plan = planNormalisation([
      { id: "1", value: "Anna@Example.org" },
      { id: "2", value: "bo@example.org" },
      { id: "3", value: " cia@example.org" },
      { id: "4", value: "Dan <Dan@Example.org>" },
      { id: "5", value: null },
    ], normalizeEmail);
    expect(plan.changes.map(change => [change.id, change.after])).toEqual([["1", "anna@example.org"], ["3", "cia@example.org"], ["4", "dan@example.org"]]);
    expect(plan.changes.map(change => describeChange(change.before, change.after))).toEqual(["letter case", "surrounding whitespace", "more than case and whitespace (an address wrapped in a display name)"]);
    expect(plan.collisions).toEqual([]);
  });

  test("rows that would become the same value are reported together, not merged", () => {
    const plan = planNormalisation([
      { id: "1", value: "anna@example.org" },
      { id: "2", value: " Anna@example.org" },
      { id: "3", value: "bo@example.org" },
    ], normalizeEmail);
    expect(plan.collisions.map(group => group.map(row => row.id))).toEqual([["1", "2"]]);
  });

  test("a scope keeps rows apart: the same invited address in two orgs is no collision", () => {
    const rows = [{ id: "1", scope: "org-a", value: "Guest@example.org" }, { id: "2", scope: "org-b", value: "guest@example.org" }];
    expect(planNormalisation(rows, normalizeEmail).collisions).toEqual([]);
    expect(planNormalisation(rows.map(row => ({ ...row, scope: "org-a" })), normalizeEmail).collisions).toHaveLength(1);
  });

  test("an org domain is trimmed and lowercased", () => {
    expect(normalizeDomain("  Uppsala.SE ")).toBe("uppsala.se");
    expect(normalizeDomain("boden.se")).toBe("boden.se");
  });
});
