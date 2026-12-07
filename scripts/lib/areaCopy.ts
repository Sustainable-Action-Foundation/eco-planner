/**
 * Planning half of copying a national scenario into one geographic area as a
 * roadmap of its own (see scripts/prisma/copy-national-to-area.ts). Pure apart
 * from id generation: given the scenario's goals as read from the database, the
 * target area and the statistics, it decides every row to store.
 *
 * Each goal is scaled the way the seed scales its place copies, which is the way
 * the goal form scales a copied national goal (see scripts/lib/leapCopyPlan.ts),
 * and stored in the same shape: a recipe reading the national goal's series,
 * linked through `_source_data_series` (what the "copied" badge and the
 * duplicate check look for), the statistics materialized as series of the owning
 * org with their selection kept as `externalSource`, a first-value baseline, and
 * the local statistic as history when the copy follows one.
 *
 * The plan renders to a markdown report for review and to SQL: one transaction,
 * guarded against a second run, verified before it commits.
 */

import { randomUUID } from "node:crypto";
import { indicatorParameterLeaf } from "@/functions/goalName";
import { Recipe } from "@/functions/recipe/recipe";
import { RecipeDataTypes, VectorIndexPickerOptions } from "@/functions/recipe/types/enums";
import { parseUnit, serializeUnit } from "@/functions/unit";
import { getLeapScalingRule, LeapScalingKind } from "@/lib/leapScaling";
import { GoalListing, IterationStatus, RoadmapType, Sharing } from "@/lib/prisma/generated";
import type { DateValues, GeoAreaRef } from "@/types";
import type { TFunction } from "i18next";
import { CopyMethod, ExternalRegistry, isIntensiveUnit, planCopy, seriesGetter } from "./leapCopyPlan";
import type { CopyOptions, MaterializedExternal, NationalGoalSeed, PlannedCopy } from "./leapCopyPlan";
import { goalStatement, raiseIf, seriesStatements, sqlFile, sqlString, storedChecks } from "./planSql";
import type { PlanSql, SeriesRow, StoredCount } from "./planSql";
import type { StatisticsSnapshot } from "./statisticsSnapshot";

export type AreaCopyInput = {
  /** The national scenario and the version copied */
  source: { roadmapId: string, roadmapName: string, iterationId: string, version: number, /** Every goal of the version, with or without a series */ goalCount: number };
  area: GeoAreaRef;
  /** The org that owns the new roadmap and every series and recipe of it */
  orgId: string;
  /** The user the roadmap, its version, the goals and the series are attributed to; null leaves them without an author */
  authorId: string | null;
  /** The new roadmap's name */
  name: string;
  /**
   * False leaves the new roadmap without a parent. The copies still read the
   * source goals' series, so the "copied" marks and the recipes are unaffected;
   * what goes is the roadmap relation, and with it the national goal drawn next
   * to each copy on the goal page (on the same axis, which flattens a copy that
   * is a fraction of a percent of it).
   */
  linkParent?: boolean;
  goals: NationalGoalSeed[];
  /**
   * Ids of the goals to copy; the rest of `goals` are only there for the copies'
   * recipes to read. Everything is copied when absent.
   */
  only?: Set<string>;
  /**
   * A roadmap version that exists, or is created by the same transaction, to put
   * the copies in instead of a roadmap of their own (see `areaCopyGoalStatements`).
   */
  into?: { roadmapId: string, iterationId: string };
};

export type CopySeries = SeriesRow;

export type CopiedGoal = {
  id: string;
  source: NationalGoalSeed;
  method: CopyMethod;
  /** The methods tried before `method`, each with why it did not work */
  failures: string[];
  /** The unit the recipe evaluates to; `series.unit` is what is stored (see `storedUnit`) */
  evaluatedUnit: string | null;
  series: CopySeries;
  baseline: CopySeries;
  historical: CopySeries | null;
};

export type AreaCopyPlan = {
  input: AreaCopyInput;
  accessControl: { id: string, sharing: Sharing };
  roadmap: { id: string, description: string, actor: string, type: RoadmapType };
  iteration: { id: string, version: number, targetVersion: number | null, description: string, status: IterationStatus };
  /** The org's materialized statistics, read by the copies' recipes */
  externals: MaterializedExternal[];
  copies: CopiedGoal[];
  /** Goals no method worked for; they are left out of the copy */
  skipped: { goal: NationalGoalSeed, failures: string[] }[];
};

/** A description the way the rich text editor stores one: a document with a single paragraph. */
export function richText(text: string): string {
  return JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
}

/** Every year of the series at its first value: what the initial-value baseline recipe evaluates to */
function initialValueBaseline(dateValues: DateValues): DateValues {
  const entries = Object.entries(dateValues).sort(([a], [b]) => a.localeCompare(b));
  const first = entries[0][1];
  return Object.fromEntries(entries.map(([date]) => [date, first]));
}

/** The local statistic as a goal's history: a series of its own reading the org's materialized statistic (a series fills one slot only). */
function historicalSeries(external: MaterializedExternal): CopySeries {
  const variableId = randomUUID();
  const unit = parseUnit(external.unit);
  const name = Recipe.from(external.recipe).name;
  const recipe = new Recipe({
    name,
    equation: `\${${variableId}}`,
    variables: [{
      id: variableId,
      name,
      type: RecipeDataTypes.DataSeries,
      unit,
      pick: VectorIndexPickerOptions.Default,
      dataSeriesId: external.id,
      value: undefined,
      externalSource: { dataset: external.dataset, tableId: external.tableId, selection: external.selection },
    }],
    unit,
  });
  return { id: randomUUID(), recipeId: randomUUID(), recipe: recipe.serialize(), unit: external.unit, dateValues: external.dateValues, sourceIds: [external.id] };
}

/**
 * The unit the copy is stored with. A copy scaled by a dimensionless factor (or
 * not at all) keeps the source goal's unit as it is spelled there. A copy that
 * follows a local statistic is in the statistic's unit, which is also its
 * history's: the method multiplies the local value by the goal relative to
 * itself, a ratio the evaluator does not cancel for units it does not know
 * ("(antal fordon) / fordon"), so the evaluated unit is not used.
 */
function storedUnit(goal: NationalGoalSeed, planned: PlannedCopy): string | null {
  return planned.historical ? planned.historical.unit : goal.unit;
}

/** Every national goal copied into the area, scaled by the first method that works. */
export async function planAreaCopy(t: TFunction, input: AreaCopyInput, statistics: StatisticsSnapshot, options: CopyOptions = {}): Promise<AreaCopyPlan> {
  const { area, source } = input;
  const registry = new ExternalRegistry(statistics);
  const getSeries = seriesGetter(new Map(input.goals.map(goal => [goal.dataSeriesId, goal])), registry);

  const copies: CopiedGoal[] = [];
  const skipped: AreaCopyPlan["skipped"] = [];
  for (const goal of input.goals) {
    if (input.only && !input.only.has(goal.id)) continue;
    const { planned, failures } = await planCopy(t, goal, area, statistics, registry, getSeries, options);
    if (!planned) { skipped.push({ goal, failures }); continue; }
    const unit = storedUnit(goal, planned);
    copies.push({
      id: randomUUID(),
      source: goal,
      method: planned.method,
      failures,
      evaluatedUnit: serializeUnit(planned.series.unit),
      series: { id: randomUUID(), recipeId: randomUUID(), recipe: planned.recipe, unit, dateValues: planned.series.dateValues, sourceIds: planned.sourceIds },
      // A first-value baseline, as the form gives a copy
      baseline: { id: randomUUID(), recipeId: randomUUID(), recipe: Recipe.fromInitialDateValue(planned.series).serialize(), unit, dateValues: initialValueBaseline(planned.series.dateValues), sourceIds: [] },
      historical: planned.historical ? historicalSeries(planned.historical) : null,
    });
  }

  return {
    input,
    accessControl: { id: randomUUID(), sharing: Sharing.PUBLIC },
    roadmap: {
      id: input.into?.roadmapId ?? randomUUID(),
      description: richText(`Färdplan för ${area.name} med utgångspunkt i det nationella scenariot ${source.roadmapName}: varje målbana är skalad till ${area.name} utifrån lokal statistik, scenariots skalningsregler eller befolkning.`),
      actor: area.name,
      type: area.type === "MUNICIPALITY" ? RoadmapType.MUNICIPAL : area.type === "COUNTY" ? RoadmapType.REGIONAL : RoadmapType.NATIONAL,
    },
    iteration: {
      id: input.into?.iterationId ?? randomUUID(),
      version: 1,
      targetVersion: input.linkParent === false ? null : source.version,
      description: richText(`Kopia av ${source.roadmapName} version ${source.version}, skalad till ${area.name}.`),
      status: IterationStatus.PUBLISHED,
    },
    externals: registry.all(),
    copies,
    skipped,
  };
}

// --- Rows -------------------------------------------------------------------

/** Every series the plan stores, the statistics first: the copies' recipes read them. */
function planSeries(plan: AreaCopyPlan): SeriesRow[] {
  return [
    ...plan.externals.map(external => ({ id: external.id, recipeId: external.recipeId, recipe: external.recipe, unit: external.unit, dateValues: external.dateValues, sourceIds: [] })),
    ...plan.copies.flatMap(copy => [copy.series, copy.baseline, ...(copy.historical ? [copy.historical] : [])]),
  ];
}

/** What the database holds once the plan is stored; the script and the SQL both check against it. */
export type AreaCopyCounts = { goals: number, listed: number, unlisted: number, featured: number, series: number, recipes: number, records: number, links: number, goalRecords: number };

export function areaCopyCounts(plan: AreaCopyPlan): AreaCopyCounts {
  const series = planSeries(plan);
  const listing = (value: GoalListing) => plan.copies.filter(copy => copy.source.listing === value).length;
  return {
    goals: plan.copies.length,
    listed: listing(GoalListing.LISTED),
    unlisted: listing(GoalListing.UNLISTED),
    featured: listing(GoalListing.FEATURED),
    series: series.length,
    recipes: series.length,
    records: series.reduce((sum, row) => sum + Object.keys(row.dateValues).length, 0),
    links: series.reduce((sum, row) => sum + row.sourceIds.length, 0),
    goalRecords: plan.copies.reduce((sum, copy) => sum + Object.keys(copy.series.dateValues).length, 0),
  };
}

// --- SQL --------------------------------------------------------------------

export type AreaCopySql = PlanSql;

/** Raises when the source version no longer holds the goals the plan was made from. */
export function areaCopySourceGuard(plan: AreaCopyPlan): string {
  const { source } = plan.input;
  return raiseIf(
    `(SELECT COUNT(*) FROM \`Goals\` WHERE \`roadmap_iteration_id\` = ${sqlString(source.iterationId)}) <> ${source.goalCount}`,
    "The source version's goals changed since this file was generated; nothing written",
  );
}

/** The copies' rows without a roadmap around them, in the order the foreign keys need: recipes, series, values, source links, goals. */
export function areaCopyGoalStatements(plan: AreaCopyPlan): string[] {
  const { input, iteration } = plan;
  const statements = seriesStatements(planSeries(plan), input.orgId, input.authorId);
  for (const copy of plan.copies) {
    const goal = copy.source;
    statements.push(goalStatement({
      id: copy.id,
      name: goal.name,
      description: goal.description,
      indicatorParameter: goal.indicatorParameter,
      listing: goal.listing,
      authorId: input.authorId,
      iterationId: iteration.id,
      dataSeriesId: copy.series.id,
      baselineId: copy.baseline.id,
      historicalId: copy.historical?.id ?? null,
    }));
  }
  return statements;
}

/**
 * What the version holds once the copies are stored, as named counts (prefixed, so
 * several copies can be checked by one statement): goals, goals with a series
 * produced by a recipe, listing, values, links to the source.
 */
export function areaCopyStored(plan: AreaCopyPlan, prefix = ""): StoredCount[] {
  const { input, iteration } = plan;
  const counts = areaCopyCounts(plan);
  const newGoals = `FROM \`Goals\` g WHERE g.\`roadmap_iteration_id\` = ${sqlString(iteration.id)}`;
  const stored: StoredCount[] = [
    ["goals", `SELECT COUNT(*) ${newGoals}`, counts.goals],
    ["goals_with_series_and_recipe", `SELECT COUNT(*) FROM \`Goals\` g JOIN \`DataSeries\` d ON d.\`id\` = g.\`data_series_id\` JOIN \`Recipes\` r ON r.\`id\` = d.\`recipe_used_id\` WHERE g.\`roadmap_iteration_id\` = ${sqlString(iteration.id)}`, counts.goals],
    ["listed", `SELECT COUNT(*) ${newGoals} AND g.\`listing\` = 'LISTED'`, counts.listed],
    ["unlisted", `SELECT COUNT(*) ${newGoals} AND g.\`listing\` = 'UNLISTED'`, counts.unlisted],
    ["goal_values", `SELECT COUNT(*) FROM \`Goals\` g JOIN \`DateRecords\` v ON v.\`data_series_id\` = g.\`data_series_id\` WHERE g.\`roadmap_iteration_id\` = ${sqlString(iteration.id)}`, counts.goalRecords],
    ["goals_linked_to_source", `SELECT COUNT(DISTINCT g.\`id\`) FROM \`Goals\` g JOIN \`DataSeries\` d ON d.\`id\` = g.\`data_series_id\` JOIN \`_source_data_series\` l ON l.\`B\` = d.\`recipe_used_id\` JOIN \`Goals\` s ON s.\`data_series_id\` = l.\`A\` WHERE g.\`roadmap_iteration_id\` = ${sqlString(iteration.id)} AND s.\`roadmap_iteration_id\` = ${sqlString(input.source.iterationId)}`, counts.goals],
    ["goals_with_baseline", `SELECT COUNT(*) FROM \`Goals\` g JOIN \`DataSeries\` d ON d.\`id\` = g.\`baseline_id\` WHERE g.\`roadmap_iteration_id\` = ${sqlString(iteration.id)}`, counts.goals],
    ["goals_with_history", `SELECT COUNT(*) FROM \`Goals\` g JOIN \`DataSeries\` d ON d.\`id\` = g.\`historical_id\` WHERE g.\`roadmap_iteration_id\` = ${sqlString(iteration.id)}`, plan.copies.filter(copy => copy.historical).length],
  ];
  return stored.map(([name, query, expected]) => [`${prefix}${name}`, query, expected]);
}

/**
 * Deletes exactly the rows `areaCopyGoalStatements` stored, by id and in reverse
 * order. For the caller's undo; it is the caller that checks nothing else hangs
 * on the goals (effects, comments) before running it.
 */
export function areaCopyUndoStatements(plan: AreaCopyPlan): string[] {
  const series = planSeries(plan);
  const ids = (values: string[]) => values.length > 0 ? values.map(sqlString).join(", ") : "NULL";
  return [
    `DELETE FROM \`Goals\` WHERE \`id\` IN (${ids(plan.copies.map(copy => copy.id))});`,
    `DELETE FROM \`_source_data_series\` WHERE \`B\` IN (${ids(series.map(row => row.recipeId))});`,
    `DELETE FROM \`DateRecords\` WHERE \`data_series_id\` IN (${ids(series.map(row => row.id))});`,
    `DELETE FROM \`DataSeries\` WHERE \`id\` IN (${ids(series.map(row => row.id))});`,
    `DELETE FROM \`Recipes\` WHERE \`id\` IN (${ids(series.map(row => row.recipeId))});`,
  ];
}

/** The plan as SQL: a roadmap of its own with one version, and the copies in it. */
export function areaCopySql(plan: AreaCopyPlan): AreaCopySql {
  const { input, roadmap, iteration, accessControl } = plan;
  if (input.into) throw new Error("A copy into an existing version has no SQL of its own; its statements belong to the transaction that owns the version");
  const org = sqlString(input.orgId);
  const author = sqlString(input.authorId);

  const guards = [
    raiseIf(
      `(SELECT COUNT(*) FROM \`Roadmaps\` r JOIN \`AccessControls\` a ON a.\`id\` = r.\`access_control_id\` WHERE a.\`org_id\` = ${org} AND r.\`name\` = ${sqlString(input.name)}) > 0`,
      "The org already has a roadmap with this name; nothing written",
    ),
    areaCopySourceGuard(plan),
  ];

  const statements: string[] = [
    `INSERT INTO \`AccessControls\` (\`id\`, \`created_at\`, \`updated_at\`, \`org_id\`, \`sharing\`) VALUES (${sqlString(accessControl.id)}, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), ${org}, ${sqlString(accessControl.sharing)});`,
    `INSERT INTO \`Roadmaps\` (\`id\`, \`created_at\`, \`updated_at\`, \`name\`, \`description\`, \`type\`, \`actor\`, \`geo_area_code\`, \`parent_roadmap_id\`, \`author_id\`, \`access_control_id\`) VALUES (${sqlString(roadmap.id)}, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), ${sqlString(input.name)}, ${sqlString(roadmap.description)}, ${sqlString(roadmap.type)}, ${sqlString(roadmap.actor)}, ${sqlString(input.area.code)}, ${sqlString(input.linkParent === false ? null : input.source.roadmapId)}, ${author}, ${sqlString(accessControl.id)});`,
    `INSERT INTO \`RoadmapIterations\` (\`id\`, \`created_at\`, \`updated_at\`, \`author_id\`, \`description\`, \`roadmap_id\`, \`version\`, \`target_version\`, \`status\`, \`published_at\`) VALUES (${sqlString(iteration.id)}, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), ${author}, ${sqlString(iteration.description)}, ${sqlString(roadmap.id)}, ${iteration.version}, ${iteration.targetVersion ?? "NULL"}, ${sqlString(iteration.status)}, UTC_TIMESTAMP(3));`,
    ...areaCopyGoalStatements(plan),
  ];

  return { guards, statements, ...storedChecks(areaCopyStored(plan)) };
}

/** The SQL as a file for the mariadb client (see `sqlFile`). */
export function areaCopySqlFile(plan: AreaCopyPlan, generatedAt: Date): string {
  const sql = areaCopySql(plan);
  const { input } = plan;
  return sqlFile([
    `${input.name}: copy of "${input.source.roadmapName}" version ${input.source.version} scaled to ${input.area.name} (${input.area.code}).`,
    `Generated ${generatedAt.toISOString()} by scripts/prisma/copy-national-to-area.ts: ${plan.copies.length} goals, ${sql.statements.length} inserts.`,
    "Raises before writing if the org already has a roadmap with this name, and before committing if the stored rows don't match.",
  ], sql);
}

// --- Report -----------------------------------------------------------------

const methodLabels: Record<CopyMethod, string> = {
  [CopyMethod.Local]: "Lokal statistik (följer den nationella utvecklingen från den lokala nivån)",
  [CopyMethod.LeapYearly]: "Skalningsregel, kvot per år",
  [CopyMethod.LeapLatest]: "Skalningsregel, kvot vid senaste värdet",
  [CopyMethod.Copy]: "Kopierad oförändrad (regel 1: andelar, intensiteter, per capita)",
  [CopyMethod.Zero]: "Nollställd (punktkälla)",
  [CopyMethod.Population]: "Befolkningskvot (reserv)",
  [CopyMethod.AsIs]: "Kopierad oförändrad (reserv för andelar, kvoter och enhetslösa reglage)",
};

function goalLabel(goal: NationalGoalSeed): string {
  // The full LEAP path tells rows with the same leaf apart
  const path = goal.indicatorParameter.replace(/^Key\\/, "").split("\\").join(" › ");
  return goal.name && goal.name !== indicatorParameterLeaf(goal.indicatorParameter) ? `${goal.name} (${path})` : path;
}

function format(value: number): string {
  if (value === 0) return "0";
  return Number(value.toPrecision(4)).toLocaleString("sv-SE", { maximumFractionDigits: 6 });
}

/** The copy and the national goal in the copy's last year, and the copy's share of the national value. */
function comparison(copy: CopiedGoal): { year: number, national: number | null, local: number, share: string } {
  const [date, local] = Object.entries(copy.series.dateValues).sort(([a], [b]) => a.localeCompare(b)).at(-1) as [keyof DateValues, number];
  const national = copy.source.dateValues[date] ?? null;
  const share = national ? `${format(100 * local / national)} %` : "–";
  return { year: new Date(date).getUTCFullYear(), national, local, share };
}

/** Why a goal ended on a fallback. */
function fallbackReason(copy: CopiedGoal): string {
  // The evaluator's own wording for a ratio that cannot be formed is long and in English
  if (copy.failures.length > 0) return copy.failures.map(failure => failure.replace(/The result has no values:.*$/, "statistiken ger ingen kvot (inga gemensamma år, eller noll i nämnaren)")).join("; ");
  const rule = getLeapScalingRule(copy.source.indicatorParameter);
  if (!rule) return "raden har ingen skalningsregel och ingen lokal statistik";
  return rule.kind === LeapScalingKind.Population ? "skalningsregeln är befolkning, men prognoserna gav ingen metod" : `skalningsregeln (${rule.kind.toLowerCase()}) ger ingen metod för området`;
}

export type StatisticsNotes = {
  /** How many series were fetched live */
  live: number;
  /** True when nothing was fetched on purpose (--offline): every series is from the snapshot */
  offline?: boolean;
  /** Series read from the committed snapshot instead, with why and the snapshot's date */
  fromSnapshot: { label: string, reason: string }[];
  snapshotDate: string | null;
  /** Series the source has no rows for in the area */
  noRows: string[];
  /** Series neither the source nor the snapshot could give */
  failed: { label: string, reason: string }[];
};

/** Markdown for the people judging whether the copy is fair, before anything is written. */
export function areaCopyReport(plan: AreaCopyPlan, notes: StatisticsNotes | null): string {
  const { input, copies, skipped } = plan;
  const counts = areaCopyCounts(plan);
  const lines: string[] = [`# ${input.name}`, ""];
  lines.push(`Kopia av "${input.source.roadmapName}" version ${input.source.version}, skalad till ${input.area.name} (${input.area.code}).`, "");
  lines.push(`- Länkad till källan som överordnad färdplan: ${input.linkParent === false ? "nej (--no-parent)" : "ja"}`);
  lines.push(`- Mål i källan: ${input.source.goalCount}`);
  lines.push(`- Mål som kopieras: ${copies.length} (${counts.listed} listade, ${counts.unlisted} olistade${counts.featured ? `, ${counts.featured} utvalda` : ""})`);
  lines.push(`- Mål som hoppas över: ${skipped.length}`);
  lines.push(`- Mål med lokal statistik som historik: ${copies.filter(copy => copy.historical).length}`);
  lines.push(`- Statistikserier som sparas: ${plan.externals.length}`);
  lines.push(`- Rader: ${counts.series} dataserier och recept, ${counts.records} årsvärden, ${counts.links} källänkar`);
  lines.push("");

  lines.push("## Metoder", "", "| Metod | Mål |", "|---|---|");
  for (const method of Object.values(CopyMethod)) {
    const count = copies.filter(copy => copy.method === method).length;
    if (count > 0) lines.push(`| ${methodLabels[method]} | ${count} |`);
  }
  lines.push("");

  const section = (title: string, intro: string, rows: CopiedGoal[], reason: (copy: CopiedGoal) => string) => {
    lines.push(`## ${title} (${rows.length})`, "");
    if (rows.length === 0) { lines.push("Inga.", ""); return; }
    lines.push(intro, "", "| Mål | Enhet | Nationellt | Kopia | Andel | Varför |", "|---|---|---|---|---|---|");
    for (const copy of rows) {
      const { year, national, local, share } = comparison(copy);
      lines.push(`| ${goalLabel(copy.source)} | ${copy.series.unit ?? "–"} | ${national === null ? "–" : format(national)} (${year}) | ${format(local)} | ${share} | ${reason(copy)} |`);
    }
    lines.push("");
  };
  const byPopulation = copies.filter(copy => copy.method === CopyMethod.Population);
  const intensive = byPopulation.filter(copy => isIntensiveUnit(copy.source.unit));
  section("Befolkningskvot som reserv", `Mål utan egen metod som fungerade: skalade med områdets andel av rikets befolkning. ${intensive.length} av dem (märkta ⚠) har en enhet som inte växer med områdets storlek (andel, kvot, reglage), så befolkningskvoten ger ett tal utan mening; --intensive-as-is kopierar dem oförändrade i stället.`, byPopulation, copy => `${isIntensiveUnit(copy.source.unit) ? "⚠ " : ""}${fallbackReason(copy)}`);
  section("Oförändrade som reserv", "Mål utan egen metod som fungerade och med en enhet som inte växer med områdets storlek (andel, kvot, reglage): kopierade som de är (--intensive-as-is).", copies.filter(copy => copy.method === CopyMethod.AsIs), fallbackReason);
  section("Nollställda", "Punktkällor (en anläggning finns i området eller inte): kopian är noll alla år.", copies.filter(copy => copy.method === CopyMethod.Zero), copy => copy.failures.length ? copy.failures.join("; ") : "punktkälla enligt skalningsregeln");
  section("Bytte metod inom regeln", "Mål där en tidigare metod inte gick att räkna och nästa metod i ordningen användes.", copies.filter(copy => copy.failures.length > 0 && copy.method !== CopyMethod.Population && copy.method !== CopyMethod.AsIs && copy.method !== CopyMethod.Zero), copy => `${methodLabels[copy.method]}; ${copy.failures.join("; ")}`);

  lines.push(`## Hoppas över (${skipped.length})`, "");
  if (skipped.length === 0) lines.push("Inga.", "");
  else {
    for (const { goal, failures } of skipped) lines.push(`- ${goalLabel(goal)}: ${failures.join("; ") || "ingen metod"}`);
    lines.push("");
  }

  const fewerYears = copies.filter(copy => Object.keys(copy.series.dateValues).length !== Object.keys(copy.source.dateValues).length);
  const unitName = (unit: string | null) => unit === null ? "(enhetslös)" : unit === "" ? "(enhet saknas)" : unit;
  const unitGroups = (title: string, pairs: { copy: CopiedGoal, from: string | null, to: string | null }[]) => {
    const changed = pairs.filter(pair => pair.from !== pair.to);
    lines.push(`- ${title}: ${changed.length}`);
    const groups = new Map<string, CopiedGoal[]>();
    for (const pair of changed) {
      const key = `"${unitName(pair.from)}" → "${unitName(pair.to)}"`;
      groups.set(key, [...(groups.get(key) ?? []), pair.copy]);
    }
    for (const [key, group] of groups) lines.push(`  - ${key} (${group.length}): ${group.map(copy => goalLabel(copy.source)).join("; ")}`);
  };
  lines.push("## Avvikelser från källan", "");
  unitGroups("Mål som sparas med annan enhet än källans (kopian följer en lokal statistik och har dess enhet)", copies.map(copy => ({ copy, from: copy.source.unit, to: copy.series.unit })));
  unitGroups("Mål där receptet räknar fram en annan enhet än den som sparas (appen byter till receptets enhet om målet räknas om)", copies.map(copy => ({ copy, from: copy.series.unit, to: copy.evaluatedUnit })));
  lines.push(`- Mål med annat antal år än källan: ${fewerYears.length}`);
  for (const copy of fewerYears) lines.push(`  - ${goalLabel(copy.source)}: ${Object.keys(copy.source.dateValues).length} → ${Object.keys(copy.series.dateValues).length} år`);
  lines.push("");

  if (notes) {
    lines.push("## Statistik", "");
    lines.push(`- Hämtade direkt från källan: ${notes.live}`);
    lines.push(`- Lästa ur den sparade ögonblicksbilden${notes.snapshotDate ? ` (${notes.snapshotDate.slice(0, 10)})` : ""} i stället: ${notes.fromSnapshot.length}`);
    if (notes.offline) lines.push("  - alla (--offline)");
    else for (const entry of notes.fromSnapshot) lines.push(`  - ${entry.label}: ${entry.reason}`);
    lines.push(`- Utan rader för området hos källan: ${notes.noRows.length}`);
    for (const label of notes.noRows) lines.push(`  - ${label}`);
    lines.push(`- Kunde inte hämtas alls: ${notes.failed.length}`);
    for (const entry of notes.failed) lines.push(`  - ${entry.label}: ${entry.reason}`);
    lines.push("");
  }

  lines.push("## Alla målbanor", "", "Värdet i kopians sista år bredvid det nationella samma år.", "", "| Mål | Enhet | Metod | År | Nationellt | Kopia | Andel |", "|---|---|---|---|---|---|---|");
  for (const copy of copies) {
    const { year, national, local, share } = comparison(copy);
    lines.push(`| ${goalLabel(copy.source)} | ${copy.series.unit ?? "–"} | ${copy.method.toLowerCase()} | ${year} | ${national === null ? "–" : format(national)} | ${format(local)} | ${share} |`);
  }
  return lines.join("\n") + "\n";
}
