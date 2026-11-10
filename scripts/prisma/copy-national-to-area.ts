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
 *   ... --sql <file>         also writes one transaction to run on the target db with the mariadb client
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
import mariadb from "mariadb";
import { prisma } from "@/lib/prisma";
import { GoalListing, IterationStatus, RoadmapType } from "@/lib/prisma/generated";
import { isISOIshDate } from "@/types/typeguards";
import type { DateValues, GeoAreaRef } from "@/types";
import { areaCopyCounts, areaCopyReport, areaCopySql, areaCopySqlFile, planAreaCopy } from "../lib/areaCopy";
import type { AreaCopyPlan, StatisticsNotes } from "../lib/areaCopy";
import type { NationalGoalSeed } from "../lib/leapCopyPlan";
import { fetchStatistic, isNoRowsError, sleep } from "../lib/statisticsFetch";
import { loadSnapshot, requiredStatistics } from "../lib/statisticsSnapshot";
import type { SnapshotRequest, StatisticsSnapshot } from "../lib/statisticsSnapshot";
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

/** A statistic the way a person would look it up: source, table and selection. */
function requestLabel(request: SnapshotRequest): string {
  if (request.kind === "curated") return `${request.source.dataset} ${request.source.tableId} (${request.key})`;
  return `${request.dataset} ${request.tableId} ${request.selection.map(item => `${item.variableCode}=${item.valueCodes.join(",")}`).join(" ")}`;
}

type GatheredStatistics = { statistics: StatisticsSnapshot, notes: StatisticsNotes };

/** The statistics the copy can ask for: live, falling back per series to the committed snapshot. */
async function gatherStatistics(requests: SnapshotRequest[], offline: boolean): Promise<GatheredStatistics> {
  const committed = loadSnapshot();
  const statistics: StatisticsSnapshot = { fetchedAt: new Date().toISOString(), series: {}, errors: {} };
  const notes: StatisticsNotes = { live: 0, fromSnapshot: [], snapshotDate: committed?.fetchedAt ?? null, noRows: [], failed: [], offline };

  let done = 0;
  for (const request of requests) {
    const label = requestLabel(request);
    let reason = "ögonblicksbilden saknar serien";
    if (!offline) {
      try {
        statistics.series[request.key] = await fetchStatistic(request);
        notes.live++;
        reason = "";
      }
      catch (err) {
        reason = err instanceof Error ? err.message : String(err);
        if (isNoRowsError(err)) {
          // An answer, not a failure: the area has none of what the table counts
          statistics.series[request.key] = null;
          notes.noRows.push(label);
          reason = "";
        }
      }
      await sleep(350);
    }
    if (reason) {
      const saved = committed?.series[request.key];
      if (saved && Object.keys(saved.values).length > 0) {
        statistics.series[request.key] = saved;
        notes.fromSnapshot.push({ label, reason: offline ? "--offline" : reason });
      }
      else {
        statistics.series[request.key] = null;
        statistics.errors[request.key] = reason;
        notes.failed.push({ label, reason });
      }
    }
    done++;
    if (done % 25 === 0 || done === requests.length) console.error(`Statistik: ${done}/${requests.length} (${notes.live} direkt, ${notes.fromSnapshot.length} ur ögonblicksbilden, ${notes.noRows.length} utan rader, ${notes.failed.length} misslyckade)`);
  }
  return { statistics, notes };
}

/** The version to copy: the given version, or the roadmap's latest published one. */
async function findSource(id: string) {
  const select = {
    id: true,
    version: true,
    status: true,
    roadmap: { select: { id: true, name: true, type: true } },
  } as const;
  const iteration = await prisma.roadmapIterations.findUnique({ where: { id }, select })
    ?? await prisma.roadmapIterations.findFirst({ where: { roadmap_id: id, status: IterationStatus.PUBLISHED }, orderBy: { version: "desc" }, select });
  if (!iteration) throw new Error(`No version or roadmap with a published version has the id ${id}`);
  if (iteration.roadmap.type !== RoadmapType.NATIONAL) throw new Error(`"${iteration.roadmap.name}" is not a national roadmap (${iteration.roadmap.type}); the scaling methods assume the source describes the nation`);
  return iteration;
}

/** Runs the plan's SQL on one connection: guards, one transaction checked before it commits, then the stored counts. */
async function write(plan: AreaCopyPlan): Promise<void> {
  const url = new URL(process.env.DATABASE_URL ?? "");
  const connection = await mariadb.createConnection({
    host: decodeURIComponent(url.hostname),
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
    charset: "utf8mb4",
  });
  const sql = areaCopySql(plan);
  try {
    for (const guard of sql.guards) await connection.query(guard);
    await connection.query("START TRANSACTION");
    try {
      // Without their trailing semicolons: the driver takes one statement per call
      for (const statement of sql.statements) await connection.query(statement.replace(/;$/, ""));
      await connection.query(sql.check);
      await connection.query("COMMIT");
    }
    catch (err) {
      await connection.query("ROLLBACK");
      throw err;
    }
    // Read back after the commit: the adapter has leaked statements out of transactions before, so trust the rows, not the absence of errors
    const [stored] = await connection.query<Record<string, bigint | number>[]>(sql.verify.replace(/;$/, ""));
    const mismatches = Object.keys(stored).filter(key => !key.endsWith("_expected") && Number(stored[key]) !== Number(stored[`${key}_expected`]));
    console.error(Object.keys(stored).filter(key => !key.endsWith("_expected")).map(key => `${key}: ${stored[key]} (väntat ${stored[`${key}_expected`]})`).join("\n"));
    if (mismatches.length > 0) throw new Error(`Stored rows do not match the plan: ${mismatches.join(", ")}`);
  }
  finally {
    await connection.end();
  }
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

  const rows = await prisma.goals.findMany({
    where: { roadmap_iteration_id: source.id },
    select: {
      id: true,
      name: true,
      description: true,
      indicator_parameter: true,
      listing: true,
      data_series: { select: { id: true, unit: true, values: { select: { timestamp: true, value: true } } } },
    },
    orderBy: [{ indicator_parameter: "asc" }, { id: "asc" }],
  });
  const goals: NationalGoalSeed[] = [];
  const withoutSeries: NationalGoalSeed[] = [];
  for (const row of rows) {
    const dateValues: DateValues = {};
    for (const record of row.data_series?.values ?? []) {
      const date = record.timestamp.toISOString();
      if (!isISOIshDate(date)) throw new Error(`Goal ${row.id} has a value dated ${date}`);
      dateValues[date] = record.value;
    }
    const goal: NationalGoalSeed = {
      id: row.id,
      name: row.name,
      description: row.description,
      indicatorParameter: row.indicator_parameter,
      listing: row.listing ?? GoalListing.LISTED,
      unit: row.data_series ? row.data_series.unit : null,
      dataSeriesId: row.data_series?.id ?? "",
      dateValues,
    };
    (row.data_series ? goals : withoutSeries).push(goal);
  }
  console.error(`${source.roadmap.name} version ${source.version}: ${rows.length} mål → ${area.name} (${area.code}), ägs av ${org.name}`);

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
    source: { roadmapId: source.roadmap.id, roadmapName: source.roadmap.name, iterationId: source.id, version: source.version, goalCount: rows.length },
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
    await write(plan);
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
