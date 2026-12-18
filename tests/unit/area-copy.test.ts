import { expect, test } from "playwright/test";
import { areaCopyCounts, areaCopyGoalStatements, areaCopyReport, areaCopySql, areaCopySqlFile, areaCopyStored, areaCopyUndoStatements, planAreaCopy, richText } from "../../scripts/lib/areaCopy";
import type { AreaCopyInput } from "../../scripts/lib/areaCopy";
import { CopyMethod } from "../../scripts/lib/leapCopyPlan";
import type { NationalGoalSeed } from "../../scripts/lib/leapCopyPlan";
import { curatedKey, snapshotDateValues } from "../../scripts/lib/statisticsSnapshot";
import { SQL_UTC_NOW } from "../../scripts/lib/sqlLiterals";
import type { StatisticsSnapshot } from "../../scripts/lib/statisticsSnapshot";
import { externalSelectionKey } from "../../src/functions/recipe/extractors";
import { Recipe } from "../../src/functions/recipe/recipe";
import { RecipeDataTypes } from "../../src/functions/recipe/types/enums";
import { GeoAreaType, GoalListing } from "../../src/lib/prisma/generated";
import type { ApiSelectionItem, DatasetKeys } from "../../src/lib/api/apiTypes";
import type { TFunction } from "i18next";
import { readPostgresLiteral } from "../lib/sql";

/*
 * The plan for copying a national scenario into an area as a roadmap of its
 * own: what is stored per goal, and that the SQL and the report say the same
 * thing as the plan. The scaling itself is covered by leap-copy-plan.test.ts.
 */

const t = ((key: string, options?: Record<string, unknown>) => options ? `${key} ${JSON.stringify(options)}` : key) as TFunction;
const K = "Key\\";

const years = (from: number, to: number, value: (year: number) => number) =>
  Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [String(from + i), value(from + i)]));

function goal(indicatorParameter: string, unit: string | null, value: (year: number) => number, extra: Partial<NationalGoalSeed> = {}): NationalGoalSeed {
  return {
    id: crypto.randomUUID(),
    name: null,
    description: null,
    indicatorParameter,
    listing: GoalListing.LISTED,
    unit,
    dataSeriesId: crypto.randomUUID(),
    dateValues: snapshotDateValues({ dataset: "SCB", tableId: "goal", selection: [], values: years(2022, 2030, value) }),
    ...extra,
  };
}

const selectionKey = (dataset: DatasetKeys, tableId: string, selection: Record<string, string>) =>
  externalSelectionKey(dataset, tableId, Object.entries(selection).map(([variableCode, code]): ApiSelectionItem => ({ variableCode, valueCodes: [code] })));

// Boden is a hundredth of the nation; 500 electric cars locally in 2024
const statistics: StatisticsSnapshot = {
  fetchedAt: "2026-11-10T00:00:00.000Z",
  errors: {},
  series: {
    [selectionKey("SCB", "TAB628", { ContentsCode: "BE0101U2", Kon: "1+2", Region: "2582" })]: { dataset: "SCB", tableId: "TAB628", selection: [], values: years(2015, 2024, () => 100_000) },
    [selectionKey("SCB", "TAB628", { ContentsCode: "BE0101U2", Kon: "1+2", Region: "00" })]: { dataset: "SCB", tableId: "TAB628", selection: [], values: years(2015, 2024, () => 10_000_000) },
    [curatedKey("cars-by-fuel", "electric", "2582")]: { dataset: "Trafa", tableId: "t10026", selection: [{ variableCode: "drivmedel", valueCodes: ["103"] }], values: years(2020, 2024, year => 100 * (year - 2019)) },
  },
};

const electric = goal(`${K}Landtransporter\\Personbilar\\Elbilar\\Antal bilar`, null, year => 1_000_000 * (year - 2021));
const nuclear = goal(`${K}Energiomvandlingsanläggningar\\Insatta bränslen för elproduktion\\Kärnbränsle`, "TWh", () => 138, { listing: GoalListing.UNLISTED });
const other = goal(`${K}Luftfart\\Något helt annat`, "TWh", () => 50, { name: "O'Hare \\ annat", description: "" });

const input: AreaCopyInput = {
  source: { roadmapId: "source-roadmap", roadmapName: "Scenariot", iterationId: "source-version", version: 3, goalCount: 3 },
  area: { code: "2582", name: "Boden", type: GeoAreaType.MUNICIPALITY },
  orgId: "org-id",
  authorId: "author-id",
  name: "Boden – Scenariot",
  goals: [electric, nuclear, other],
};

test.describe("planAreaCopy", () => {
  test("the roadmap is the area's, published, public and a child of the source", async () => {
    const plan = await planAreaCopy(t, input, statistics);
    expect(plan.roadmap.type).toBe("MUNICIPAL");
    expect(plan.roadmap.actor).toBe("Boden");
    expect(plan.accessControl.sharing).toBe("PUBLIC");
    expect(plan.iteration).toMatchObject({ version: 1, targetVersion: 3, status: "PUBLISHED" });
    expect((JSON.parse(plan.roadmap.description) as { type: string }).type).toBe("doc");
    expect(richText("x")).toBe('{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x"}]}]}');
  });

  test("the parent link can be left out, without touching what the copies read", async () => {
    const plan = await planAreaCopy(t, { ...input, linkParent: false }, statistics);
    expect(plan.iteration.targetVersion).toBeNull();
    const { statements } = areaCopySql(plan);
    expect(statements[1]).toContain("'2582', NULL, 'author-id'");
    expect(statements[2]).toContain(", 1, NULL, 'PUBLISHED'");
    for (const copy of plan.copies) expect(copy.series.sourceIds).toContain(copy.source.dataSeriesId);
    const linked = areaCopySql(await planAreaCopy(t, input, statistics)).statements;
    expect(linked[1]).toContain("'2582', 'source-roadmap', 'author-id'");
    expect(linked[2]).toContain(", 1, 3, 'PUBLISHED'");
  });

  test("every goal keeps its identity and gets a recipe over the source goal's series", async () => {
    const plan = await planAreaCopy(t, input, statistics);
    expect(plan.skipped).toEqual([]);
    expect(plan.copies.map(copy => copy.method)).toEqual([CopyMethod.Local, CopyMethod.Zero, CopyMethod.Population]);
    for (const copy of plan.copies) {
      expect(copy.series.sourceIds).toContain(copy.source.dataSeriesId);
      expect(copy.baseline.unit).toBe(copy.series.unit);
      expect(Object.keys(copy.series.dateValues)).toHaveLength(9);
      // Stored like the goal API stores it: no external variables left, the statistics read as series of the org
      const variables = Recipe.from(copy.series.recipe).variables;
      expect(variables.some(variable => variable.type === RecipeDataTypes.External)).toBe(false);
      const externalIds = plan.externals.map(external => external.id);
      for (const id of copy.series.sourceIds) expect([copy.source.dataSeriesId, ...externalIds]).toContain(id);
      // The baseline holds the first value every year
      expect(new Set(Object.values(copy.baseline.dateValues)).size).toBe(1);
      expect(Object.values(copy.baseline.dateValues)[0]).toBe(copy.series.dateValues["2022-01-01T00:00:00.000Z"]);
    }
  });

  test("a scaled copy keeps the source's unit, a copy following a local statistic takes the statistic's", async () => {
    const missingUnit = goal(`${K}Luftfart\\Utan enhet`, "", () => 1);
    const [local, zero, population, missing] = (await planAreaCopy(t, { ...input, goals: [...input.goals, missingUnit] }, statistics)).copies;
    // The catalog counts cars in "antal"; the national goal is unitless and the evaluator leaves the ratio uncancelled
    expect(local.series.unit).toBe("antal");
    expect(local.historical?.unit).toBe("antal");
    expect(zero.series.unit).toBe("TWh");
    expect(population.series.unit).toBe("TWh");
    // A missing unit stays missing rather than becoming "unitless"
    expect(missing.series.unit).toBe("");
    expect(missing.evaluatedUnit).toBeNull();
  });

  test("the methods give the area's numbers", async () => {
    const [local, zero, population] = (await planAreaCopy(t, input, statistics)).copies;
    // Anchored in 2024: 500 locally, 3 000 000 nationally
    expect(local.series.dateValues["2030-01-01T00:00:00.000Z"]).toBeCloseTo(1500, 6);
    expect(Object.values(zero.series.dateValues).every(value => value === 0)).toBe(true);
    // A hundredth of the people, a hundredth of the goal
    expect(population.series.dateValues["2030-01-01T00:00:00.000Z"]).toBeCloseTo(0.5, 9);
  });

  test("only a copy following a local statistic gets it as history, as a series of its own", async () => {
    const plan = await planAreaCopy(t, input, statistics);
    const [local, zero, population] = plan.copies;
    expect(zero.historical).toBeNull();
    expect(population.historical).toBeNull();
    const statistic = plan.externals.find(external => external.key === curatedKey("cars-by-fuel", "electric", "2582"));
    expect(local.historical?.sourceIds).toEqual([statistic?.id]);
    expect(local.historical?.id).not.toBe(statistic?.id);
    expect(local.historical?.dateValues).toEqual(statistic?.dateValues);
  });

  test("a goal no method works for is skipped with the reasons", async () => {
    const plan = await planAreaCopy(t, { ...input, goals: [other] }, { ...statistics, series: {} });
    expect(plan.copies).toEqual([]);
    expect(plan.skipped).toHaveLength(1);
    expect(plan.skipped[0].failures.join()).toContain("SCB TAB628");
  });
});

test.describe("areaCopySql", () => {
  test("the statements cover the plan's rows, in dependency order", async () => {
    const plan = await planAreaCopy(t, input, statistics);
    const counts = areaCopyCounts(plan);
    const { statements } = areaCopySql(plan);
    const count = (table: string) => statements.filter(statement => statement.startsWith(`INSERT INTO "${table}"`)).length;
    // Three statistics (two populations, electric cars), and per goal a series and a baseline, plus one history
    expect(counts).toMatchObject({ goals: 3, listed: 2, unlisted: 1, series: 3 + 3 * 2 + 1 });
    expect(count("AccessControls")).toBe(1);
    expect(count("Roadmaps")).toBe(1);
    expect(count("RoadmapIterations")).toBe(1);
    expect(count("Recipes")).toBe(counts.recipes);
    expect(count("DataSeries")).toBe(counts.series);
    expect(count("Goals")).toBe(3);
    const records = statements.filter(statement => statement.startsWith("INSERT INTO \"DateRecords\"")).join("").match(/\('\d{4}-01-01', /g);
    expect(records).toHaveLength(counts.records);
    const links = statements.filter(statement => statement.startsWith("INSERT INTO \"_source_data_series\"")).join("").match(/\('[^']+', '[^']+'\)/g);
    expect(links).toHaveLength(counts.links);

    const first = (table: string) => statements.findIndex(statement => statement.startsWith(`INSERT INTO "${table}"`));
    const order = ["AccessControls", "Roadmaps", "RoadmapIterations", "Recipes", "DataSeries", "_source_data_series", "Goals"].map(first);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(statements.findLastIndex(statement => statement.startsWith("INSERT INTO \"Recipes\""))).toBeLessThan(first("DataSeries"));
  });

  test("strings are escaped and every statement is a single line", async () => {
    const plan = await planAreaCopy(t, input, statistics);
    const { statements } = areaCopySql(plan);
    const goalInsert = statements.find(statement => statement.startsWith("INSERT INTO \"Goals\"") && statement.includes("Hare"));
    // A backslash is an ordinary character in a plain PostgreSQL literal, so these are escape strings; read back, they are the texts
    const name = "E'O''Hare \\\\ annat'";
    const indicator = "E'Key\\\\Luftfart\\\\Något helt annat'";
    expect(readPostgresLiteral(name)).toBe("O'Hare \\ annat");
    expect(readPostgresLiteral(indicator)).toBe("Key\\Luftfart\\Något helt annat");
    // An empty description stays empty, a missing one stays NULL
    expect(goalInsert).toContain(`${name}, '', ${indicator}, `);
    expect(statements.find(statement => statement.startsWith("INSERT INTO \"Goals\"") && statement.includes("Elbilar"))).toContain(`VALUES ('${plan.copies[0].id}', ${SQL_UTC_NOW}, ${SQL_UTC_NOW}, NULL, NULL, `);
    // The recipe goes into the json column as the text it is
    const recipeInsert = statements.find(statement => statement.startsWith("INSERT INTO \"Recipes\"")) ?? "";
    const recipeLiteral = /VALUES \('[^']+', (.*), 'org-id'\);$/.exec(recipeInsert)?.[1] ?? "";
    expect(JSON.parse(readPostgresLiteral(recipeLiteral))).toEqual(plan.externals[0].recipe);
    for (const statement of statements) expect(statement).not.toContain("\n");
  });

  test("the file guards against a second run and a changed source, and checks before it commits", async () => {
    const plan = await planAreaCopy(t, input, statistics);
    const file = areaCopySqlFile(plan, new Date("2026-11-10T12:00:00Z"));
    const position = (text: string) => { const index = file.indexOf(text); expect(index, text).toBeGreaterThan(-1); return index; };
    // The guards are the first thing the transaction does: whatever applies the file, a guard that raises leaves nothing written
    expect(position("\nBEGIN;\n")).toBeLessThan(position("already has a roadmap with this name; nothing written"));
    expect(position("already has a roadmap with this name; nothing written")).toBeLessThan(position("\"roadmap_iteration_id\" = 'source-version') <> 3"));
    expect(position("\"roadmap_iteration_id\" = 'source-version') <> 3")).toBeLessThan(position("INSERT INTO \"AccessControls\""));
    expect(position("The stored rows do not match the plan")).toBeLessThan(position("\nCOMMIT;"));
    expect(position("\nCOMMIT;")).toBeLessThan(position("('goals', (SELECT COUNT(*) FROM \"Goals\" g WHERE g.\"roadmap_iteration_id\" = '" + plan.iteration.id + "'), 3)"));
    expect(file.startsWith("-- Boden – Scenariot")).toBe(true);
    // psql stops at the first error, and reads the file as UTF-8 whatever the terminal says
    expect(position("\n\\set ON_ERROR_STOP on\n")).toBeLessThan(position("SET client_encoding = 'UTF8';"));
    expect(position("SET client_encoding = 'UTF8';")).toBeLessThan(position("\nBEGIN;\n"));
    expect(file.match(/^(BEGIN|COMMIT);$/gm)).toEqual(["BEGIN;", "COMMIT;"]);
    // Each guard is a block of its own that raises
    expect(file.match(/^DO \$guard\$$/gm)).toHaveLength(3);
    expect(file.match(/RAISE EXCEPTION USING MESSAGE = '/g)).toHaveLength(3);
    expect(file).not.toContain("`");
  });

  test("a non-finite value never reaches the SQL", async () => {
    const plan = await planAreaCopy(t, input, statistics);
    plan.copies[0].series.dateValues["2022-01-01T00:00:00.000Z"] = Number.NaN;
    expect(() => areaCopySql(plan)).toThrow("Not a storable number");
  });
});

test.describe("a copy of some goals into a version that exists", () => {
  test("only the chosen goals are copied, into the given version, without a roadmap of their own", async () => {
    const into = { roadmapId: "ws-roadmap", iterationId: "ws-version" };
    const plan = await planAreaCopy(t, { ...input, only: new Set([electric.id, other.id]), into }, statistics);
    expect(plan.copies.map(copy => copy.source.id)).toEqual([electric.id, other.id]);
    expect(plan.iteration.id).toBe("ws-version");
    expect(plan.roadmap.id).toBe("ws-roadmap");

    const statements = areaCopyGoalStatements(plan);
    expect(statements.some(statement => /INSERT INTO "(AccessControls|Roadmaps|RoadmapIterations)"/.test(statement))).toBe(false);
    const goals = statements.filter(statement => statement.startsWith("INSERT INTO \"Goals\""));
    expect(goals).toHaveLength(2);
    expect(goals.every(statement => statement.includes("'ws-version'"))).toBe(true);
    // The rest of the scenario is there for the recipes to read, not to be copied
    expect(statements.some(statement => statement.includes("Kärnbränsle"))).toBe(false);
    // Authors are cosmetic: without one the goals and the series are stored authorless
    expect(statements.some(statement => statement.includes("'author-id'"))).toBe(true);
    const authorless = areaCopyGoalStatements(await planAreaCopy(t, { ...input, authorId: null, only: new Set([electric.id]), into }, statistics));
    expect(authorless.some(statement => statement.includes("author-id"))).toBe(false);
    expect(authorless.filter(statement => statement.startsWith("INSERT INTO \"DataSeries\"")).every(statement => statement.includes(`${SQL_UTC_NOW}, 'org-id', NULL, `))).toBe(true);
    expect(authorless.filter(statement => statement.startsWith("INSERT INTO \"Goals\"")).every(statement => /'LISTED', NULL, 'ws-version'/.test(statement))).toBe(true);
    // A roadmap of its own is what areaCopySql writes, so it refuses this plan
    expect(() => areaCopySql(plan)).toThrow(/existing version/);

    expect(areaCopyStored(plan, "a_").find(([name]) => name === "a_goals")?.[2]).toBe(2);
    // The undo names every stored goal, series and recipe, goals first
    const undo = areaCopyUndoStatements(plan);
    expect(undo[0].startsWith("DELETE FROM \"Goals\"")).toBe(true);
    for (const copy of plan.copies) {
      expect(undo[0]).toContain(copy.id);
      for (const series of [copy.series, copy.baseline, ...(copy.historical ? [copy.historical] : [])]) {
        expect(undo.some(statement => statement.startsWith("DELETE FROM \"DataSeries\"") && statement.includes(series.id))).toBe(true);
        expect(undo.some(statement => statement.startsWith("DELETE FROM \"Recipes\"") && statement.includes(series.recipeId))).toBe(true);
      }
    }
    for (const external of plan.externals) expect(undo.some(statement => statement.startsWith("DELETE FROM \"DataSeries\"") && statement.includes(external.id))).toBe(true);
  });
});

test.describe("areaCopyReport", () => {
  test("counts per method and lists the fallbacks, the zeroed and the skipped with reasons", async () => {
    const plan = await planAreaCopy(t, input, statistics);
    plan.skipped.push({ goal: goal(`${K}Industri\\Utan serie`, null, () => 1), failures: ["källans mål saknar dataserie"] });
    const report = areaCopyReport(plan, { live: 2, fromSnapshot: [{ label: "SCB TAB1", reason: "429" }], snapshotDate: "2026-09-15T00:00:00.000Z", noRows: ["Trafa t10021"], failed: [] });
    expect(report).toContain("- Mål som kopieras: 3 (2 listade, 1 olistade)");
    expect(report).toContain("| Befolkningskvot (reserv) | 1 |");
    expect(report).toContain("| Nollställd (punktkälla) | 1 |");
    expect(report).toContain("## Befolkningskvot som reserv (1)");
    expect(report).toContain("raden har ingen skalningsregel och ingen lokal statistik");
    expect(report).toContain("## Nollställda (1)");
    expect(report).toContain("Insatta bränslen för elproduktion › Kärnbränsle");
    expect(report).toContain("## Hoppas över (1)");
    expect(report).toContain("- Industri › Utan serie: källans mål saknar dataserie");
    expect(report).toContain("- Mål som sparas med annan enhet än källans (kopian följer en lokal statistik och har dess enhet): 1");
    expect(report).toContain('  - "(enhetslös)" → "antal" (1): Landtransporter › Personbilar › Elbilar › Antal bilar');
    expect(report).toContain("ögonblicksbilden (2026-09-15) i stället: 1");
    expect(report).toContain("  - SCB TAB1: 429");
    expect(report).toContain("  - Trafa t10021");
    // The population copy in its last year: a hundredth of 50
    expect(report).toMatch(/O'Hare \\ annat \(Luftfart › Något helt annat\) \| TWh \| population \| 2030 \| 50 \| 0,5 \| 1 % \|/);
  });
});
