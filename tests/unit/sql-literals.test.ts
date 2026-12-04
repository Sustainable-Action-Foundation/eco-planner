import { expect, test } from "playwright/test";

import { originPlanToSql } from "../../scripts/lib/actionOrigins";
import type { OriginPlan } from "../../scripts/lib/actionOrigins";
import { sqlDate, sqlIdentifier, sqlNumber, sqlString } from "../../scripts/lib/sqlLiterals";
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
