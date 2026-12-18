/**
 * The database and network half of an area copy (scripts/lib/areaCopy.ts), shared by
 * the scripts that plan one: the national version to copy with its goals, and the
 * statistics the scaling can ask for. Reads DATABASE_URL; writes nothing.
 */
import { prisma } from "@/lib/prisma";
import { GoalListing, IterationStatus, RoadmapType } from "@/lib/prisma/generated";
import { isISOIshDate } from "@/types/typeguards";
import type { DateValues } from "@/types";
import type { StatisticsNotes } from "./areaCopy";
import type { NationalGoalSeed } from "./leapCopyPlan";
import { fetchStatistic, isNoRowsError, sleep } from "./statisticsFetch";
import { loadSnapshot } from "./statisticsSnapshot";
import type { SnapshotRequest, StatisticsSnapshot } from "./statisticsSnapshot";

/** A statistic the way a person would look it up: source, table and selection. */
export function requestLabel(request: SnapshotRequest): string {
  if (request.kind === "curated") return `${request.source.dataset} ${request.source.tableId} (${request.key})`;
  return `${request.dataset} ${request.tableId} ${request.selection.map(item => `${item.variableCode}=${item.valueCodes.join(",")}`).join(" ")}`;
}

export type GatheredStatistics = { statistics: StatisticsSnapshot, notes: StatisticsNotes };

/** The statistics the copy can ask for: live, falling back per series to the committed snapshot. */
export async function gatherStatistics(requests: SnapshotRequest[], offline: boolean): Promise<GatheredStatistics> {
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
export async function findSource(id: string) {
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

/** Every goal of the version, split by whether it has a series to copy; `count` is all of them. */
export async function readSourceGoals(iterationId: string): Promise<{ goals: NationalGoalSeed[], withoutSeries: NationalGoalSeed[], count: number }> {
  const rows = await prisma.goals.findMany({
    where: { roadmap_iteration_id: iterationId },
    select: {
      id: true,
      name: true,
      description: true,
      indicator_parameter: true,
      listing: true,
      data_series: { select: { id: true, unit: true, values: { select: { timestamp: true, value: true }, orderBy: { timestamp: "asc" } } } },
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
  return { goals, withoutSeries, count: rows.length };
}
