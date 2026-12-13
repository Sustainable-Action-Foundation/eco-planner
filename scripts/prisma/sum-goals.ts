/**
 * Adds, to a roadmap version, one goal per indicator prefix that is the sum of the goals
 * under the prefix: "Key\Industri\Cementindustri" gives the cement industry's total over its
 * energy carriers. Stored as a formula goal (see scripts/lib/goalSum.ts), so the app shows
 * what it is made of and recalculates it when a summed goal changes.
 *
 * Only goals with the prefix's dominant unit are summed (an industry's CCS goal in kton CO2
 * is left out and named in the report); unlisted goals are part of the total. A year is in
 * the sum only when every summed goal has a value for it.
 *
 * Usage (reads DATABASE_URL; the react-server condition turns the server-only imports
 * into no-ops, as for the seed):
 *   yarn tsx --conditions=react-server scripts/prisma/sum-goals.ts \
 *     --version <version id> --author <user id> --prefix "Key\Industri\Cementindustri" [--prefix ...]
 *       # markdown report on stdout, writes nothing
 *   ... --sql <file>          also writes one transaction to run on the target db with psql (the file's
 *                             first lines say how; see scripts/lib/planSql.ts)
 *   ... --write               writes straight to DATABASE_URL (the same statements, one connection)
 *   ... --report <file>       the report to a file instead of stdout
 *   ... --leaf <text>         last segment of the new goals' indicator parameter, under the prefix
 *                             (default "Alla energibärare": the roadmap tree sorts a group by indicator
 *                             parameter, and this puts the total first in its group)
 *   ... --name <text>         the new goals' name; {group} is the prefix's last segment
 *                             (default "{group}: total energianvändning"; "" for unnamed)
 *   ... --description <text>  instead of the default sentence; {group} as above
 *
 * The run is refused when the version already has a goal with the new indicator parameter,
 * so a second run cannot duplicate; the SQL file raises in the same case, and when the
 * summed goals or their values changed after it was generated.
 *
 * The SQL route exists because bulk prod writes go over ssh as generated SQL (see the prod runbook).
 */
import fs from "node:fs";
import { prisma } from "@/lib/prisma";
import { isISOIshDate } from "@/types/typeguards";
import type { DateValues } from "@/types";
import { goalSumReport, goalSumSql, goalSumSqlFile, planGoalSum, prefixGroup } from "../lib/goalSum";
import type { PlannedSum, SumSourceGoal } from "../lib/goalSum";
import { runPlanSql } from "../lib/runPlanSql";

function argValues(args: string[], flag: string): string[] {
  return args.flatMap((arg, index) => arg === flag && index + 1 < args.length ? [args[index + 1]] : []);
}

function requiredArg(args: string[], flag: string): string {
  const value = argValues(args, flag)[0];
  if (!value || value.startsWith("--")) throw new Error(`Missing ${flag} (see the usage at the top of scripts/prisma/sum-goals.ts)`);
  return value;
}

async function main() {
  const args = process.argv.slice(2);
  const iterationId = requiredArg(args, "--version");
  const authorId = requiredArg(args, "--author");
  const prefixes = argValues(args, "--prefix").map(prefix => prefix.replace(/\\+$/, ""));
  if (prefixes.length === 0) requiredArg(args, "--prefix");
  if (new Set(prefixes).size !== prefixes.length) throw new Error("The same --prefix is given twice");
  const leaf = argValues(args, "--leaf")[0] ?? "Alla energibärare";
  const namePattern = argValues(args, "--name")[0] ?? "{group}: total energianvändning";
  const descriptionPattern = argValues(args, "--description")[0] ?? null;
  const sqlFile = args.includes("--sql") ? requiredArg(args, "--sql") : null;
  const reportFile = args.includes("--report") ? requiredArg(args, "--report") : null;
  const doWrite = args.includes("--write");

  const [iteration, author] = await Promise.all([
    prisma.roadmapIterations.findUnique({
      where: { id: iterationId },
      select: { id: true, version: true, roadmap: { select: { name: true, access_control: { select: { org_id: true } } } } },
    }),
    prisma.users.findUnique({ where: { id: authorId }, select: { id: true } }),
  ]);
  if (!iteration) throw new Error(`No roadmap version has the id ${iterationId}`);
  if (!author) throw new Error(`No user has the id ${authorId}`);

  // Every goal of the version, filtered here: a LIKE on a prefix full of backslashes matches nothing
  const rows = await prisma.goals.findMany({
    where: { roadmap_iteration_id: iteration.id },
    select: {
      id: true,
      name: true,
      indicator_parameter: true,
      listing: true,
      data_series: { select: { id: true, unit: true, values: { select: { timestamp: true, value: true }, orderBy: { timestamp: "asc" } } } },
    },
  });

  const plans: PlannedSum[] = [];
  for (const prefix of prefixes) {
    const goals: SumSourceGoal[] = rows.filter(row => row.indicator_parameter.startsWith(`${prefix}\\`)).map(row => {
      const dateValues: DateValues = {};
      for (const record of row.data_series?.values ?? []) {
        const date = record.timestamp.toISOString();
        if (!isISOIshDate(date)) throw new Error(`Goal ${row.id} has a value dated ${date}`);
        dateValues[date] = record.value;
      }
      return { id: row.id, name: row.name, indicatorParameter: row.indicator_parameter, listing: row.listing, dataSeriesId: row.data_series?.id ?? null, unit: row.data_series ? row.data_series.unit : null, dateValues };
    });
    if (goals.length === 0) throw new Error(`No goal of the version is under ${prefix}`);

    const group = prefixGroup(prefix);
    const indicatorParameter = `${prefix}\\${leaf}`;
    // planGoalSum refuses a second sum; say it the way the other scripts do
    if (goals.some(goal => goal.indicatorParameter === indicatorParameter)) throw new Error(`"${iteration.roadmap.name}" version ${iteration.version} already has the goal ${indicatorParameter}; refusing to make a second one`);
    plans.push(await planGoalSum({
      version: { iterationId: iteration.id, roadmapName: iteration.roadmap.name, version: iteration.version },
      orgId: iteration.roadmap.access_control.org_id,
      authorId,
      prefix,
      indicatorParameter,
      name: namePattern.replaceAll("{group}", group).trim() || null,
      description: descriptionPattern ? descriptionPattern.replaceAll("{group}", group) : null,
      goals,
    }));
  }

  const report = goalSumReport(plans);
  if (reportFile) fs.writeFileSync(reportFile, report);
  else process.stdout.write(report);

  if (sqlFile) {
    const sql = goalSumSqlFile(plans, new Date());
    fs.writeFileSync(sqlFile, sql);
    console.error(`SQL skriven till ${sqlFile}: ${goalSumSql(plans).statements.length} insert-satser, ${(Buffer.byteLength(sql) / 1024).toFixed(1)} kB`);
  }
  if (doWrite) {
    await runPlanSql(goalSumSql(plans));
    console.error(`Skrev ${plans.length} summamålbanor: ${plans.map(plan => plan.goalId).join(", ")}`);
  }
}

// Fail loudly: an error swallowed here would look like a finished run
main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
