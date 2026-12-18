import { expect, test } from "playwright/test";
import { GoalLink, parseGoalCatalogue, parseGoalSelection, parseReview, planToReport, planToSql, planToUndoSql, planWorkshopImport, WorkshopSharing } from "../../scripts/lib/workshopImport";
import type { CatalogueGoal, GoalCopies, PlanOptions, Workshop, WorkshopOrg } from "../../scripts/lib/workshopImport";
import { SQL_UTC_NOW } from "../../scripts/lib/sqlLiterals";

/*
 * The workshop import planner on a hand-made review file and goal export (the export in
 * PostgreSQL's COPY text format, as `COPY … TO STDOUT WITH (FORMAT text, HEADER)` writes it): which rows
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
  + "nat-sol\t\\N\tKey\\\\El\\\\Solkraft tak\tLISTED\tnational\tNationell\tNATIONAL\t00\tf\t1\tPUBLISHED\n"
  + "nat-vatten\t\\N\tKey\\\\El\\\\Vattenkraft\tLISTED\tnational\tNationell\tNATIONAL\t00\tf\t1\tPUBLISHED\n"
  + "own-sol-old\t\\N\tKey\\\\El\\\\Solkraft tak\tLISTED\town\tEgen\tMUNICIPAL\t2580\tf\t1\tPUBLISHED\n"
  + "own-sol\t\\N\tKey\\\\El\\\\Solkraft tak\tLISTED\town\tEgen\tMUNICIPAL\t2580\tf\t2\tDRAFT\n"
  + "own-vatten-a\t\\N\tKey\\\\El\\\\Vattenkraft\tLISTED\town\tEgen\tMUNICIPAL\t2580\tf\t2\tDRAFT\n"
  + "own-vatten-b\t\\N\tKey\\\\El\\\\Vattenkraft\tLISTED\town\tEgen\tMUNICIPAL\t2580\tf\t2\tDRAFT\n";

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

test("the goal export is read as COPY writes it, and an export in another format is refused", () => {
  const header = "goal_id\tname\tindicator_parameter\troadmap_id\troadmap_name\tversion\tstatus\thidden\n";
  // A name that is NULL, one that is the text "NULL", and one holding a tab, a line break and a backslash, as COPY escapes them
  const goals = parseGoalCatalogue(header
    + "a\t\\N\tKey\\\\A\tr\tR\t1\tDRAFT\tt\r\n"
    + "b\tNULL\tKey\\\\B\tr\tR\t2\tPUBLISHED\tf\n"
    + "c\ttab\\there\\nnew \\\\ line\tKey\\\\C\tr\tR\t2\tPUBLISHED\tf\n");
  expect(goals.map(goal => goal.name)).toEqual([null, "NULL", "tab\there\nnew \\ line"]);
  expect(goals.map(goal => goal.hidden)).toEqual([true, false, false]);
  expect(goals.map(goal => goal.status)).toEqual(["DRAFT", "PUBLISHED", "PUBLISHED"]);
  // Another client's export (0 and 1 for booleans) would read as "nothing is hidden": refused instead
  expect(() => parseGoalCatalogue(header + "a\tNULL\tKey\\\\A\tr\tR\t1\tDRAFT\t1\n")).toThrow(/not PostgreSQL COPY output/);
  expect(() => parseGoalCatalogue("goal_id\tname\n")).toThrow(/indicator_parameter/);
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
  // Every guard is a block that raises, the org's name compared whatever its case, the group's grant typed
  expect(sql.guards.every(guard => guard.startsWith("DO $guard$\nBEGIN\n  IF ") && guard.endsWith("\n  END IF;\nEND\n$guard$;"))).toBe(true);
  expect(sql.guards.some(guard => guard.includes(`"id" = 'org-a' AND lower("name") = lower('A')) <> 1`))).toBe(true);
  expect(sql.statements.find(statement => statement.startsWith("INSERT INTO \"AccessGrants\""))).toContain(`'RW'::"AccessLevel" FROM "Groups"`);
  expect(sql.statements.filter(statement => statement.startsWith("INSERT INTO \"Actions\""))).toHaveLength(6);
  expect(sql.statements.filter(statement => statement.startsWith("INSERT INTO \"Effects\"")).every(statement => statement.endsWith("NULL);"))).toBe(true);
  expect(sql.statements.filter(statement => statement.includes("'DRAFT'"))).toHaveLength(2);
  expect(sql.statements.filter(statement => statement.startsWith("INSERT INTO \"AccessGrants\""))).toHaveLength(1);
  for (const orgPlan of planned.orgs) {
    for (const id of [orgPlan.roadmapId, orgPlan.iterationId, orgPlan.accessControlId, ...orgPlan.actions.map(action => action.id)]) {
      expect(undo.statements.some(statement => statement.startsWith("DELETE") && statement.includes(id))).toBe(true);
    }
  }
  // Copies are deleted before their origins
  expect(undo.statements.findIndex(statement => statement.includes(planned.orgs[1].actions[0].id))).toBeLessThan(undo.statements.findIndex(statement => statement.includes(planned.orgs[0].actions[0].id)));
});

test("optional columns give more tags and fields, and can keep a row's goals as proposals", () => {
  const extended = String.fromCharCode(0xFEFF) + "Nr;Område;Åtgärd;Kommentar från workshopen;Målbana enligt workshopen;Mål-id;Ta med;Effekt;Taggar;Fält: Workshopens formulering;Fält: Möjlig datakälla\r\n"
    + "A-01;Energi;Installera solel på tak;;Solkraft på tak;nat-sol;ja;ja;Omformulerad;Sol på tak;STEM EN0123\r\n"
    + "A-02;Energi;Svag;;Solkraft på tak;nat-sol;;nej;Svag koppling | Omformulerad | Svag koppling;;\r\n";
  const rows = parseReview(extended);
  expect(rows.map(row => row.effects)).toEqual([true, false]);
  expect(rows[1].tags).toEqual(["Svag koppling", "Omformulerad"]);
  expect(rows[0].fields).toEqual([{ header: "Workshopens formulering", value: "Sol på tak" }, { header: "Möjlig datakälla", value: "STEM EN0123" }]);
  expect(rows[1].fields).toEqual([]);
  // A file without the columns reads as before: effects allowed, nothing extra
  expect(parseReview(review).every(row => row.effects && row.tags.length === 0 && row.fields.length === 0)).toBe(true);

  const [strong, weak] = planWorkshopImport(rows, parseGoalCatalogue(catalogue), workshop, [withGoals], defaults).orgs[0].actions;
  expect(strong.effects.map(goal => goal.id)).toEqual(["own-sol"]);
  expect(strong.fields.filter(field => field.header === "TAG").map(field => field.value)).toEqual(["WS Test", "Omformulerad"]);
  expect(strong.fields.find(field => field.header === "Workshopens formulering")).toMatchObject({ value: "Sol på tak", type: "SHORT" });
  // The weak row keeps its goal as a field, although the org has a goal the effect could have landed on
  expect(weak.effects).toEqual([]);
  expect(weak.proposed.map(goal => goal.id)).toEqual(["nat-sol"]);
  expect(weak.fields.filter(field => field.header === "TAG").map(field => field.value)).toEqual(["WS Test", "Svag koppling", "Omformulerad"]);
});

test("goal copies are stored between the version and the effects, and undone with the import", () => {
  const org: WorkshopOrg = { ...without, goalRoadmapIds: ["ws"], authorId: "user-1" };
  const copy: CatalogueGoal = { id: "copy-sol", name: null, indicatorParameter: "Key\\El\\Solkraft tak", roadmapId: "ws", roadmapName: "WS (B)", version: 1, status: "DRAFT", hidden: false, planned: true };
  const planned = planWorkshopImport(parseReview(review), [...parseGoalCatalogue(catalogue), copy], workshop, [org], defaults);
  expect(planned.orgs[0].actions[0].effects).toEqual([copy]);

  const copies: GoalCopies = new Map([["b", { goalIds: ["copy-sol"], guards: ["GUARD"], statements: ["INSERT GOAL COPY;"], stored: [["b_goals", "SELECT 1", 1]], undo: ["DELETE GOAL COPY;"] }]]);
  const sql = planToSql(planned, copies);
  const at = (start: string) => sql.statements.findIndex(statement => statement.startsWith(start));
  expect(at("INSERT INTO \"RoadmapIterations\"")).toBeLessThan(at("INSERT GOAL COPY"));
  expect(at("INSERT GOAL COPY")).toBeLessThan(at("INSERT INTO \"Effects\""));
  expect(sql.guards).toContain("GUARD");
  // A goal the transaction itself creates is not asked for before it starts
  expect(sql.guards.some(guard => guard.includes("copy-sol"))).toBe(false);
  expect(sql.verify).toContain("b_goals");
  // The roadmap and its version are attributed to the org's author, who must exist
  expect(sql.statements[at("INSERT INTO \"Roadmaps\"")]).toContain("'user-1'");
  expect(sql.guards.some(guard => guard.includes('"Users"') && guard.includes("user-1"))).toBe(true);

  const undo = planToUndoSql(planned, copies);
  const undoAt = (start: string) => undo.statements.findIndex(statement => statement.startsWith(start));
  expect(undoAt("DELETE FROM \"Effects\"")).toBeLessThan(undoAt("DELETE GOAL COPY"));
  expect(undoAt("DELETE GOAL COPY")).toBeLessThan(undoAt("DELETE FROM \"RoadmapIterations\""));
  // The copies are the import's own; any other goal in the version stops the undo
  expect(undo.guards[0]).toContain(`"id" NOT IN ('copy-sol')`);
  // Without copies every goal in the version stops it: NOT IN over an empty list must not become "no goal at all"
  const plain = planToUndoSql(planned).guards[0];
  expect(plain).toContain(`EXISTS (SELECT 1 FROM "Goals" WHERE "roadmap_iteration_id" = '${planned.orgs[0].iterationId}' AND TRUE)`);
  expect(plain).not.toContain("NOT IN (NULL)");
  expect(undo.verify).toContain("b_goals");
});

test("a version is a draft shared with the org unless asked for published and public", () => {
  const iteration = (options: Partial<PlanOptions>) => planToSql(plan(options)).statements.filter(statement => statement.startsWith("INSERT INTO \"RoadmapIterations\""));
  const control = (options: Partial<PlanOptions>) => planToSql(plan(options)).statements.filter(statement => statement.startsWith("INSERT INTO \"AccessControls\""));
  expect(iteration({}).every(statement => statement.endsWith("1, 'DRAFT', NULL);"))).toBe(true);
  expect(control({}).every(statement => statement.endsWith("'ORG');"))).toBe(true);
  expect(iteration({ published: true }).every(statement => statement.endsWith(`1, 'PUBLISHED', ${SQL_UTC_NOW});`))).toBe(true);
  // A boolean column takes no 0 or 1
  const roadmap = (options: Partial<PlanOptions>) => planToSql(plan(options)).statements.filter(statement => statement.startsWith("INSERT INTO \"Roadmaps\""));
  expect(roadmap({}).every(statement => statement.includes("'2580', FALSE, NULL, ") || statement.includes("'2582', FALSE, NULL, "))).toBe(true);
  expect(roadmap({ hidden: true }).every(statement => statement.includes(", TRUE, NULL, "))).toBe(true);
  expect(control({ published: true, sharing: WorkshopSharing.Public }).every(statement => statement.endsWith("'PUBLIC');"))).toBe(true);
  // The report says who sees what, since a public, published roadmap shows everything at once
  expect(planToReport(plan({}), [])).toContain("skapas som utkast");
  expect(planToReport(plan({ published: true }), [])).toContain("organisationens medlemmar");
  expect(planToReport(plan({ published: true, sharing: WorkshopSharing.Public }), [])).toContain("även utan inloggning");
});

test("a row can name an origin outside the import, linked only where that action exists", () => {
  const withOrigins = String.fromCharCode(0xFEFF) + "Nr;Område;Åtgärd;Kommentar från workshopen;Målbana enligt workshopen;Mål-id;Ta med;Ursprung-id\r\n"
    + "A-01;Energi;Sol på tak;;Solkraft på tak;;ja;origin-1\r\n"
    + "U-02;Energi;Från en annan lista;;;;ja;\r\n";
  const rows = parseReview(withOrigins);
  expect(rows.map(row => row.originId)).toEqual(["origin-1", null]);
  expect(parseReview(review).every(row => row.originId === null)).toBe(true);

  const planned = planWorkshopImport(rows, parseGoalCatalogue(catalogue), workshop, [without], defaults);
  const [copy, own] = planned.orgs[0].actions;
  expect(copy.externalOriginId).toBe("origin-1");
  // A row without a workshop goal gets no empty field, and is filed under its area alone
  expect(own.fields.map(field => field.header)).toEqual(["TAG", "Område", "Workshop-nr"]);
  expect(own.indicatorParameter).toBe("Energi");
  expect(copy.fields.map(field => field.header)).toEqual(["TAG", "Område", "Målbana enligt workshopen", "Workshop-nr"]);

  const sql = planToSql(planned);
  // Inserted without an origin (it may not exist yet), then linked by a join that matches nothing when it does not
  expect(sql.statements.filter(statement => statement.startsWith("INSERT INTO \"Actions\"")).every(statement => statement.endsWith("NULL);"))).toBe(true);
  const link = sql.statements.filter(statement => statement.startsWith("UPDATE \"Actions\""));
  expect(link).toHaveLength(1);
  expect(link[0]).toContain(`WHEN '${copy.id}' THEN 'origin-1'`);
  expect(link[0]).not.toContain(own.id);
  // One level only: an action that is itself a copy is not taken as origin
  expect(link[0]).toContain('o."origin_action_id" IS NULL');
  // PostgreSQL's form of an update over a join: the other table in FROM, the target's column unqualified
  expect(link[0].startsWith('UPDATE "Actions" c SET "origin_action_id" = o."id" FROM "Actions" o WHERE o."id" = CASE c."id" WHEN ')).toBe(true);
  expect(sql.statements.indexOf(link[0])).toBeGreaterThan(sql.statements.findIndex(statement => statement.includes(own.id)));
  expect(sql.check).toContain("WHEN");
  expect(sql.verify).toContain("b_origins_present_but_unlinked");
  expect(planToReport(planned, [])).toContain("Ursprung-id");
  // Without the column nothing is linked or checked
  expect(planToSql(plan()).statements.some(statement => statement.startsWith("UPDATE"))).toBe(false);

  // One origin per action: not together with several orgs or an origin org
  expect(() => planWorkshopImport(rows, parseGoalCatalogue(catalogue), workshop, [withGoals, without], defaults)).toThrow(/Ursprung-id/);
});

test("a goal selection file gives the ids of its included rows", () => {
  const selection = String.fromCharCode(0xFEFF) + "Mål-id;Målbana;Ta med;Anmärkning\r\n"
    + "nat-sol;Solkraft tak;ja;\r\n"
    + "nat-vatten;Vattenkraft;nej;\"platshållare; utelämnad\"\r\n"
    + "nat-vind;Vindkraft;;\r\n";
  expect(parseGoalSelection(selection)).toEqual(["nat-sol", "nat-vind"]);
  expect(parseGoalSelection("Målbana;Mål-id\nSol;nat-sol\n")).toEqual(["nat-sol"]);
  expect(() => parseGoalSelection("Målbana;Ta med\nSol;ja\n")).toThrow(/Mål-id/);
  expect(() => parseGoalSelection("Mål-id\nnat-sol\nnat-sol\n")).toThrow(/twice/);
});
