/**
 * Turns a reviewed action list for a workshop into a SQL plan, its undo and a report.
 * Reads two files and writes three; without --scale-goals it never connects to a database.
 * A human runs the SQL on the target after a backup, as for the other bulk imports (see
 * scripts/lib/planSql.ts for the file's layout).
 *
 * The workshops it knows (--workshop, see `workshops` below): the Boden–Luleå workshop
 * (2026-03-11, Viable Cities; the default) and the Sundsvall workshop on construction and
 * civil works (2026-12-09), whose list is a selection made ahead of the workshop.
 *
 * Each org gets a roadmap of its own holding every included row as an action:
 * - marked with the workshop's tag (a TAG field, filterable at /actions?tag=…), and with
 *   one more tag per Transition Element the row was matched to, where the file has that column
 * - in a DRAFT version, so only the roadmap's editors see anything until it is published
 *   (roadmapless actions would have been public at once); --published creates it published instead
 * - linked to a goal through an Effect without numbers, by default only where the org has
 *   a goal of its own with the same indicator (a goal's page lists every action with an
 *   effect on it, whoever may see the action, so an effect on someone else's public goal
 *   would show the draft's action names there)
 *
 * Usage:
 *   yarn tsx scripts/prisma/import-workshop-actions.ts --review <granskning-atgarder.csv> --goals <prod-goals.tsv> --out <dir>
 *   --workshop <key>            boden-lulea (default) or sundsvall
 *   --orgs lulea,boden          which of the workshop's orgs get a set (default: all of them)
 *   --link own|direct|none      how Mål-id becomes an effect (default: own)
 *   --goal-roadmap <org>=<id>   another roadmap of the org to look for its own goals in (repeatable),
 *                               e.g. boden=73260399-e212-407c-a71e-d027c16497fe for Boden's scaled copy of the national scenario
 *   --only-matched              leave out rows without a Mål-id
 *   --origin <org>              the other orgs' actions point at this org's as their origin (origin_action_id)
 *   --hidden                    also hide the roadmaps from listings
 *   --published                 create the version PUBLISHED: visible at once to everyone the sharing reaches
 *   --sharing org|public        the roadmaps' sharing (default: org, the org's members). With --published, public
 *                               shows the roadmap, its goals, actions, effects and tags to anyone, signed in or not
 *   --draft                     label the files as generated from an unreviewed file
 *   --author <org>=<user id>    the user the org's roadmap and its version are attributed to (repeatable)
 *   --scale-goals <author id>   put scaled copies of the matched national goals into each org's new roadmap and
 *                               land the effects there (implies --link own against that roadmap only). Reads the
 *                               national goals from DATABASE_URL, which must be a copy of the target, and fetches
 *                               statistics; run with `--conditions=react-server` like copy-national-to-area.ts.
 *                               The id is the author of the copies where the org has no --author; "none" leaves
 *                               them without an author.
 *   --copy-goals <csv>          with --scale-goals: also copy the national goals of this selection file (column
 *                               "Mål-id", rows with "nej" in "Ta med" left out), whether or not an action is matched to them
 *   --same-quantity             with --scale-goals: a goal of yearly energy is not turned into installed capacity by
 *                               a local capacity statistic; it goes by its scaling rule and keeps its unit
 *   --statistics <dir>          with --scale-goals: keeps each org's fetched statistics in the directory and
 *                               reads them from it when they exist
 *   --intensive-as-is           with --scale-goals: as for copy-national-to-area.ts
 *
 * The review file: columns are found by header, in any order, and other columns are ignored.
 * Rows with "nej" in "Ta med" (or "Ta med?") and rows without an action are left out; "ja" and
 * empty both include. "Transition Element" is optional, several are separated by "|".
 * Also optional: "Taggar" (further tags, "|" between them), "Effekt" ("nej" keeps the row's
 * goals as proposals only) and any number of columns named "Fält: <rubrik>", each a field.
 * "Ursprung-id" (optional) is the id of an action outside the import that the row's action is a
 * copy of, e.g. another org's original of the same workshop action: the link is made if that action
 * exists when the SQL runs, so the plan applies before or after the plan that creates the originals.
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
import { GoalLink, parseGoalCatalogue, parseGoalSelection, parseReview, planToReport, planToSql, planToUndoSql, planWorkshopImport, workshopRoadmapIds, WorkshopSharing } from "../lib/workshopImport";
import type { CatalogueGoal, GoalCopies, ReviewRow, Workshop, WorkshopOrg } from "../lib/workshopImport";

/** Never change a key once a plan has been applied: every generated id derives from the workshop's and the org's. */
const workshops: Record<string, { workshop: Workshop, orgs: WorkshopOrg[] }> = {
  "boden-lulea": {
    workshop: {
      key: "ws-viable-cities-boden-lulea-2026-03-11",
      tag: "WS Boden-Luleå",
      roadmapName: org => `WS Viable Cities – workshop Boden och Luleå 2026-03-11 (${org.actor})`,
      roadmapDescription: "Åtgärdsförslag från den gemensamma Viable Cities-workshopen för Boden och Luleå den 11 mars 2026, grupperade efter område och den målbana varje åtgärd är tänkt att påverka. Åtgärderna är förslag från workshopen, inte beslutade åtgärder.",
      iterationDescription: "Importerad från workshopens sammanställning. Utkast tills någon har gått igenom och publicerat.",
    },
    orgs: [
      {
        key: "lulea",
        id: "40d179aa-3782-4f05-b690-b90783ab36c2",
        // Named "Luleå" when the plan was applied (2026-12-04), renamed since
        name: "Luleå Kommun",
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
    ],
  },
  "sundsvall": {
    workshop: {
      key: "ws-sundsvall-bygg-anlaggning-2026-12-09",
      tag: "WS Sundsvall",
      roadmapName: org => `WS Bygg och anläggning – workshop ${org.actor} 2026-12-09`,
      roadmapDescription: "Underlag till workshopen om bygg och anläggning i Sundsvall den 9 december 2026: nationella målbanor ur Energimyndighetens scenario Lokal miljöhänsyn som rör bygg och anläggning, skalade till Sundsvall, och åtgärdsförslag kopplade till dem. Åtgärderna är förslag hämtade från Viable Cities-workshopen för Boden och Luleå och från Uppsalas och Enköpings åtgärdslistor, inte beslutade åtgärder i Sundsvall.",
      iterationDescription: "Sammanställd inför workshopen. Målbanorna är skalade kopior av de nationella, åtgärderna är förslag att utgå från.",
    },
    orgs: [
      {
        key: "sundsvall",
        id: "a101b3f0-f576-4f1f-8b5a-1b06aa4feea4",
        name: "Sundsvall Kommun",
        actor: "Sundsvall",
        geoAreaCode: "2281",
        // No grant: the org has no ansvariga, so only super admins edit until one is appointed (or the group "sundsvall.se" is given RW)
        editorGroup: null,
        goalRoadmapIds: [],
      },
    ],
  },
};

type ScaleOptions = { authorId: string | null, statisticsDir: string | null, intensiveAsIs: boolean, sameQuantity: boolean, alsoCopy: string[], published: boolean };

/**
 * Scaled copies of the national goals the included rows are matched to, one set per
 * org, planned into the roadmap the import creates for it. Returns the copies' rows
 * for the import's transaction, the copies as catalogue goals, and a report per org.
 */
async function planGoalCopies(workshop: Workshop, rows: ReviewRow[], catalogue: CatalogueGoal[], chosen: WorkshopOrg[], scale: ScaleOptions) {
  // Loaded here so that the plain import stays free of the database and the app's code
  const [{ prisma }, areaCopy, source, { requiredStatistics }, { seedT }, fs] = await Promise.all([
    import("@/lib/prisma"), import("../lib/areaCopy"), import("../lib/areaCopySource"), import("../lib/statisticsSnapshot"), import("./seed/i18n"), import("node:fs"),
  ]);
  const wanted = new Set([...rows.filter(row => row.include && row.action && row.effects).flatMap(row => row.goalIds), ...scale.alsoCopy]);
  const byId = new Map(catalogue.map(goal => [goal.id, goal]));
  const roadmapIds = new Set([...wanted].map(id => byId.get(id)?.roadmapId));
  if (roadmapIds.size !== 1 || roadmapIds.has(undefined)) throw new Error("--scale-goals needs every matched goal to be in the goal export and in one and the same national roadmap");
  const version = await source.findSource([...roadmapIds][0]!);
  const { goals, count } = await source.readSourceGoals(version.id);
  const missing = [...wanted].filter(id => !goals.some(goal => goal.id === id));
  if (missing.length > 0) throw new Error(`Matched goals that are not in "${version.roadmap.name}" version ${version.version} of DATABASE_URL, or lack a series: ${missing.join(", ")}`);

  const t = await seedT();
  const copies: GoalCopies = new Map();
  const planned: CatalogueGoal[] = [];
  const reports = new Map<string, string>();
  for (const org of chosen) {
    const geoArea = await prisma.geoAreas.findUnique({ where: { code: org.geoAreaCode }, select: { code: true, name: true, type: true } });
    if (!geoArea) throw new Error(`No geo area has the code ${org.geoAreaCode}`);
    const selected = goals.filter(goal => wanted.has(goal.id));
    const statisticsFile = scale.statisticsDir ? path.join(scale.statisticsDir, `statistics-${org.key}.json`) : null;
    let gathered: Awaited<ReturnType<typeof source.gatherStatistics>>;
    if (statisticsFile && fs.existsSync(statisticsFile)) gathered = JSON.parse(fs.readFileSync(statisticsFile, "utf8"));
    else {
      gathered = await source.gatherStatistics(requiredStatistics(t, selected.map(goal => goal.indicatorParameter), [geoArea], { copiesOnly: true }), false);
      if (statisticsFile) fs.writeFileSync(statisticsFile, JSON.stringify(gathered) + "\n");
    }
    const ids = workshopRoadmapIds(workshop, org);
    const name = workshop.roadmapName(org);
    const plan = await areaCopy.planAreaCopy(t, {
      source: { roadmapId: version.roadmap.id, roadmapName: version.roadmap.name, iterationId: version.id, version: version.version, goalCount: count },
      area: geoArea,
      orgId: org.id,
      authorId: org.authorId ?? scale.authorId,
      name,
      linkParent: false,
      goals,
      only: wanted,
      into: { roadmapId: ids.roadmapId, iterationId: ids.iterationId },
    }, gathered.statistics, { intensiveAsIs: scale.intensiveAsIs, sameQuantity: scale.sameQuantity });
    if (plan.skipped.length > 0) throw new Error(`${org.name}: no scaling method worked for ${plan.skipped.map(skip => skip.goal.indicatorParameter).join(", ")}`);
    copies.set(org.key, {
      goalIds: plan.copies.map(copy => copy.id),
      guards: [areaCopy.areaCopySourceGuard(plan)],
      statements: areaCopy.areaCopyGoalStatements(plan),
      stored: areaCopy.areaCopyStored(plan, `${org.key}_`),
      undo: areaCopy.areaCopyUndoStatements(plan),
    });
    planned.push(...plan.copies.map((copy): CatalogueGoal => ({ id: copy.id, name: copy.source.name, indicatorParameter: copy.source.indicatorParameter, roadmapId: ids.roadmapId, roadmapName: name, version: 1, status: scale.published ? "PUBLISHED" : "DRAFT", hidden: false, planned: true })));
    reports.set(org.key, areaCopy.areaCopyReport(plan, gathered.notes));
    // The copies are the only goals the effects may land on
    org.goalRoadmapIds = [ids.roadmapId];
  }
  return { copies, planned, reports };
}

async function main() {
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
  const preset = workshops[value("--workshop") ?? "boden-lulea"];
  if (!preset) throw new Error(`Unknown --workshop ${value("--workshop")}; known: ${Object.keys(workshops).join(", ")}`);
  const { workshop, orgs } = preset;
  const sharing = (value("--sharing") ?? "org").toUpperCase() as WorkshopSharing;
  if (!Object.values(WorkshopSharing).includes(sharing)) throw new Error(`Unknown --sharing ${value("--sharing")}`);
  const published = args.includes("--published");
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
  for (const pair of values("--author")) {
    const [key, userId] = pair.split("=");
    const org = chosen.find(candidate => candidate.key === key);
    if (!org || !userId) throw new Error(`Bad --author ${pair}`);
    org.authorId = userId;
  }

  const reviewPath = required("--review");
  const goalsPath = required("--goals");
  const outDir = required("--out");
  const rows = parseReview(readFileSync(reviewPath, "utf8"));
  const catalogue = parseGoalCatalogue(readFileSync(goalsPath, "utf8"));
  const scaleAuthor = value("--scale-goals");
  if (scaleAuthor && link !== GoalLink.Own) throw new Error("--scale-goals lands the effects on the copies, which is --link own");
  const copyGoals = value("--copy-goals");
  if (copyGoals && !scaleAuthor) throw new Error("--copy-goals needs --scale-goals");
  const alsoCopy = copyGoals ? parseGoalSelection(readFileSync(copyGoals, "utf8")) : [];
  const scaled = scaleAuthor
    ? await planGoalCopies(workshop, rows, catalogue, chosen, { authorId: scaleAuthor === "none" ? null : scaleAuthor, statisticsDir: value("--statistics") ?? null, intensiveAsIs: args.includes("--intensive-as-is"), sameQuantity: args.includes("--same-quantity"), alsoCopy, published })
    : null;
  const plan = planWorkshopImport(
    rows,
    [...catalogue, ...scaled?.planned ?? []],
    workshop,
    chosen,
    { link, onlyMatched: args.includes("--only-matched"), hidden: args.includes("--hidden"), originOrgKey: value("--origin") ?? null, published, sharing },
  );

  const draft = args.includes("--draft");
  const header = [
    ...(draft ? ["UTKAST: genererad från en ogranskad granskningsfil. Kör inte mot produktion."] : []),
    `Import av workshopens åtgärder (${workshop.tag}) för ${plan.orgs.map(orgPlan => orgPlan.org.name).join(" och ")}.`,
    `Källa: ${path.basename(reviewPath)} och ${path.basename(goalsPath)}; genererad ${new Date().toISOString().slice(0, 10)} med ${[...values("--workshop").flatMap(key => ["--workshop", key]), "--link", link.toLowerCase(), ...args.filter(arg => ["--only-matched", "--hidden", "--published", "--same-quantity"].includes(arg)), ...values("--sharing").flatMap(key => ["--sharing", key]), ...(copyGoals ? ["--copy-goals", path.basename(copyGoals)] : []), ...values("--goal-roadmap").flatMap(pair => ["--goal-roadmap", pair]), ...values("--origin").flatMap(key => ["--origin", key]), ...values("--author").flatMap(pair => ["--author", pair]), ...(scaleAuthor ? ["--scale-goals", scaleAuthor] : []), ...(args.includes("--intensive-as-is") ? ["--intensive-as-is"] : [])].join(" ")}.`,
  ];
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, "import-plan.sql"), sqlFile([...header, "Ta en backup först. Ångra med import-undo.sql."], planToSql(plan, scaled?.copies)));
  writeFileSync(path.join(outDir, "import-undo.sql"), sqlFile([...header, "Tar bort exakt det som import-plan.sql skapade, på id."], planToUndoSql(plan, scaled?.copies)));
  writeFileSync(path.join(outDir, "import-report.md"), planToReport(plan, header.map(line => `${line}  `)));
  for (const [key, report] of scaled?.reports ?? []) writeFileSync(path.join(outDir, `import-goals-${key}.md`), report);

  for (const orgPlan of plan.orgs) {
    console.error(`${orgPlan.org.name}: ${orgPlan.actions.length} åtgärder, ${orgPlan.actions.reduce((sum, action) => sum + action.effects.length, 0)} effekter`);
  }
  console.error(`${plan.skipped.length} rader utelämnade, ${plan.warnings.length} varningar; se ${path.join(outDir, "import-report.md")}`);
}

// Fail loudly, and end the process: with --scale-goals a database pool is open
main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
