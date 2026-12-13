/**
 * Copies a national scenario that is already in the database into a roadmap for one
 * geographic area, every goal scaled to the area the way the goal form scales a copied
 * national goal (see scripts/lib/areaCopy.ts and scripts/lib/leapCopyPlan.ts): by a
 * curated local statistic where there is one, else by the row's LEAP scaling rule, else
 * by population; point sources are zeroed.
 *
 * The new roadmap is owned by the given org (a new access control, shared publicly), has
 * the area as its geo area and the scenario as its parent, and one published version 1.
 * Nothing is written unless asked; the report says per method how many goals used it and
 * lists every goal that fell back to population, was zeroed or was skipped, with why.
 *
 * Usage (reads DATABASE_URL; the react-server condition turns the server-only imports
 * into no-ops, as for the seed):
 *   yarn tsx --conditions=react-server scripts/prisma/copy-national-to-area.ts \
 *     --source <roadmap or version id> --area <geo area code> --org <org id> --author <user id> --name "<roadmap name>"
 *       # markdown report on stdout, writes nothing
 *   ... --sql <file>         also writes one transaction to run on the target db with psql (the file's
 *                            first lines say how; see scripts/lib/planSql.ts)
 *   ... --write              writes straight to DATABASE_URL (the same statements, one connection)
 *   ... --report <file>      the report to a file instead of stdout
 *   ... --statistics <file>  keeps the fetched statistics in the file and reads them from it when it
 *                            exists, so a report and the SQL made later rest on the same numbers
 *   ... --offline            statistics from the committed snapshot only (the seed's; no network)
 *   ... --no-parent          the new roadmap gets no parent roadmap (the goal page then stops drawing the
 *                            national goal next to each copy, which flattens a copy scaled to a small area)
 *   ... --intensive-as-is    goals without a working method of their own whose unit is a share, a rate
 *                            or missing are copied unchanged instead of scaled by population (the
 *                            default follows the goal form, which starts them on the population ratio)
 *
 * A roadmap id as --source means its latest published version. The run is refused when
 * the org already has a roadmap with the name, so a second run cannot duplicate.
 *
 * Statistics are fetched live, one series at a time with pauses (the APIs answer bursts
 * with 429s; a run takes a few minutes). A series that cannot be fetched is read from the
 * committed snapshot instead and listed in the report.
 *
 * The SQL route exists because bulk prod writes go over ssh as generated SQL (see the prod runbook).
 */
import fs from "node:fs";
import { prisma } from "@/lib/prisma";
import type { GeoAreaRef } from "@/types";
import { areaCopyCounts, areaCopyReport, areaCopySql, areaCopySqlFile, planAreaCopy } from "../lib/areaCopy";
import { findSource, gatherStatistics, readSourceGoals } from "../lib/areaCopySource";
import type { GatheredStatistics } from "../lib/areaCopySource";
import { runPlanSql } from "../lib/runPlanSql";
import { requiredStatistics } from "../lib/statisticsSnapshot";
import { seedT } from "./seed/i18n";

function argValue(args: string[], flag: string): string | null {
  const index = args.indexOf(flag);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : null;
}

function requiredArg(args: string[], flag: string): string {
  const value = argValue(args, flag);
  if (!value || value.startsWith("--")) throw new Error(`Missing ${flag} (see the usage at the top of scripts/prisma/copy-national-to-area.ts)`);
  return value;
}

async function main() {
  // The fetchers log retries with console.debug and failures with console.error; stdout is the report
  console.debug = (...data: unknown[]) => console.error(...data);
  console.info = (...data: unknown[]) => console.error(...data);
  const args = process.argv.slice(2);
  const sourceId = requiredArg(args, "--source");
  const areaCode = requiredArg(args, "--area");
  const orgId = requiredArg(args, "--org");
  const authorId = requiredArg(args, "--author");
  const name = requiredArg(args, "--name").trim();
  const sqlFile = args.includes("--sql") ? requiredArg(args, "--sql") : null;
  const reportFile = args.includes("--report") ? requiredArg(args, "--report") : null;
  const statisticsFile = args.includes("--statistics") ? requiredArg(args, "--statistics") : null;
  const doWrite = args.includes("--write");
  const offline = args.includes("--offline");
  const intensiveAsIs = args.includes("--intensive-as-is");
  const linkParent = !args.includes("--no-parent");

  const source = await findSource(sourceId);
  const [geoArea, org, author, taken] = await Promise.all([
    prisma.geoAreas.findUnique({ where: { code: areaCode }, select: { code: true, name: true, type: true } }),
    prisma.orgs.findUnique({ where: { id: orgId }, select: { id: true, name: true } }),
    prisma.users.findUnique({ where: { id: authorId }, select: { id: true } }),
    prisma.roadmaps.findFirst({ where: { name, access_control: { org_id: orgId } }, select: { id: true } }),
  ]);
  if (!geoArea) throw new Error(`No geo area has the code ${areaCode}`);
  if (!org) throw new Error(`No org has the id ${orgId}`);
  if (!author) throw new Error(`No user has the id ${authorId}`);
  if (taken) throw new Error(`"${org.name}" already has a roadmap named "${name}" (${taken.id}); refusing to make a second copy`);
  const area: GeoAreaRef = { code: geoArea.code, name: geoArea.name, type: geoArea.type };

  const { goals, withoutSeries, count: goalCount } = await readSourceGoals(source.id);
  console.error(`${source.roadmap.name} version ${source.version}: ${goalCount} mål → ${area.name} (${area.code}), ägs av ${org.name}`);

  const t = await seedT();
  let gathered: GatheredStatistics;
  if (statisticsFile && fs.existsSync(statisticsFile)) {
    gathered = JSON.parse(fs.readFileSync(statisticsFile, "utf8")) as GatheredStatistics;
    console.error(`Statistik läst ur ${statisticsFile} (hämtad ${gathered.statistics.fetchedAt})`);
  }
  else {
    const requests = requiredStatistics(t, goals.map(goal => goal.indicatorParameter), [area], { copiesOnly: true });
    gathered = await gatherStatistics(requests, offline);
    if (statisticsFile) fs.writeFileSync(statisticsFile, JSON.stringify(gathered) + "\n");
  }

  const plan = await planAreaCopy(t, {
    source: { roadmapId: source.roadmap.id, roadmapName: source.roadmap.name, iterationId: source.id, version: source.version, goalCount },
    area,
    orgId,
    authorId,
    name,
    linkParent,
    goals,
  }, gathered.statistics, { intensiveAsIs });
  plan.skipped.push(...withoutSeries.map(goal => ({ goal, failures: ["källans mål saknar dataserie"] })));

  const report = areaCopyReport(plan, gathered.notes);
  if (reportFile) fs.writeFileSync(reportFile, report);
  else process.stdout.write(report);

  if (sqlFile) {
    const sql = areaCopySqlFile(plan, new Date());
    fs.writeFileSync(sqlFile, sql);
    console.error(`SQL skriven till ${sqlFile}: ${areaCopySql(plan).statements.length} insert-satser, ${(Buffer.byteLength(sql) / 1024 / 1024).toFixed(1)} MB`);
  }
  if (doWrite) {
    await runPlanSql(areaCopySql(plan));
    const counts = areaCopyCounts(plan);
    console.error(`Skrev färdplanen ${plan.roadmap.id} (version ${plan.iteration.id}): ${counts.goals} mål, ${counts.series} dataserier, ${counts.records} årsvärden.`);
  }
}

// Fail loudly: an error swallowed here would look like a finished run
main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
