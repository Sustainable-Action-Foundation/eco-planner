/**
 * Planning half of adding a goal that is the sum of the goals under one
 * indicator prefix, in the same roadmap version (see scripts/prisma/sum-goals.ts):
 * the energy carriers of one industry in a national scenario, say. Pure apart
 * from id generation.
 *
 * The new goal is stored the way the goal form stores a formula goal: a recipe
 * with one data series variable per summed goal, joined by `+`, linked to those
 * series through `_source_data_series`, with the values the recipe evaluates to.
 * So the app shows where the number comes from and recalculates it when a
 * source changes.
 *
 * Only goals sharing the prefix's dominant unit are summed; the rest are named
 * in the report. The evaluator carries a missing year along, so a year is in
 * the sum only when every summed series has a value for it.
 */

import { randomUUID } from "node:crypto";
import { goalDisplayName, indicatorParameterContext, indicatorParameterLeaf } from "@/functions/goalName";
import { Recipe } from "@/functions/recipe/recipe";
import { RecipeDataTypes, VectorIndexPickerOptions } from "@/functions/recipe/types/enums";
import { serializeUnit } from "@/functions/unit";
import { GoalListing } from "@/lib/prisma/generated";
import { UnitFlags } from "@/types/enums";
import type { DataSeriesVariable } from "@/functions/recipe/types";
import type { DataSeries, DateValues } from "@/types";
import { richText } from "./areaCopy";
import { goalStatement, raiseIf, seriesStatements, sqlFile, sqlNumber, sqlString, storedChecks } from "./planSql";
import type { PlanSql, SeriesRow, StoredCount } from "./planSql";

/** A goal under the prefix, as read from the database. */
export type SumSourceGoal = {
  id: string;
  name: string | null;
  indicatorParameter: string;
  listing: GoalListing;
  /** Null for a goal without a series */
  dataSeriesId: string | null;
  /** The series' unit as stored ("" missing, null unitless) */
  unit: string | null;
  dateValues: DateValues;
};

export type GoalSumInput = {
  version: { iterationId: string, roadmapName: string, version: number };
  /** The org that owns the roadmap, and so the new series and recipe */
  orgId: string;
  authorId: string;
  /** Without a trailing backslash: `Key\Industri\Cementindustri` */
  prefix: string;
  /** The new goal's indicator parameter and name; `description` null writes the default one */
  indicatorParameter: string;
  name: string | null;
  description: string | null;
  /** Every goal of the version under the prefix */
  goals: SumSourceGoal[];
};

export type PlannedSum = {
  input: GoalSumInput;
  goalId: string;
  unit: string | null;
  /** The description as stored (rich text) and as plain text */
  description: string;
  descriptionText: string;
  summed: SumSourceGoal[];
  leftOut: { goal: SumSourceGoal, reason: string }[];
  series: SeriesRow;
  /** Years some summed series has a value for but the sum does not, with the goals missing them */
  droppedYears: { year: number, missingIn: string[] }[];
};

const yearOf = (date: string) => new Date(date).getUTCFullYear();
const unitName = (unit: string | null) => unit === null ? "enhetslös" : unit === "" ? "enhet saknas" : unit;
const hasValues = (goal: SumSourceGoal) => goal.dataSeriesId !== null && Object.keys(goal.dateValues).length > 0;

/** The last segment of the prefix: the industry, the sector, whatever the goals are grouped by. */
export function prefixGroup(prefix: string): string {
  return indicatorParameterLeaf(prefix);
}

/** The unit most of the goals with values have. A tie is an error: there is no telling which unit the total should be in. */
export function dominantUnit(goals: SumSourceGoal[]): string | null {
  const counts = new Map<string | null, number>();
  for (const goal of goals.filter(hasValues)) counts.set(goal.unit, (counts.get(goal.unit) ?? 0) + 1);
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length === 0) throw new Error("No goal under the prefix has values");
  if (ranked.length > 1 && ranked[0][1] === ranked[1][1]) throw new Error(`No dominant unit: ${ranked.map(([unit, count]) => `${count} × ${unitName(unit)}`).join(", ")}`);
  return ranked[0][0];
}

/** The sum of the goals under the prefix that share its dominant unit, as a goal of the same version. */
export async function planGoalSum(input: GoalSumInput): Promise<PlannedSum> {
  const prefix = `${input.prefix}\\`;
  const stray = input.goals.find(goal => !goal.indicatorParameter.startsWith(prefix));
  if (stray) throw new Error(`${stray.indicatorParameter} is not under ${input.prefix}`);
  if (input.goals.some(goal => goal.indicatorParameter === input.indicatorParameter)) throw new Error(`The version already has a goal with the indicator parameter ${input.indicatorParameter}`);

  const unit = dominantUnit(input.goals);
  const summed: SumSourceGoal[] = [];
  const leftOut: PlannedSum["leftOut"] = [];
  for (const goal of [...input.goals].sort((a, b) => a.indicatorParameter.localeCompare(b.indicatorParameter, "sv"))) {
    if (!hasValues(goal)) leftOut.push({ goal, reason: "saknar värden" });
    else if (goal.unit !== unit) leftOut.push({ goal, reason: `annan enhet (${unitName(goal.unit)})` });
    else summed.push(goal);
  }
  if (summed.length < 2) throw new Error(`Only ${summed.length} goal under ${input.prefix} to sum`);

  // One variable per summed series, named after the goal so the formula reads as what it is
  const names = summed.map(goal => goalDisplayName({ name: goal.name, indicator_parameter: goal.indicatorParameter }));
  const variables: DataSeriesVariable[] = summed.map((goal, index) => ({
    id: randomUUID(),
    name: names.indexOf(names[index]) === index && names.lastIndexOf(names[index]) === index ? names[index] : `${names[index]} (${index + 1})`,
    type: RecipeDataTypes.DataSeries,
    pick: VectorIndexPickerOptions.Default,
    // The series' own unit
    unit: UnitFlags.Missing,
    dataSeriesId: goal.dataSeriesId,
    value: null,
  }));
  const group = prefixGroup(input.prefix);
  const recipe = new Recipe({
    name: `Summa av ${summed.length} målbanor i ${group}`,
    equation: variables.map(variable => `\${${variable.name}}`).join(" + "),
    variables,
  });

  const byId = new Map(summed.map(goal => [goal.dataSeriesId, goal]));
  const getSeries = (id: string): Promise<DataSeries | null> => {
    const goal = byId.get(id);
    if (!goal) return Promise.resolve(null);
    return Promise.resolve({ id, unit: goal.unit, values: Object.entries(goal.dateValues).map(([date, value]) => ({ timestamp: new Date(date), value, data_series_id: id })) });
  };
  const evaluated = await recipe.evaluate([], { dataSeriesGetter: getSeries });
  if (!evaluated) throw new Error(`The sum under ${input.prefix} did not evaluate`);
  // A year without a value in the result is a year some series lacks
  const dateValues: DateValues = Object.fromEntries<number>(Object.entries(evaluated.dateValues).filter(([, value]) => Number.isFinite(value)));
  if (Object.keys(dateValues).length === 0) throw new Error(`The sum under ${input.prefix} has no year that every series covers`);
  const evaluatedUnit = serializeUnit(evaluated.unit);
  if (evaluatedUnit !== unit) throw new Error(`The sum under ${input.prefix} evaluates to the unit "${unitName(evaluatedUnit)}", not the goals' "${unitName(unit)}"`);

  // The evaluator's answer against plain addition, year by year: a mismatch means the recipe is not the sum it claims to be
  for (const [date, value] of Object.entries(dateValues) as [keyof DateValues, number][]) {
    const expected = summed.reduce((sum, goal) => sum + (goal.dateValues[date] ?? Number.NaN), 0);
    if (!(Math.abs(value - expected) <= 1e-9 * Math.max(1, Math.abs(expected)))) throw new Error(`The sum under ${input.prefix} is ${value} in ${yearOf(date)}, but the series add up to ${expected}`);
  }

  const years = new Set(Object.keys(dateValues).map(yearOf));
  const allYears = [...new Set(summed.flatMap(goal => Object.keys(goal.dateValues).map(yearOf)))].sort((a, b) => a - b);
  const droppedYears = allYears.filter(year => !years.has(year)).map(year => ({
    year,
    missingIn: summed.filter(goal => !Object.keys(goal.dateValues).some(date => yearOf(date) === year)).map(goal => goalDisplayName({ name: goal.name, indicator_parameter: goal.indicatorParameter })),
  }));

  const excluded = leftOut.map(({ goal }) => goalDisplayName({ name: goal.name, indicator_parameter: goal.indicatorParameter }));
  const descriptionText = input.description
    ?? `Summan av alla energibärare i ${group} enligt scenariot: ${summed.length} målbanor i ${unitName(unit)}.${excluded.length ? ` ${excluded.join(", ")} ingår inte.` : ""}`;

  return {
    input,
    goalId: randomUUID(),
    unit,
    description: richText(descriptionText),
    descriptionText,
    summed,
    leftOut,
    series: { id: randomUUID(), recipeId: randomUUID(), recipe: recipe.serialize(), unit, dateValues, sourceIds: summed.map(goal => goal.dataSeriesId as string) },
    droppedYears,
  };
}

// --- SQL --------------------------------------------------------------------

/** Tolerance for comparing sums of doubles: relative, with a floor for totals near zero */
const closeTo = (expression: string, expected: number) => `ABS((${expression}) - ${sqlNumber(expected)}) > ${sqlNumber(1e-9 * Math.max(1, Math.abs(expected)))}`;

/**
 * The plans as SQL: one transaction for all of them. Guards per plan: no goal
 * with the new indicator parameter yet (a second run), the same goals under the
 * prefix, and the same source values as when the sum was computed.
 */
export function goalSumSql(plans: PlannedSum[]): PlanSql {
  const guards: string[] = [];
  const statements: string[] = [];
  const stored: StoredCount[] = [];

  for (const plan of plans) {
    const { input, series } = plan;
    const iteration = sqlString(input.version.iterationId);
    const prefix = `${input.prefix}\\`;
    const sources = series.sourceIds.map(sqlString).join(", ");
    const sourceValues = plan.summed.flatMap(goal => Object.values(goal.dateValues));
    const group = prefixGroup(input.prefix);
    const newGoal = `SELECT COUNT(*) FROM \`Goals\` g WHERE g.\`roadmap_iteration_id\` = ${iteration} AND g.\`indicator_parameter\` = ${sqlString(input.indicatorParameter)}`;

    guards.push(
      raiseIf(`(${newGoal}) > 0`, `${group}: the version already has a goal with this indicator parameter; nothing written`),
      // LEFT rather than LIKE: the prefix is full of backslashes
      raiseIf(
        `(SELECT COUNT(*) FROM \`Goals\` WHERE \`roadmap_iteration_id\` = ${iteration} AND LEFT(\`indicator_parameter\`, ${prefix.length}) = ${sqlString(prefix)}) <> ${input.goals.length}`,
        `${group}: the goals under the prefix changed since this file was generated; nothing written`,
      ),
      raiseIf(
        `(SELECT COUNT(*) FROM \`DateRecords\` WHERE \`data_series_id\` IN (${sources})) <> ${sourceValues.length}\n     OR ${closeTo(`SELECT SUM(\`value\`) FROM \`DateRecords\` WHERE \`data_series_id\` IN (${sources})`, sourceValues.reduce((sum, value) => sum + value, 0))}`,
        `${group}: the summed goals' values changed since this file was generated; nothing written`,
      ),
    );

    statements.push(
      ...seriesStatements([series], input.orgId, input.authorId),
      goalStatement({
        id: plan.goalId,
        name: input.name,
        description: plan.description,
        indicatorParameter: input.indicatorParameter,
        listing: GoalListing.LISTED,
        authorId: input.authorId,
        iterationId: input.version.iterationId,
        dataSeriesId: series.id,
        // Like the scenario's own goals: no baseline, no history
        baselineId: null,
        historicalId: null,
      }),
    );

    const key = group.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "sum";
    const seriesOfGoal = `SELECT g.\`data_series_id\` FROM \`Goals\` g WHERE g.\`id\` = ${sqlString(plan.goalId)}`;
    stored.push(
      [`${key}_goal`, newGoal, 1],
      [`${key}_values`, `SELECT COUNT(*) FROM \`DateRecords\` WHERE \`data_series_id\` = (${seriesOfGoal})`, Object.keys(series.dateValues).length],
      [`${key}_source_links`, `SELECT COUNT(*) FROM \`_source_data_series\` l JOIN \`DataSeries\` d ON d.\`recipe_used_id\` = l.\`B\` WHERE d.\`id\` = (${seriesOfGoal})`, plan.summed.length],
      // Every stored year against the sources added up by the database itself
      [`${key}_years_off`, `SELECT COUNT(*) FROM \`DateRecords\` t WHERE t.\`data_series_id\` = (${seriesOfGoal}) AND ABS(t.\`value\` - (SELECT SUM(s.\`value\`) FROM \`DateRecords\` s WHERE s.\`timestamp\` = t.\`timestamp\` AND s.\`data_series_id\` IN (${sources}))) > 1e-9 * GREATEST(1, ABS(t.\`value\`))`, 0],
      [`${key}_years_short`, `SELECT COUNT(*) FROM \`DateRecords\` t WHERE t.\`data_series_id\` = (${seriesOfGoal}) AND (SELECT COUNT(*) FROM \`DateRecords\` s WHERE s.\`timestamp\` = t.\`timestamp\` AND s.\`data_series_id\` IN (${sources})) <> ${plan.summed.length}`, 0],
    );
  }

  return { guards, statements, ...storedChecks(stored) };
}

export function goalSumSqlFile(plans: PlannedSum[], generatedAt: Date): string {
  const sql = goalSumSql(plans);
  const version = plans[0].input.version;
  return sqlFile([
    `Sum goals in "${version.roadmapName}" version ${version.version}: ${plans.map(plan => `${plan.input.indicatorParameter} (${plan.summed.length} goals)`).join("; ")}.`,
    `Generated ${generatedAt.toISOString()} by scripts/prisma/sum-goals.ts: ${plans.length} new goals, ${sql.statements.length} inserts.`,
    "Raises before writing if a sum goal already exists or the summed goals or their values changed, and before committing if the stored rows don't match.",
  ], sql);
}

// --- Report -----------------------------------------------------------------

function format(value: number): string {
  if (value === 0) return "0";
  return Number(value.toPrecision(6)).toLocaleString("sv-SE", { maximumFractionDigits: 6 });
}

/** Markdown for the person deciding whether the sums should exist, before anything is written. */
export function goalSumReport(plans: PlannedSum[], sampleYears: number[] = [2025, 2030, 2045]): string {
  const version = plans[0].input.version;
  const lines: string[] = [`# Summamålbanor i ${version.roadmapName} (version ${version.version})`, ""];
  lines.push(`${plans.length} nya målbanor, var och en summan av målbanorna under ett indikatorprefix. Bara målbanor med prefixets vanligaste enhet summeras. Ett år är med i summan bara om alla summerade målbanor har ett värde det året.`, "");

  for (const plan of plans) {
    const { input, summed, leftOut, series } = plan;
    const years = Object.keys(series.dateValues).map(yearOf).sort((a, b) => a - b);
    const unlisted = summed.filter(goal => goal.listing === GoalListing.UNLISTED);
    const label = (goal: SumSourceGoal) => goalDisplayName({ name: goal.name, indicator_parameter: goal.indicatorParameter });
    lines.push(`## ${input.name ?? indicatorParameterLeaf(input.indicatorParameter)}`, "");
    lines.push(`- Indikatorparameter: \`${input.indicatorParameter}\` (visas under ${indicatorParameterContext(input.indicatorParameter)})`);
    lines.push(`- Namn: ${input.name ?? "inget (visas som indikatorparameterns sista led)"}`);
    lines.push(`- Beskrivning: ${plan.descriptionText}`);
    lines.push(`- Enhet: ${unitName(plan.unit)}; listad; ingen baslinje, ingen historik (som scenariots egna målbanor)`);
    lines.push(`- Summerade målbanor: ${summed.length} av ${input.goals.length} under prefixet`);
    lines.push(`- Olistade målbanor som ingår i summan: ${unlisted.length ? unlisted.map(label).join(", ") : "inga"}`);
    lines.push(`- Utelämnade: ${leftOut.length ? leftOut.map(({ goal, reason }) => `${label(goal)} (${reason})`).join(", ") : "inga"}`);
    lines.push(`- År i summan: ${years[0]}–${years.at(-1)} (${years.length} år)`);
    lines.push(`- År som faller bort för att någon målbana saknar värde: ${plan.droppedYears.length ? plan.droppedYears.map(({ year, missingIn }) => `${year} (saknas i ${missingIn.join(", ")})`).join("; ") : "inga"}`);
    lines.push("");

    const sample = sampleYears.filter(year => years.includes(year));
    const dateOf = (year: number) => `${year}-01-01T00:00:00.000Z` as keyof DateValues;
    lines.push(`| Målbana | ${sample.join(" | ")} |`, `|---|${sample.map(() => "---").join("|")}|`);
    for (const goal of summed) lines.push(`| ${label(goal)}${goal.listing === GoalListing.UNLISTED ? " (olistad)" : ""} | ${sample.map(year => format(goal.dateValues[dateOf(year)])).join(" | ")} |`);
    lines.push(`| **Summa (${unitName(plan.unit)})** | ${sample.map(year => `**${format(series.dateValues[dateOf(year)])}**`).join(" | ")} |`);
    lines.push("");
  }
  return lines.join("\n") + "\n";
}
