import { expect, test } from "playwright/test";
import { workshopActionId } from "../../scripts/lib/workshopImport";
import { originalsToReport, originalsToSql, originalsToUndoSql, OriginalsPlacement, planWorkshopOriginals } from "../../scripts/lib/workshopOriginals";
import type { ExistingCopy, OriginalsInput } from "../../scripts/lib/workshopOriginals";
import { readPostgresLiteral } from "../lib/sql";

/*
 * Originals for a workshop's per-org action sets: one original per workshop number, every
 * org's action linked to it, ids that are the same every time, and a plan that says where
 * the originals live, since that decides who sees them.
 */

function copy(org: string, nr: string, name: string, extra: Partial<ExistingCopy> = {}): ExistingCopy {
  return {
    id: `${org}-${nr}`,
    name,
    indicator_parameter: "Energi\\Solkraft på tak",
    start_year: null,
    end_year: null,
    origin_action_id: null,
    org: { id: `org-${org}`, name: org },
    fields: [
      { header: "TAG", value: "WS Test", type: "SHORT", order: 0 },
      { header: "DESCRIPTION", value: "It's a \\ comment", type: "PARAGRAPH", order: 1 },
      { header: "Workshop-nr", value: nr, type: "SHORT", order: 2 },
      { header: "TAG", value: "Omformulerad", type: "SHORT", order: 3 },
    ],
    ...extra,
  };
}

/** What the closing SELECT expects, per count: its rows are `('<name>', (<query>), <expected>)` */
function expected(verify: string): Record<string, string> {
  return Object.fromEntries(verify.split("\n").filter(line => line.startsWith("  (")).map(line => [line.slice(4, line.indexOf("', (")), line.slice(line.lastIndexOf(", ") + 2).replace(/\),?$/, "")]));
}

const input: OriginalsInput = {
  workshopKey: "test-workshop",
  numberHeader: "Workshop-nr",
  org: { key: "umbrella", name: "Umbrella", domain: "umbrella.se" },
  placement: OriginalsPlacement.DraftRoadmap,
  roadmap: { name: "Originals", description: "Beskrivning", iterationDescription: "Utkast", actor: "Umbrella" },
  copies: [copy("Luleå", "A-02", "Två"), copy("Boden", "A-01", "Ett"), copy("Luleå", "A-01", "Ett"), copy("Boden", "A-02", "Två")],
  furtherCopies: [{ label: "another workshop", workshopKey: "other-workshop", orgKey: "sundsvall" }],
};

test("one original per number, holding what the copies hold, with every org's action as its copy", () => {
  const plan = planWorkshopOriginals(input);
  expect(plan.originals.map(original => original.nr)).toEqual(["A-01", "A-02"]);
  const [first] = plan.originals;
  expect(first.id).toBe(workshopActionId("test-workshop", "umbrella", "A-01"));
  expect(first.name).toBe("Ett");
  // Every field of the copy, in its order: a header missing on the original would show the copy as drifted
  expect(first.fields.map(field => [field.header, field.value, field.order])).toEqual(input.copies[1].fields.map(field => [field.header, field.value, field.order]));
  expect(new Set(plan.originals.flatMap(original => original.fields.map(field => field.id))).size).toBe(8);
  expect(first.copies).toEqual([{ id: "Boden-A-01", orgName: "Boden", differs: false }, { id: "Luleå-A-01", orgName: "Luleå", differs: false }]);
  // The same number in a further import has a known id, whether or not that import has run
  expect(first.candidates).toEqual([{ label: "another workshop", id: workshopActionId("other-workshop", "sundsvall", "A-01") }]);
  // The same input gives the same plan
  expect(planWorkshopOriginals(input)).toEqual(plan);
});

test("a copy that has drifted is marked, one without a number is left alone, and what cannot be resolved stops the plan", () => {
  const drifted = planWorkshopOriginals({ ...input, copies: [...input.copies.slice(0, 2), copy("Luleå", "A-01", "Ett, ändrad"), input.copies[3]] });
  expect(drifted.originals[0].name).toBe("Ett");
  expect(drifted.originals[0].copies.map(member => member.differs)).toEqual([false, true]);
  expect(originalsToReport(drifted, [])).toContain("Luleå (skiljer sig)");
  // The guard against edits since holds each copy to its own name as read: a copy that differs from its original is still unchanged
  const unchanged = (plan: ReturnType<typeof planWorkshopOriginals>) => originalsToSql(plan).guards.find(guard => guard.includes("changed since this file was generated")) ?? "";
  expect(unchanged(drifted)).toContain(`(c."id" = 'Luleå-A-01' AND c."name" = 'Ett, ändrad')`);
  expect(unchanged(drifted)).toContain(`(c."id" = 'Boden-A-01' AND c."name" = 'Ett')`);
  expect(unchanged(drifted)).toContain(") <> 4\n");
  const otherField = copy("Luleå", "A-01", "Ett");
  otherField.fields[1] = { ...otherField.fields[1], value: "En annan kommentar" };
  const fieldDrift = planWorkshopOriginals({ ...input, copies: [...input.copies.slice(0, 2), otherField, input.copies[3]] });
  expect(fieldDrift.originals[0].copies.map(member => member.differs)).toEqual([false, true]);
  expect(unchanged(fieldDrift)).toContain(") <> 4\n");

  const numberless = copy("Boden", "A-03", "Utan nummer", { fields: [{ header: "TAG", value: "WS Test", type: "SHORT", order: 0 }] });
  const withNumberless = planWorkshopOriginals({ ...input, copies: [...input.copies, numberless] });
  expect(withNumberless.unmatched).toEqual([{ id: "Boden-A-03", orgName: "Boden", name: "Utan nummer" }]);
  expect(withNumberless.originals).toHaveLength(2);

  expect(() => planWorkshopOriginals({ ...input, copies: [...input.copies, copy("Boden", "A-01", "Dubblett", { id: "Boden-A-01-b" })] })).toThrow(/two actions numbered A-01/);
  expect(() => planWorkshopOriginals({ ...input, copies: [copy("Boden", "A-01", "Ett", { origin_action_id: "someone-else" })] })).toThrow(/already has an origin/);
});

test("the plan creates the org, a draft roadmap and the originals, links the copies, and refuses a second run", () => {
  const plan = planWorkshopOriginals(input);
  const sql = originalsToSql(plan);
  expect(sql.guards[0]).toContain("already applied");
  // A copy that is gone, linked elsewhere or an origin itself stops the plan, and so does one edited since
  expect(sql.guards.some(guard => guard.includes("already has an origin"))).toBe(true);
  expect(sql.guards.some(guard => guard.includes("changed since this file was generated"))).toBe(true);
  // An org name is taken whatever its case; a domain is stored in lower case and compared as it is
  expect(sql.guards.some(guard => guard.includes(`lower("name") = lower('Umbrella') OR "domain" = 'umbrella.se'`))).toBe(true);

  const starts = (start: string) => sql.statements.filter(statement => statement.startsWith(start));
  expect(starts("INSERT INTO \"Orgs\"")).toEqual([`INSERT INTO "Orgs" ("id", "name", "domain", "geo_area_code") VALUES ('${plan.orgId}', 'Umbrella', 'umbrella.se', NULL);`]);
  expect(starts("INSERT INTO \"AccessControls\"")[0]).toContain("'ORG'");
  expect(starts("INSERT INTO \"RoadmapIterations\"")[0]).toContain("'DRAFT', NULL");
  expect(starts("INSERT INTO \"Actions\"")).toHaveLength(2);
  expect(starts("INSERT INTO \"Actions\"").every(statement => statement.includes(`'${plan.iterationId}', NULL);`))).toBe(true);
  // Strings are escaped, and the description keeps its type
  expect(starts("INSERT INTO \"ActionFields\"")[0]).toContain("'DESCRIPTION', E'It''s a \\\\ comment', 'PARAGRAPH', 1");
  expect(readPostgresLiteral("E'It''s a \\\\ comment'")).toBe("It's a \\ comment");
  // The roadmap is not hidden: a boolean, not 0
  expect(starts("INSERT INTO \"Roadmaps\"")[0]).toContain("'Umbrella', NULL, FALSE, NULL, ");
  // No membership is created: the org starts without members
  expect(sql.statements.some(statement => statement.includes("OrgMemberships"))).toBe(false);

  const [existing, further] = starts("UPDATE \"Actions\"");
  expect(existing).toContain(`WHEN 'Boden-A-01' THEN '${plan.originals[0].id}'`);
  expect(existing).toContain(`WHEN 'Luleå-A-02' THEN '${plan.originals[1].id}'`);
  expect(existing).toContain('c."origin_action_id" IS NULL');
  // The column that is set is not qualified in PostgreSQL
  expect(existing.startsWith('UPDATE "Actions" c SET "origin_action_id" = CASE c."id" WHEN ')).toBe(true);
  expect(further).toContain('AND c."origin_action_id" IS NULL AND NOT EXISTS (SELECT 1 FROM "Actions" d WHERE d."origin_action_id" = c."id");');
  // The further import's actions are linked only if they exist: the update names ids that may match nothing
  expect(further).toContain(`WHEN '${workshopActionId("other-workshop", "sundsvall", "A-02")}' THEN '${plan.originals[1].id}'`);
  expect(sql.statements.indexOf(existing)).toBeGreaterThan(sql.statements.lastIndexOf(starts("INSERT INTO \"Actions\"")[1]));
  expect(expected(sql.verify)).toMatchObject({ org: "1", roadmap: "1", originals: "2", original_fields: "8", copies_linked: "4", further_copies_present_but_unlinked: "0" });
  expect(originalsToSql(planWorkshopOriginals(input))).toEqual(sql);
});

test("in the shared database the originals have no roadmap, and the report says they are public", () => {
  const plan = planWorkshopOriginals({ ...input, placement: OriginalsPlacement.Database, org: { ...input.org, domain: null } });
  const sql = originalsToSql(plan);
  expect(sql.statements.some(statement => /INSERT INTO `(AccessControls|Roadmaps|RoadmapIterations)`/.test(statement))).toBe(false);
  expect(sql.statements.filter(statement => statement.startsWith("INSERT INTO \"Actions\"")).every(statement => statement.endsWith("NULL, NULL);"))).toBe(true);
  expect(sql.statements[0]).toContain("'Umbrella', NULL, NULL");
  expect(expected(sql.verify)).toMatchObject({ org: "1", roadmap: "0", originals: "2" });
  expect(originalsToReport(plan, [])).toContain("syns för alla");
  expect(originalsToReport(planWorkshopOriginals(input), [])).toContain("som utkast");
});

test("the undo unlinks every copy and deletes what the plan created, unless the org has got a life of its own", () => {
  const plan = planWorkshopOriginals(input);
  const undo = originalsToUndoSql(plan);
  expect(undo.guards[0]).toContain('"OrgMemberships"');
  expect(undo.guards[1]).toContain('"Effects"');
  // A copy made by someone else since is not the plan's to unlink
  expect(undo.guards[1]).toContain("NOT IN ('Boden-A-01', 'Luleå-A-01', 'Boden-A-02', 'Luleå-A-02'");
  expect(undo.statements[0]).toBe(`UPDATE "Actions" SET "origin_action_id" = NULL WHERE "origin_action_id" IN ('${plan.originals[0].id}', '${plan.originals[1].id}');`);
  expect(undo.statements.at(-1)).toBe(`DELETE FROM "Orgs" WHERE "id" = '${plan.orgId}';`);
  const at = (start: string) => undo.statements.findIndex(statement => statement.startsWith(start));
  expect(at("UPDATE \"Actions\"")).toBeLessThan(at("DELETE FROM \"Actions\""));
  expect(at("DELETE FROM \"Actions\"")).toBeLessThan(at("DELETE FROM \"RoadmapIterations\""));
  expect(at("DELETE FROM \"AccessControls\"")).toBeLessThan(at("DELETE FROM \"Orgs\""));
  expect(expected(undo.verify)).toMatchObject({ org: "0", roadmap: "0", originals: "0", original_fields: "0", copies_linked: "0", further_copies_still_linked: "0" });
});
