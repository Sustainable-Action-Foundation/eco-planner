/**
 * Checks that dates survive the app's Prisma client (the pg driver adapter) unchanged, in the
 * time zone this process runs in:
 *
 * - `DateRecords.timestamp` (`DATE`, part of the primary key) must come back as exact UTC midnight;
 *   the app refuses any series whose dates are anything else (`isISOIshDate`).
 * - `created_at`-style columns (`timestamp(3)` without time zone) must hold UTC wall-clock time and
 *   come back as the instant that was written.
 *
 * Both are compared against what the database itself says is stored (`::text`), so a driver that
 * shifts on the way in and back out again does not pass.
 *
 * Run it under more than one zone, against a database with the current schema that only tests
 * touch (it creates one org and deletes it again):
 *
 *   TZ=Europe/Stockholm yarn tsx --conditions=react-server scripts/prisma/check-date-roundtrip.ts
 *   TZ=UTC yarn tsx --conditions=react-server scripts/prisma/check-date-roundtrip.ts
 */
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";

/** Calendar days to store: year starts (what the app writes), plus days where a local-time reading would show */
const DAYS = [
  "1850-01-01", // before standard time: Stockholm ran on local mean time (+01:12:12)
  "1900-01-01",
  "1970-01-01",
  "1990-01-01",
  "2020-01-01",
  "2020-07-01", // summer time
  "2026-03-29", // the day clocks go forward in Sweden
  "2026-10-25", // the day they go back
  "2050-01-01",
  "2100-01-01",
];

/** Instants whose UTC wall-clock reading does not exist, or exists twice, as Swedish local time */
const INSTANTS = [
  "2026-03-29T02:30:00.123Z",
  "2026-10-25T00:30:00.456Z",
  "2026-10-25T01:30:00.789Z",
  "2026-01-01T00:00:00.000Z",
  "2026-06-30T23:59:59.999Z",
];

const failures: string[] = [];
function check(what: string, actual: unknown, expected: unknown) {
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  if (!same) failures.push(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

async function main() {
  const [{ zone }] = await prisma.$queryRaw<{ zone: string }[]>`SELECT current_setting('TimeZone') AS zone`;
  console.info(`process TZ=${process.env.TZ ?? "(unset)"} (offset now ${-new Date().getTimezoneOffset()} min), database session TimeZone=${zone}`);

  const org = await prisma.orgs.create({ data: { name: `date-roundtrip-${randomUUID()}` } });
  try {
    const recipe = await prisma.recipes.create({ data: { org_id: org.id, recipe: { check: "date round trip" } } });
    const series = await prisma.dataSeries.create({
      data: {
        org_id: org.id,
        recipe_used_id: recipe.id,
        values: { createMany: { data: DAYS.map((day, index) => ({ timestamp: new Date(`${day}T00:00:00Z`), value: index })) } },
      },
    });

    // DATE: what the database stored, and what comes back
    const storedDays = await prisma.$queryRaw<{ day: string }[]>`
      SELECT "timestamp"::text AS day FROM "DateRecords" WHERE data_series_id = ${series.id} ORDER BY "timestamp"`;
    check("stored DATE values", storedDays.map(row => row.day), DAYS);

    const readBack = await prisma.dateRecords.findMany({ where: { data_series_id: series.id }, orderBy: { timestamp: "asc" } });
    check("read DATE values", readBack.map(row => row.timestamp.toISOString()), DAYS.map(day => `${day}T00:00:00.000Z`));

    // DATE as a key and as a filter
    for (const day of DAYS) {
      const timestamp = new Date(`${day}T00:00:00Z`);
      const row = await prisma.dateRecords.findUnique({ where: { data_series_id_timestamp: { data_series_id: series.id, timestamp } } });
      check(`findUnique by key ${day}`, row?.timestamp.toISOString(), timestamp.toISOString());
    }
    const from2020 = await prisma.dateRecords.count({ where: { data_series_id: series.id, timestamp: { gte: new Date("2020-01-01T00:00:00Z") } } });
    check("count from 2020-01-01", from2020, DAYS.filter(day => day >= "2020-01-01").length);
    const rewritten = await prisma.dateRecords.update({
      where: { data_series_id_timestamp: { data_series_id: series.id, timestamp: new Date("2050-01-01T00:00:00Z") } },
      data: { value: 42 },
    });
    check("update by key", [rewritten.timestamp.toISOString(), rewritten.value], ["2050-01-01T00:00:00.000Z", 42]);

    // A second write of the same day must hit the primary key, not land beside it
    const duplicate = await prisma.dateRecords.create({ data: { data_series_id: series.id, timestamp: new Date("2020-01-01T00:00:00Z"), value: 1 } })
      .then(() => "inserted", (error: unknown) => (error as { code?: string }).code ?? "unknown error");
    check("duplicate day", duplicate, "P2002");

    // timestamp(3) without time zone: explicit instants
    for (const instant of INSTANTS) {
      const control = await prisma.accessControls.create({ data: { org_id: org.id, created_at: new Date(instant) } });
      check(`read created_at ${instant}`, control.created_at.toISOString(), instant);
      const again = await prisma.accessControls.findUniqueOrThrow({ where: { id: control.id } });
      check(`re-read created_at ${instant}`, again.created_at.toISOString(), instant);
      const [stored] = await prisma.$queryRaw<{ at: string }[]>`SELECT created_at::text AS at FROM "AccessControls" WHERE id = ${control.id}`;
      check(`stored created_at ${instant}`, stored.at, instant.replace("T", " ").replace("Z", "").replace(/\.000$/, ""));
    }

    // Defaults: @default(now()) and @updatedAt, against this process' clock and the database's UTC clock
    const before = Date.now();
    const control = await prisma.accessControls.create({ data: { org_id: org.id } });
    const after = Date.now();
    const [clock] = await prisma.$queryRaw<{ created: string, updated: string, utc: string }[]>`
      SELECT created_at::text AS created, updated_at::text AS updated, (now() AT TIME ZONE 'UTC')::text AS utc
      FROM "AccessControls" WHERE id = ${control.id}`;
    const slackMs = 5_000;
    const within = (date: Date) => date.getTime() >= before - slackMs && date.getTime() <= after + slackMs;
    check("default created_at is now", within(control.created_at), true);
    check("default updated_at is now", within(control.updated_at), true);
    check("stored default created_at is UTC wall clock", Math.abs(Date.parse(`${clock.created.replace(" ", "T")}Z`) - Date.parse(`${clock.utc.replace(" ", "T")}Z`)) < slackMs, true);
    check("stored default updated_at is UTC wall clock", Math.abs(Date.parse(`${clock.updated.replace(" ", "T")}Z`) - Date.parse(`${clock.utc.replace(" ", "T")}Z`)) < slackMs, true);

    // The column default (CURRENT_TIMESTAMP), as used by SQL that does not go through Prisma (bulk
    // scripts). Prisma sends its own UTC values, so this is the one check that depends on the
    // database's TimeZone setting: it fails unless that is UTC.
    const rawId = randomUUID();
    await prisma.$executeRaw`INSERT INTO "AccessControls" (id, org_id, updated_at) VALUES (${rawId}, ${org.id}, now() AT TIME ZONE 'UTC')`;
    const raw = await prisma.accessControls.findUniqueOrThrow({ where: { id: rawId } });
    check("column default created_at (raw SQL insert) is now; needs the database TimeZone to be UTC", within(raw.created_at), true);
    check("raw insert updated_at is now", within(raw.updated_at), true);
  }
  finally {
    await prisma.orgs.delete({ where: { id: org.id } });
    await prisma.$disconnect();
  }

  if (failures.length > 0) {
    console.error(`FAILED (${failures.length}):\n${failures.map(failure => `  - ${failure}`).join("\n")}`);
    process.exit(1);
  }
  console.info(`OK: ${DAYS.length} days and ${INSTANTS.length} instants round-trip unchanged`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
