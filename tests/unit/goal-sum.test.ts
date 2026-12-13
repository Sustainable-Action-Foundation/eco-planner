import { expect, test } from "playwright/test";
import { dominantUnit, goalSumReport, goalSumSql, goalSumSqlFile, planGoalSum, prefixGroup } from "../../scripts/lib/goalSum";
import type { GoalSumInput, SumSourceGoal } from "../../scripts/lib/goalSum";
import { Recipe } from "../../src/functions/recipe/recipe";
import { RecipeDataTypes } from "../../src/functions/recipe/types/enums";
import { GoalListing } from "../../src/lib/prisma/generated";
import type { DateValues } from "../../src/types";

/*
 * The plan for a goal that sums the goals under an indicator prefix: which
 * goals are summed, which years survive, that the stored recipe really is the
 * sum (it runs through the evaluator), and that the SQL guards and checks it.
 */

const PREFIX = "Key\\Industri\\Cementindustri";
const date = (year: number) => `${year}-01-01T00:00:00.000Z` as keyof DateValues;

function goal(leaf: string, unit: string | null, values: Record<number, number>, extra: Partial<SumSourceGoal> = {}): SumSourceGoal {
  return {
    id: crypto.randomUUID(),
    name: null,
    indicatorParameter: `${PREFIX}\\${leaf}`,
    listing: GoalListing.LISTED,
    dataSeriesId: crypto.randomUUID(),
    unit,
    dateValues: Object.fromEntries<number>(Object.entries(values).map(([year, value]) => [date(Number(year)), value])),
    ...extra,
  };
}

const coal = goal("Kol", "TWh", { 2022: 1, 2023: 1.1, 2024: 1.2, 2025: 1.3 });
const electricity = goal("El exkl elpannor", "TWh", { 2022: 0.4, 2023: 0.5, 2024: 0.6, 2025: 0.7 });
// Lost its first year, as some of the scenario's series have
const waste = goal("Övriga bränslen fossilt avfall mm", "TWh", { 2023: 0.8, 2024: 0.8, 2025: 0.8 });
const liquor = goal("Avlutar", "TWh", { 2022: 0, 2023: 0, 2024: 0, 2025: 0.25 }, { listing: GoalListing.UNLISTED });
const ccs = goal("CCS", "kton CO2", { 2022: 0, 2023: 100, 2024: 200, 2025: 300 });
const empty = goal("Vätgas", "TWh", {});

const input: GoalSumInput = {
  version: { iterationId: "version-id", roadmapName: "Scenariot", version: 1 },
  orgId: "org-id",
  authorId: "author-id",
  prefix: PREFIX,
  indicatorParameter: `${PREFIX}\\Total energianvändning`,
  name: "Cementindustri: total energianvändning",
  description: null,
  goals: [coal, electricity, waste, liquor, ccs, empty],
};

test.describe("planGoalSum", () => {
  test("sums the goals with the dominant unit, unlisted ones included, and names what is left out", async () => {
    const plan = await planGoalSum(input);
    expect(plan.unit).toBe("TWh");
    expect(plan.summed.map(source => source.id).sort()).toEqual([coal, electricity, waste, liquor].map(source => source.id).sort());
    expect(plan.leftOut.map(({ goal, reason }) => [goal.id, reason])).toEqual([[ccs.id, "annan enhet (kton CO2)"], [empty.id, "saknar värden"]]);
    expect(plan.descriptionText).toBe("Summan av alla energibärare i Cementindustri enligt scenariot: 4 målbanor i TWh. CCS, Vätgas ingår inte.");
    expect((JSON.parse(plan.description) as { type: string }).type).toBe("doc");
  });

  test("a year is in the sum only when every summed goal has a value for it", async () => {
    const plan = await planGoalSum(input);
    expect(Object.keys(plan.series.dateValues)).toEqual([date(2023), date(2024), date(2025)]);
    expect(plan.series.dateValues[date(2023)]).toBeCloseTo(2.4, 12);
    expect(plan.series.dateValues[date(2025)]).toBeCloseTo(3.05, 12);
    expect(plan.droppedYears).toEqual([{ year: 2022, missingIn: ["Övriga bränslen fossilt avfall mm"] }]);
  });

  test("the recipe is a formula over the summed series, linked to each of them", async () => {
    const plan = await planGoalSum(input);
    const recipe = Recipe.from(plan.series.recipe);
    expect(recipe.equation).toBe(["Avlutar", "El exkl elpannor", "Kol", "Övriga bränslen fossilt avfall mm"].map(name => `\${${name}}`).join(" + "));
    expect(recipe.variables.every(variable => variable.type === RecipeDataTypes.DataSeries)).toBe(true);
    expect(recipe.variables.map(variable => variable.type === RecipeDataTypes.DataSeries ? variable.dataSeriesId : null)).toEqual(plan.series.sourceIds);
    expect([...plan.series.sourceIds].sort()).toEqual([coal, electricity, waste, liquor].map(source => source.dataSeriesId as string).sort());
    expect(plan.series.unit).toBe("TWh");
  });

  test("goals sharing a display name still get a variable each", async () => {
    const twin = goal("Annat\\Kol", "TWh", { 2023: 1, 2024: 1, 2025: 1 });
    const plan = await planGoalSum({ ...input, goals: [coal, twin] });
    const names = Recipe.from(plan.series.recipe).variables.map(variable => variable.name);
    expect(new Set(names).size).toBe(2);
    expect(plan.series.dateValues[date(2023)]).toBeCloseTo(2.1, 12);
  });

  test("refuses what it cannot sum honestly", async () => {
    await expect(planGoalSum({ ...input, goals: [...input.goals, goal("Total energianvändning", "TWh", { 2023: 1 })] })).rejects.toThrow("already has a goal");
    await expect(planGoalSum({ ...input, goals: [coal, ccs] })).rejects.toThrow("No dominant unit");
    await expect(planGoalSum({ ...input, goals: [coal, ccs, empty] })).rejects.toThrow("No dominant unit");
    await expect(planGoalSum({ ...input, goals: [coal, { ...electricity, indicatorParameter: "Key\\Industri\\Cementindustrin\\El" }] })).rejects.toThrow("is not under");
    // No year in common
    await expect(planGoalSum({ ...input, goals: [goal("A", "TWh", { 2022: 1 }), goal("B", "TWh", { 2023: 1 })] })).rejects.toThrow(/no year that every series covers|no overlapping years/);
  });

  test("helpers", () => {
    expect(prefixGroup("Key\\Industri\\Järn och stål")).toBe("Järn och stål");
    expect(dominantUnit([coal, electricity, ccs, empty])).toBe("TWh");
    expect(() => dominantUnit([empty])).toThrow("has values");
  });
});

test.describe("goalSumSql", () => {
  test("one goal with its recipe, series, values and source links, guarded and checked", async () => {
    const plan = await planGoalSum(input);
    const sql = goalSumSql([plan]);
    const starts = sql.statements.map(statement => statement.slice(0, statement.indexOf("(")).trim());
    expect(starts).toEqual(["INSERT INTO \"Recipes\"", "INSERT INTO \"DataSeries\"", "INSERT INTO \"DateRecords\"", "INSERT INTO \"_source_data_series\"", "INSERT INTO \"Goals\""]);
    expect(sql.statements[2].match(/\('\d{4}-01-01', /g)).toHaveLength(3);
    expect(sql.statements[3].match(/\('[^']+', '[^']+'\)/g)).toHaveLength(4);
    const goalInsert = sql.statements[4];
    expect(goalInsert).toContain("'Cementindustri: total energianvändning'");
    expect(goalInsert).toContain("E'Key\\\\Industri\\\\Cementindustri\\\\Total energianvändning', 'LISTED', 'author-id', 'version-id'");
    // No baseline, no history
    expect(goalInsert.endsWith(", NULL, NULL);")).toBe(true);

    expect(sql.guards).toHaveLength(3);
    expect(sql.guards[0]).toContain("already has a goal with this indicator parameter");
    // All six goals under the prefix, counted without LIKE
    expect(sql.guards[1]).toContain("starts_with(\"indicator_parameter\", E'Key\\\\Industri\\\\Cementindustri\\\\')) <> 6");
    // 4 + 4 + 3 + 4 source values adding up to 9.45
    expect(sql.guards[2]).toContain(") <> 15");
    expect(sql.guards[2]).toMatch(/- 9\.45\d*\) > 9\.45\d*e-9/);
    expect(sql.check).toContain("IS DISTINCT FROM 1\n");
    // One row per count: its name, what is stored, what the plan expects
    const rows = sql.verify.split("\n").filter(line => line.startsWith("  ("));
    expect(rows.map(row => [row.slice(3, row.indexOf(", ")), row.slice(row.lastIndexOf(", ") + 2).replace(/\),?$/, "")])).toEqual([
      ["'cementindustri_goal'", "1"],
      ["'cementindustri_values'", "3"],
      ["'cementindustri_source_links'", "4"],
      ["'cementindustri_years_off'", "0"],
      ["'cementindustri_years_short'", "0"],
    ]);
    expect(sql.verify.endsWith(') AS counts ("count", "stored", "expected");')).toBe(true);
  });

  test("several sums share one file, each with its own guards", async () => {
    const steelPrefix = "Key\\Industri\\Järn och stål";
    const steel = await planGoalSum({
      ...input,
      prefix: steelPrefix,
      indicatorParameter: `${steelPrefix}\\Total energianvändning`,
      name: "Järn och stål: total energianvändning",
      goals: [coal, electricity].map(source => ({ ...source, id: crypto.randomUUID(), dataSeriesId: crypto.randomUUID(), indicatorParameter: source.indicatorParameter.replace(PREFIX, steelPrefix) })),
    });
    const plans = [await planGoalSum(input), steel];
    const sql = goalSumSql(plans);
    expect(sql.guards).toHaveLength(6);
    expect(sql.statements.filter(statement => statement.startsWith("INSERT INTO \"Goals\""))).toHaveLength(2);
    expect(sql.verify).toContain("('j_rn_och_st_l_goal', (");
    const file = goalSumSqlFile(plans, new Date("2026-11-11T08:00:00Z"));
    // Every guard is inside the one transaction, ahead of the first insert
    expect(file.indexOf("\nBEGIN;\n")).toBeGreaterThan(-1);
    expect(file.indexOf("\nBEGIN;\n")).toBeLessThan(file.indexOf("Cementindustri: the version already has a goal"));
    const lastGuard = file.indexOf("Järn och stål: the summed goals'' values changed");
    expect(lastGuard).toBeGreaterThan(-1);
    expect(lastGuard).toBeLessThan(file.indexOf("INSERT INTO"));
    expect(file.indexOf("The stored rows do not match the plan")).toBeLessThan(file.indexOf("\nCOMMIT;"));
    expect(file.match(/^BEGIN;$/gm)).toHaveLength(1);
  });
});

test.describe("goalSumReport", () => {
  test("says what is summed, what is not, which years fall away, and shows the addition", async () => {
    const report = goalSumReport([await planGoalSum(input)], [2022, 2025]);
    expect(report).toContain("- Summerade målbanor: 4 av 6 under prefixet");
    expect(report).toContain("- Olistade målbanor som ingår i summan: Avlutar");
    expect(report).toContain("- Utelämnade: CCS (annan enhet (kton CO2)), Vätgas (saknar värden)");
    expect(report).toContain("- År i summan: 2023–2025 (3 år)");
    expect(report).toContain("2022 (saknas i Övriga bränslen fossilt avfall mm)");
    // 2022 is not in the sum, so it is not a column
    expect(report).toContain("| Målbana | 2025 |");
    expect(report).toContain("| Avlutar (olistad) | 0,25 |");
    expect(report).toContain("| **Summa (TWh)** | **3,05** |");
  });
});
