/**
 * Refreshes the statistics snapshot the seed reads (see scripts/lib/statisticsSnapshot.ts):
 * every SCB, Energimyndigheten and Trafa series the seed can ask for when it copies the
 * national LEAP scenario into the seeded places, fetched live and written to
 * scripts/prisma/seed/data/statistics-snapshot.json. Commit the result; the seed itself
 * never goes online.
 *
 * Usage (the react-server condition turns the server-only imports into no-ops, as for the seed):
 *   yarn tsx --conditions=react-server scripts/prisma/refresh-seed-statistics.ts             # fetch everything
 *   yarn tsx --conditions=react-server scripts/prisma/refresh-seed-statistics.ts --missing   # only series the snapshot lacks or failed to fetch
 *
 * The statistics APIs answer bursts with 429s, so the series are fetched one at a
 * time with a pause; a run takes several minutes. Progress is saved as it goes.
 */
import fs from "node:fs";
import path from "node:path";
import { csvToGoalList, parseGoalCsv } from "@/functions/parseGoalCsv";
import { loadSnapshot, requiredStatistics, saveSnapshot } from "../lib/statisticsSnapshot";
import type { StatisticsSnapshot } from "../lib/statisticsSnapshot";
import { fetchStatistic, sleep } from "../lib/statisticsFetch";
import { LEAP_CSV_PATH, placeAreas } from "./seed/places-geo";
import { seedT } from "./seed/i18n";

async function main() {
  const onlyMissing = process.argv.includes("--missing");
  const t = await seedT();

  const csv = fs.readFileSync(path.join(process.cwd(), LEAP_CSV_PATH));
  const indicators = csvToGoalList(parseGoalCsv(csv.buffer.slice(csv.byteOffset, csv.byteOffset + csv.byteLength))).map(goal => goal.indicatorParameter);
  const requests = requiredStatistics(t, indicators, placeAreas());

  const previous = onlyMissing ? loadSnapshot() : null;
  const snapshot: StatisticsSnapshot = { fetchedAt: new Date().toISOString(), series: { ...(previous?.series ?? {}) }, errors: {} };
  const pending = requests.filter(request => !(previous?.series[request.key]));
  console.info(`${requests.length} series needed, ${pending.length} to fetch`);

  let done = 0;
  for (const request of pending) {
    try {
      const fetched = await fetchStatistic(request);
      snapshot.series[request.key] = { dataset: fetched.dataset, tableId: fetched.tableId, selection: fetched.selection, values: fetched.values };
      console.info(`${request.key}: ${Object.keys(fetched.values).length} år`);
    }
    catch (err) {
      snapshot.series[request.key] = null;
      snapshot.errors[request.key] = err instanceof Error ? err.message : String(err);
      console.error(`${request.key}: ${snapshot.errors[request.key]}`);
    }
    done++;
    if (done % 25 === 0) saveSnapshot(snapshot);
    await sleep(300);
  }
  saveSnapshot(snapshot);
  const failed = Object.keys(snapshot.errors).length;
  console.info(`Klart: ${Object.values(snapshot.series).filter(Boolean).length} serier i ögonblicksbilden, ${failed} misslyckade`);
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
