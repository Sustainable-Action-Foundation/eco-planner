import { expect, test } from "playwright/test";
import { GoalLink, parseGoalCatalogue, parseReview, planToSql, planToUndoSql, planWorkshopImport } from "../../scripts/lib/workshopImport";
import type { PlanOptions, Workshop, WorkshopOrg } from "../../scripts/lib/workshopImport";

/*
 * The workshop import planner on a hand-made review file and goal export: which rows
 * become actions, where an effect is allowed to land, and that the plan is the same
 * every time (the SQL's "already applied" guard rests on stable ids).
 */

const review = String.fromCharCode(0xFEFF) + "Nr;Område;Åtgärd;Kommentar från workshopen;Målbana enligt workshopen;Föreslagen målbana i verktyget;Mål-id;Träffsäkerhet;Motivering;Förslag på ny indikator;Övriga kommentarer;Ta med?\r\n"
  + "A-01;Energi;Sol på tak;\"Kräver vilja; och \"\"styrning\"\"\";Solkraft på tak;x;nat-sol;säker;;;;\r\n"
  + "A-02;Energi;Två mål;;Solkraft på tak;x;nat-sol, nat-vatten;trolig;;;;ja\r\n"
  + "A-03;Avfall;Nudging;;Minska avfall;;;ingen;;;;\r\n"
  + "A-04;Avfall;Struken;;Minska avfall;;;ingen;;;;Nej\r\n"
  + "A-05;Energi;;;Utsläpp;;;ingen;;;;\r\n";

const catalogue = "goal_id\tname\tindicator_parameter\tlisting\troadmap_id\troadmap_name\troadmap_type\tgeo_area_code\thidden\tversion\tstatus\n"
  + "nat-sol\tNULL\tKey\\\\El\\\\Solkraft tak\tLISTED\tnational\tNationell\tNATIONAL\t00\t0\t1\tPUBLISHED\n"
  + "nat-vatten\tNULL\tKey\\\\El\\\\Vattenkraft\tLISTED\tnational\tNationell\tNATIONAL\t00\t0\t1\tPUBLISHED\n"
  + "own-sol-old\tNULL\tKey\\\\El\\\\Solkraft tak\tLISTED\town\tEgen\tMUNICIPAL\t2580\t0\t1\tPUBLISHED\n"
  + "own-sol\tNULL\tKey\\\\El\\\\Solkraft tak\tLISTED\town\tEgen\tMUNICIPAL\t2580\t0\t2\tDRAFT\n"
  + "own-vatten-a\tNULL\tKey\\\\El\\\\Vattenkraft\tLISTED\town\tEgen\tMUNICIPAL\t2580\t0\t2\tDRAFT\n"
  + "own-vatten-b\tNULL\tKey\\\\El\\\\Vattenkraft\tLISTED\town\tEgen\tMUNICIPAL\t2580\t0\t2\tDRAFT\n";

const workshop: Workshop = { key: "test-workshop", tag: "WS Test", roadmapName: org => `WS (${org.actor})`, roadmapDescription: "Beskrivning", iterationDescription: "Utkast" };
const withGoals: WorkshopOrg = { key: "a", id: "org-a", name: "A", actor: "A", geoAreaCode: "2580", editorGroup: "a.se", goalRoadmapIds: ["own"] };
const without: WorkshopOrg = { key: "b", id: "org-b", name: "B", actor: "B", geoAreaCode: "2582", editorGroup: null, goalRoadmapIds: [] };
const defaults: PlanOptions = { link: GoalLink.Own, onlyMatched: false, hidden: false, originOrgKey: null };
const plan = (options: Partial<PlanOptions> = {}) => planWorkshopImport(parseReview(review), parseGoalCatalogue(catalogue), workshop, [withGoals, without], { ...defaults, ...options });

test("the review file is read with its quotes, id lists and the include column", () => {
  const rows = parseReview(review);
  expect(rows.map(row => row.nr)).toEqual(["A-01", "A-02", "A-03", "A-04", "A-05"]);
  expect(rows[0].comment).toBe('Kräver vilja; och "styrning"');
  expect(rows[1].goalIds).toEqual(["nat-sol", "nat-vatten"]);
  expect(rows.map(row => row.include)).toEqual([true, true, true, false, true]);
  expect(parseGoalCatalogue(catalogue)[0]).toMatchObject({ name: null, indicatorParameter: "Key\\El\\Solkraft tak", version: 1, hidden: false });
});

test("columns are found by header: Martin's layout with Ta med first and the element columns reads the same", () => {
  const reordered = String.fromCharCode(0xFEFF) + "Ta med;Nr;Område;Åtgärd;Transition Element;TE träffsäkerhet;TE motivering;Kommentar från workshopen;Målbana enligt workshopen;Föreslagen målbana i verktyget;Mål-id;Träffsäkerhet;Motivering;Förslag på ny indikator;Övriga kommentarer\r\n"
    + "ja;A-01;Energi;Sol på tak;T-5A1-TE-8 Electricity from solar rooftops;säker;Solel på tak;\"Kräver vilja; och \"\"styrning\"\"\";Solkraft på tak;x;nat-sol;säker;;;\r\n"
    + ";A-02;Energi;Två mål;T-1 Ett | T-2 Två | T-1 Ett;trolig;;;Solkraft på tak;x;nat-sol, nat-vatten;trolig;;;\r\n"
    + ";A-03;Avfall;Nudging;;ingen;Inget element;;Minska avfall;;;ingen;;;\r\n"
    + "NEJ;A-04;Avfall;Struken;;ingen;;;Minska avfall;;;ingen;;;\r\n"
    + ";A-05;Energi;;;ingen;;;Utsläpp;;;ingen;;;\r\n";
  const rows = parseReview(reordered);
  // Apart from the elements, the rows equal those of the original layout
  expect(rows.map(row => ({ ...row, elements: [] }))).toEqual(parseReview(review));
  expect(rows.map(row => row.elements)).toEqual([["T-5A1-TE-8 Electricity from solar rooftops"], ["T-1 Ett", "T-2 Två"], [], [], []]);
  expect(parseReview(review).every(row => row.elements.length === 0)).toBe(true);
  expect(() => parseReview(reordered.replace("Ta med;", "Med;"))).toThrow(/Ta med/);

  // Each element is one more TAG field after the workshop's own, and the other fields keep their ids
  const withElements = planWorkshopImport(rows, parseGoalCatalogue(catalogue), workshop, [without], defaults).orgs[0].actions;
  const withoutElements = plan().orgs[1].actions;
  expect(withElements[1].fields.filter(field => field.header === "TAG").map(field => field.value)).toEqual(["WS Test", "T-1 Ett", "T-2 Två"]);
  expect(withElements[2].fields).toEqual(withoutElements[2].fields);
  expect(withElements[1].fields.slice(0, withoutElements[1].fields.length)).toEqual(withoutElements[1].fields);
  expect(new Set(withElements[1].fields.map(field => field.id)).size).toBe(withElements[1].fields.length);
});

test("rows marked nej or without an action are left out, every org gets the rest", () => {
  const planned = plan();
  expect(planned.skipped.map(row => row.nr)).toEqual(["A-04", "A-05"]);
  for (const orgPlan of planned.orgs) expect(orgPlan.actions.map(action => action.nr)).toEqual(["A-01", "A-02", "A-03"]);
  expect(plan({ onlyMatched: true }).orgs[0].actions.map(action => action.nr)).toEqual(["A-01", "A-02"]);
  const fields = planned.orgs[0].actions[0].fields;
  expect(fields[0]).toMatchObject({ header: "TAG", value: "WS Test", type: "SHORT", order: 0 });
  expect(fields.find(field => field.header === "DESCRIPTION")?.value).toBe('Kräver vilja; och "styrning"');
  expect(planned.orgs[0].actions[0].indicatorParameter).toBe("Energi\\Solkraft på tak");
});

test("an effect only lands on the org's own goal in its latest version, never on a guess", () => {
  const planned = plan();
  const [a, b] = planned.orgs;
  expect(a.actions[0].effects.map(goal => goal.id)).toEqual(["own-sol"]);
  // Two own goals share the indicator: no effect, the reviewed goal stays as a field, and it is reported
  expect(a.actions[1].effects.map(goal => goal.id)).toEqual(["own-sol"]);
  expect(a.actions[1].proposed.map(goal => goal.id)).toEqual(["nat-vatten"]);
  expect(planned.warnings).toHaveLength(1);
  // The org without goals of its own gets fields only
  expect(b.actions[0].effects).toEqual([]);
  expect(b.actions[0].fields.some(field => field.header === "Föreslagen målbana" && field.value === "El › Solkraft tak (Nationell)")).toBe(true);

  expect(plan({ link: GoalLink.Direct }).orgs[1].actions[1].effects.map(goal => goal.id)).toEqual(["nat-sol", "nat-vatten"]);
  expect(plan({ link: GoalLink.None }).orgs[0].actions[0].effects).toEqual([]);
});

test("a goal id that is not in the export stops the plan", () => {
  const rows = parseReview(review.replace("nat-sol;säker", "made-up;säker"));
  expect(() => planWorkshopImport(rows, parseGoalCatalogue(catalogue), workshop, [withGoals], defaults)).toThrow(/made-up/);
});

test("the plan is stable, guarded against a second run, and the undo names the same ids", () => {
  expect(planToSql(plan())).toEqual(planToSql(plan()));
  const planned = plan({ originOrgKey: "b" });
  // The origin org's actions are inserted first and the others point at them
  expect(planned.orgs.map(orgPlan => orgPlan.org.key)).toEqual(["b", "a"]);
  expect(planned.orgs[1].actions[0].originActionId).toBe(planned.orgs[0].actions[0].id);
  expect(planned.orgs[0].actions[0].originActionId).toBeNull();

  const sql = planToSql(planned);
  const undo = planToUndoSql(planned);
  expect(sql.guards.some(guard => guard.includes("already applied"))).toBe(true);
  expect(sql.statements.filter(statement => statement.startsWith("INSERT INTO `Actions`"))).toHaveLength(6);
  expect(sql.statements.filter(statement => statement.startsWith("INSERT INTO `Effects`")).every(statement => statement.endsWith("NULL);"))).toBe(true);
  expect(sql.statements.filter(statement => statement.includes("'DRAFT'"))).toHaveLength(2);
  expect(sql.statements.filter(statement => statement.startsWith("INSERT INTO `AccessGrants`"))).toHaveLength(1);
  for (const orgPlan of planned.orgs) {
    for (const id of [orgPlan.roadmapId, orgPlan.iterationId, orgPlan.accessControlId, ...orgPlan.actions.map(action => action.id)]) {
      expect(undo.statements.some(statement => statement.startsWith("DELETE") && statement.includes(id))).toBe(true);
    }
  }
  // Copies are deleted before their origins
  expect(undo.statements.findIndex(statement => statement.includes(planned.orgs[1].actions[0].id))).toBeLessThan(undo.statements.findIndex(statement => statement.includes(planned.orgs[0].actions[0].id)));
});
