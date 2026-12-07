/**
 * Gives the actions of the Boden–Luleå workshop (imported as one equal set per kommun by
 * scripts/prisma/import-workshop-actions.ts) originals owned by an org of their own, "Viable Cities",
 * and makes each kommun's existing action a copy of its original through `origin_action_id`: the
 * pattern of the municipal catalogues (scripts/prisma/backfill-action-origins.ts), as a guarded
 * plan with an undo. The existing actions keep everything else as it is.
 *
 * Reads the copies from DATABASE_URL, which must be a copy of the target, and writes three files:
 * the plan, its undo and a report. A human runs the SQL on the target after a backup.
 *
 * Usage (the react-server condition turns the prisma module's server-only import into a no-op):
 *   yarn tsx --conditions=react-server scripts/prisma/plan-workshop-originals.ts --out <dir>
 *   --placement draft-roadmap|database   where the originals live (default: draft-roadmap)
 *       draft-roadmap  a roadmap of the new org with one DRAFT version: only those who may edit it
 *                      (the org's ansvariga, super admins) see the originals, so nothing new shows
 *                      to anyone else, and no copy shows a neighbour to those who cannot see the original
 *       database       without a roadmap, in the shared action database: every original is public at
 *                      once (names, tags, descriptions, fields), as for Uppsala's and Enköping's originals
 *   --domain <e-mail domain>             the domain whose new accounts join the org (Orgs.domain); it must
 *                                        also be in src/lib/allowedDomains.ts for accounts to be created at all
 *
 * The Sundsvall workshop's actions (import-workshop-actions.ts --workshop sundsvall) that came from the
 * same workshop rows are pointed at the same originals when they are there; the plan applies before
 * or after that import, which links them itself when the originals already exist.
 *
 * Ids derive from the workshop and each action's number, so the plan is the same every time and
 * the SQL refuses to run where it is already applied.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "@/lib/prisma";
import { isAllowedDomain } from "@/functions/enrollment";
import { sqlFile } from "../lib/planSql";
import { fieldHeaders } from "../lib/workshopImport";
import { originalsToReport, originalsToSql, originalsToUndoSql, OriginalsPlacement, planWorkshopOriginals } from "../lib/workshopOriginals";
import { workshops } from "../lib/workshops";

/** Never change once a plan has been applied: the originals' ids derive from it */
const ORG_KEY = "viable-cities";
const ORG_NAME = "Viable Cities";

async function main() {
  const args = process.argv.slice(2);
  const value = (flag: string) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
  const outDir = value("--out");
  if (!outDir) throw new Error("Missing --out; see the header of this file");
  const placementArg = value("--placement") ?? "draft-roadmap";
  const placement = placementArg === "draft-roadmap" ? OriginalsPlacement.DraftRoadmap : placementArg === "database" ? OriginalsPlacement.Database : null;
  if (!placement) throw new Error(`Unknown --placement ${placementArg}`);
  const domain = value("--domain")?.toLowerCase() ?? null;
  if (domain && !isAllowedDomain(domain)) throw new Error(`${domain} is not in src/lib/allowedDomains.ts: no account could be created for it, so claiming it would enrol no one`);

  const { workshop, orgs } = workshops["boden-lulea"];
  const copies = await prisma.actions.findMany({
    where: { org_id: { in: orgs.map(org => org.id) }, fields: { some: { header: "TAG", value: workshop.tag } } },
    select: {
      id: true,
      name: true,
      indicator_parameter: true,
      start_year: true,
      end_year: true,
      origin_action_id: true,
      org: { select: { id: true, name: true } },
      fields: { select: { header: true, value: true, type: true, order: true }, orderBy: { order: "asc" } },
    },
    orderBy: [{ org: { name: "asc" } }, { name: "asc" }, { id: "asc" }],
  });
  if (copies.length === 0) throw new Error(`No action of ${orgs.map(org => org.name).join(" or ")} has the tag ${workshop.tag} in DATABASE_URL`);

  const sundsvall = workshops["sundsvall"];
  const plan = planWorkshopOriginals({
    workshopKey: workshop.key,
    numberHeader: fieldHeaders.nr,
    org: { key: ORG_KEY, name: ORG_NAME, domain },
    placement,
    roadmap: {
      name: "WS Viable Cities – workshop Boden och Luleå 2026-03-11 (original)",
      description: "Originalen till åtgärdsförslagen från den gemensamma Viable Cities-workshopen för Boden och Luleå den 11 mars 2026. Kommunernas egna åtgärder från workshopen är kopior av dessa. Åtgärderna är förslag från workshopen, inte beslutade åtgärder.",
      iterationDescription: "Skapad ur kommunernas importerade åtgärder. Utkast tills någon har gått igenom och publicerat.",
      actor: ORG_NAME,
    },
    copies,
    furtherCopies: sundsvall.orgs.map(org => ({ label: `workshopen i ${org.actor} (${sundsvall.workshop.tag})`, workshopKey: sundsvall.workshop.key, orgKey: org.key })),
  });

  const header = [
    `Original hos ${ORG_NAME} för åtgärderna från workshopen ${workshop.tag}; åtgärderna hos ${orgs.map(org => org.name).join(" och ")} blir kopior.`,
    `Genererad ${new Date().toISOString().slice(0, 10)} ur en kopia av produktion med --placement ${placementArg}${domain ? ` --domain ${domain}` : ""}.`,
  ];
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, "originals-plan.sql"), sqlFile([...header, "Ta en backup först. Ångra med originals-undo.sql."], originalsToSql(plan)));
  writeFileSync(path.join(outDir, "originals-undo.sql"), sqlFile([...header, "Tar bort länkarna och exakt det som originals-plan.sql skapade, på id."], originalsToUndoSql(plan)));
  writeFileSync(path.join(outDir, "originals-report.md"), originalsToReport(plan, header.map(line => `${line}  `)));
  console.error(`${plan.originals.length} original, ${plan.originals.reduce((sum, original) => sum + original.copies.length, 0)} kopior länkas, ${plan.unmatched.length} utan nummer; se ${path.join(outDir, "originals-report.md")}`);
}

// @/lib/prisma keeps a pool open; end the process, and fail loudly
main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
