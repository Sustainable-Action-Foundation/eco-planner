/**
 * Turns the reviewed action list from the Boden–Luleå workshop (2026-03-11, Viable Cities)
 * into a SQL plan, its undo and a report. Reads two files and writes three; it never
 * connects to a database. A human runs the SQL on the target after a backup, as for the
 * other bulk imports (see scripts/lib/planSql.ts for the file's layout).
 *
 * Each org gets a roadmap of its own holding every included row as an action:
 * - marked with the tag "WS Boden-Luleå" (a TAG field, filterable at /actions?tag=…), and with
 *   one more tag per Transition Element the row was matched to, where the file has that column
 * - in a DRAFT version, so only the roadmap's editors see anything until it is published;
 *   roadmapless actions would have been public at once
 * - linked to a goal through an Effect without numbers, by default only where the org has
 *   a goal of its own with the same indicator (a goal's page lists every action with an
 *   effect on it, whoever may see the action, so an effect on someone else's public goal
 *   would show the draft's action names there)
 *
 * Usage:
 *   yarn tsx scripts/prisma/import-workshop-actions.ts --review <granskning-atgarder.csv> --goals <prod-goals.tsv> --out <dir>
 *   --orgs lulea,boden          which orgs get a set (default: both)
 *   --link own|direct|none      how Mål-id becomes an effect (default: own)
 *   --goal-roadmap <org>=<id>   another roadmap of the org to look for its own goals in (repeatable),
 *                               e.g. boden=73260399-e212-407c-a71e-d027c16497fe for Boden's scaled copy of the national scenario
 *   --only-matched              leave out rows without a Mål-id
 *   --origin <org>              the other orgs' actions point at this org's as their origin (origin_action_id)
 *   --hidden                    also hide the roadmaps from listings
 *   --draft                     label the files as generated from an unreviewed file
 *
 * The review file: columns are found by header, in any order, and other columns are ignored.
 * Rows with "nej" in "Ta med" (or "Ta med?") and rows without an action are left out; "ja" and
 * empty both include. "Transition Element" is optional, several are separated by "|".
 * "Mål-id" holds zero or more goal ids (comma separated) that must exist in the goal export.
 * The goal export is `mariadb --batch` output with the columns goal_id, name, indicator_parameter,
 * roadmap_id, roadmap_name, version, status, hidden.
 *
 * Ids are derived from the workshop, the org and the row's Nr, so the same review file always
 * yields the same plan, and the SQL refuses to run where it is already applied.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sqlFile } from "../lib/planSql";
import { GoalLink, parseGoalCatalogue, parseReview, planToReport, planToSql, planToUndoSql, planWorkshopImport } from "../lib/workshopImport";
import type { Workshop, WorkshopOrg } from "../lib/workshopImport";

const workshop: Workshop = {
  key: "ws-viable-cities-boden-lulea-2026-03-11",
  tag: "WS Boden-Luleå",
  roadmapName: org => `WS Viable Cities – workshop Boden och Luleå 2026-03-11 (${org.actor})`,
  roadmapDescription: "Åtgärdsförslag från den gemensamma Viable Cities-workshopen för Boden och Luleå den 11 mars 2026, grupperade efter område och den målbana varje åtgärd är tänkt att påverka. Åtgärderna är förslag från workshopen, inte beslutade åtgärder.",
  iterationDescription: "Importerad från workshopens sammanställning. Utkast tills någon har gått igenom och publicerat.",
};

const orgs: WorkshopOrg[] = [
  {
    key: "lulea",
    id: "40d179aa-3782-4f05-b690-b90783ab36c2",
    name: "Luleå",
    actor: "Luleå",
    geoAreaCode: "2580",
    // Luleå has no ansvariga; this group is what gives its members edit access to the org's other draft roadmap
    editorGroup: "lulea.se",
    // "Viable Cities-färdplan utifrån Koordinerad klimatomställning", a draft
    goalRoadmapIds: ["b7c292fd-4298-46d7-a61d-afa044dffa15"],
  },
  {
    key: "boden",
    id: "bcce9931-a7a0-11f1-b6cc-92000701dd1f",
    name: "Bodens kommun",
    actor: "Boden",
    geoAreaCode: "2582",
    editorGroup: null,
    // Boden's scaled copy of the national scenario is public by URL, so it is opt-in (--goal-roadmap)
    goalRoadmapIds: [],
  },
];

function main() {
  const args = process.argv.slice(2);
  const values = (flag: string) => args.flatMap((arg, index) => arg === flag ? [args[index + 1] ?? ""] : []);
  const value = (flag: string) => values(flag).at(-1);
  const required = (flag: string) => {
    const found = value(flag);
    if (!found) throw new Error(`Missing ${flag}; see the header of this file`);
    return found;
  };

  const link = (value("--link") ?? "own").toUpperCase() as GoalLink;
  if (!Object.values(GoalLink).includes(link)) throw new Error(`Unknown --link ${value("--link")}`);
  const selected = (value("--orgs") ?? orgs.map(org => org.key).join(",")).split(",");
  const chosen = selected.map(key => {
    const org = orgs.find(candidate => candidate.key === key);
    if (!org) throw new Error(`Unknown org "${key}"`);
    return { ...org, goalRoadmapIds: [...org.goalRoadmapIds] };
  });
  for (const pair of values("--goal-roadmap")) {
    const [key, roadmapId] = pair.split("=");
    const org = chosen.find(candidate => candidate.key === key);
    if (!org || !roadmapId) throw new Error(`Bad --goal-roadmap ${pair}`);
    org.goalRoadmapIds.push(roadmapId);
  }

  const reviewPath = required("--review");
  const goalsPath = required("--goals");
  const outDir = required("--out");
  const plan = planWorkshopImport(
    parseReview(readFileSync(reviewPath, "utf8")),
    parseGoalCatalogue(readFileSync(goalsPath, "utf8")),
    workshop,
    chosen,
    { link, onlyMatched: args.includes("--only-matched"), hidden: args.includes("--hidden"), originOrgKey: value("--origin") ?? null },
  );

  const draft = args.includes("--draft");
  const header = [
    ...(draft ? ["UTKAST: genererad från en ogranskad granskningsfil. Kör inte mot produktion."] : []),
    `Import av workshopens åtgärder (${workshop.tag}) för ${plan.orgs.map(orgPlan => orgPlan.org.name).join(" och ")}.`,
    `Källa: ${path.basename(reviewPath)} och ${path.basename(goalsPath)}; genererad ${new Date().toISOString().slice(0, 10)} med ${["--link", link.toLowerCase(), ...args.filter(arg => ["--only-matched", "--hidden"].includes(arg)), ...values("--goal-roadmap").flatMap(pair => ["--goal-roadmap", pair]), ...values("--origin").flatMap(key => ["--origin", key])].join(" ")}.`,
  ];
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, "import-plan.sql"), sqlFile([...header, "Ta en backup först. Ångra med import-undo.sql."], planToSql(plan)));
  writeFileSync(path.join(outDir, "import-undo.sql"), sqlFile([...header, "Tar bort exakt det som import-plan.sql skapade, på id."], planToUndoSql(plan)));
  writeFileSync(path.join(outDir, "import-report.md"), planToReport(plan, header.map(line => `${line}  `)));

  for (const orgPlan of plan.orgs) {
    console.error(`${orgPlan.org.name}: ${orgPlan.actions.length} åtgärder, ${orgPlan.actions.reduce((sum, action) => sum + action.effects.length, 0)} effekter`);
  }
  console.error(`${plan.skipped.length} rader utelämnade, ${plan.warnings.length} varningar; se ${path.join(outDir, "import-report.md")}`);
}

try {
  main();
}
catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
