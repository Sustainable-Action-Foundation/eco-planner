import { expect, test } from "playwright/test";

import { originPlanToSql } from "../../scripts/lib/actionOrigins";
import type { OriginPlan } from "../../scripts/lib/actionOrigins";
import { notIn, raiseIf, sameIgnoringCase, sqlFile, storedChecks } from "../../scripts/lib/planSql";
import { sqlBoolean, sqlDate, sqlIdentifier, sqlNumber, sqlString } from "../../scripts/lib/sqlLiterals";
import { readPostgresLiteral } from "../lib/sql";

/*
 * The literals behind the scripts that emit a SQL file for PostgreSQL. The trap they exist for:
 * MariaDB-style escaping (doubled backslashes, \n) is valid PostgreSQL too, where it silently stores
 * the doubled backslashes, e.g. in indicator paths and recipe JSON.
 */

const awkward = [
  "plain",
  "",
  "It's",
  "''",
  "Key\\Transport\\Personbilar",
  "ends with a backslash\\",
  "\\'",
  "line one\nline two\r\nline three",
  "tab\there",
  `{"equation":"\${a} * 2","name":"He said \\"hi\\"\\n"}`,
  "åäö Håbo ₂ 🙂",
  "\\n is two characters here",
];

test.describe("sql literals", () => {
  for (const value of awkward) {
    test(`a string reads back unchanged: ${JSON.stringify(value)}`, () => {
      const literal = sqlString(value);
      expect(literal).not.toContain("\n");
      expect(literal).not.toContain("\r");
      expect(readPostgresLiteral(literal, true)).toBe(value);
      // Independent of the server setting: anything with a backslash goes out as E'...'
      expect(readPostgresLiteral(literal, false)).toBe(value);
    });
  }

  test("a backslash is never written the MariaDB way into a plain literal", () => {
    expect(sqlString("a\\b")).toBe("E'a\\\\b'");
    expect(sqlString("a'b")).toBe("'a''b'");
  });

  test("null, numbers, days and identifiers", () => {
    expect(sqlString(null)).toBe("NULL");
    expect(() => sqlString("nul\0")).toThrow();
    expect(sqlNumber(null)).toBe("NULL");
    expect(sqlNumber(1.5e-7)).toBe("1.5e-7");
    expect(() => sqlNumber(Number.NaN)).toThrow();
    expect(sqlDate("2020-01-01T00:00:00.000Z")).toBe("'2020-01-01'");
    expect(sqlIdentifier("order")).toBe('"order"');
    expect([sqlBoolean(true), sqlBoolean(false)]).toEqual(["TRUE", "FALSE"]);
  });

  test("a guard is a block that raises its message as written, whatever the texts hold", () => {
    expect(raiseIf("1 = 1", "100% wrong; it's off")).toBe("DO $guard$\nBEGIN\n  IF 1 = 1 THEN\n    RAISE EXCEPTION USING MESSAGE = '100% wrong; it''s off';\n  END IF;\nEND\n$guard$;");
    // A name holding the quoting tag cannot end the block early
    const awkward = raiseIf(`"name" = ${sqlString("a $guard$ b")}`, "taken");
    expect(awkward.startsWith("DO $guard2$\n")).toBe(true);
    expect(awkward.endsWith("\n$guard2$;")).toBe(true);
    expect(awkward.match(/\$guard2\$/g)).toHaveLength(2);
    expect(sameIgnoringCase('"name"', "Viable Cities")).toBe(`lower("name") = lower('Viable Cities')`);
    expect(notIn('"id"', ["a", "b'c"])).toBe(`"id" NOT IN ('a', 'b''c')`);
    // NOT IN (NULL) is true for no row, which would make a guard built on it never raise
    expect(notIn('"id"', [])).toBe("TRUE");
  });

  test("the stored counts are checked inside the transaction and shown as rows after it", () => {
    const { check, verify } = storedChecks([["a_goals", 'SELECT COUNT(*) FROM "Goals"', 3], ["a name longer than a column name may be, which is sixty-three bytes in PostgreSQL", "SELECT 0", 0]]);
    // A count that comes back as NULL is a mismatch too
    expect(check).toContain('IF (SELECT COUNT(*) FROM "Goals") IS DISTINCT FROM 3\n     OR (SELECT 0) IS DISTINCT FROM 0 THEN');
    expect(check).toContain("RAISE EXCEPTION USING MESSAGE = 'The stored rows do not match the plan; rolled back';");
    expect(verify).toBe("SELECT * FROM (VALUES\n  ('a_goals', (SELECT COUNT(*) FROM \"Goals\"), 3),\n  ('a name longer than a column name may be, which is sixty-three bytes in PostgreSQL', (SELECT 0), 0)\n) AS counts (\"count\", \"stored\", \"expected\");");

    const file = sqlFile(["First line", "Second line"], { guards: ["GUARD;"], statements: ["INSERT;"], check, verify });
    expect(file.split("\n").slice(0, 8)).toEqual([
      "-- First line",
      "-- Second line",
      "-- Apply with psql. The first error stops the run and nothing is written:",
      '--   psql --no-psqlrc --set ON_ERROR_STOP=1 --file this-file.sql "<connection string>"',
      "\\set ON_ERROR_STOP on",
      "SET client_encoding = 'UTF8';",
      "BEGIN;",
      "GUARD;",
    ]);
    expect(file.indexOf("GUARD;")).toBeLessThan(file.indexOf("INSERT;"));
    expect(file.indexOf("INSERT;")).toBeLessThan(file.indexOf(check));
    expect(file.indexOf(check)).toBeLessThan(file.indexOf("\nCOMMIT;\n"));
    expect(file.endsWith(`${verify}\n`)).toBe(true);
  });

  test("the action origin sql quotes identifiers for postgres and keeps awkward text intact", () => {
    const plan: OriginPlan = {
      orgsToCreate: [{ id: "org-1", name: "Enköping", geo_area_code: "0381" }],
      originals: [{
        id: "original-1",
        orgId: "org-1",
        name: "Bygg cykelväg, \"etapp 2\"",
        indicator_parameter: "Key\\Transport\\Cykel",
        start_year: 2026,
        end_year: null,
        author_id: null,
        fields: [{ header: "Beskrivning", value: "Rad ett\nRad två med \\ och '", type: "PARAGRAPH", order: 0 }],
        representativeId: "copy-1",
        members: [{ id: "copy-1", orgName: "Enköping KS", name: "Bygg cykelväg", nameDiffers: true, contentDiffers: false }],
        clusterKey: "0381:1",
      }],
      unmatched: [],
    };
    const lines = originPlanToSql(plan).trimEnd().split("\n");

    expect(lines[0]).toBe("BEGIN;");
    expect(lines[lines.length - 1]).toBe("COMMIT;");
    expect(lines.join("\n")).not.toContain("`");
    expect(lines.join("\n")).not.toContain("NOW(3)");

    const action = lines.find(line => line.startsWith('INSERT INTO "Actions"'));
    expect(action).toContain("(now() AT TIME ZONE 'UTC')");
    expect(action).toContain("E'Key\\\\Transport\\\\Cykel'");

    // "order" is reserved in PostgreSQL; unquoted, the statement does not parse
    const field = lines.find(line => line.startsWith('INSERT INTO "ActionFields"'));
    expect(field).toContain('("id", "action_id", "header", "value", "type", "order")');
    const value = /'Beskrivning', (E'.*'), 'PARAGRAPH', 0\);$/.exec(field ?? "")?.[1];
    expect(readPostgresLiteral(value ?? "")).toBe("Rad ett\nRad två med \\ och '");
  });
});
