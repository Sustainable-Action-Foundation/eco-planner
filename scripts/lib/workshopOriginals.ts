/**
 * Plans originals for a workshop's actions that were imported as one equal set per org
 * (scripts/prisma/import-workshop-actions.ts): an org of its own gets one original of each
 * action and every org's existing action becomes a copy of it through `origin_action_id`.
 * The existing actions are not touched otherwise. Same idea as the municipal catalogues
 * (scripts/lib/actionOrigins.ts), with what a plan run on prod needs: ids derived from the
 * workshop, guards, a check before the commit and an undo.
 *
 * Pure: takes the copies as they sit in the database (the wording there is the truth, not
 * the review file they once came from) and renders SQL (scripts/lib/planSql.ts) and a report.
 */
import { raiseIf, sqlString, storedChecks } from "./planSql";
import type { PlanSql, StoredCount } from "./planSql";
import { stableId, workshopActionId } from "./workshopImport";

/** Where the originals live, which is what decides who sees them. */
export const OriginalsPlacement = {
  /** In a DRAFT version of a roadmap of the owning org: seen only by those who may edit it */
  DraftRoadmap: "DRAFT_ROADMAP",
  /** Without a roadmap, in the shared action database: world-readable at once, like the municipal catalogues' originals */
  Database: "DATABASE",
} as const;
export type OriginalsPlacement = (typeof OriginalsPlacement)[keyof typeof OriginalsPlacement];

export type CopyField = { header: string, value: string, type: string, order: number };

/** An org's action from the workshop, as stored. */
export type ExistingCopy = {
  id: string;
  name: string;
  indicator_parameter: string;
  start_year: number | null;
  end_year: number | null;
  origin_action_id: string | null;
  org: { id: string, name: string };
  fields: CopyField[];
};

export type OriginalsInput = {
  /** The workshop's id namespace: the originals' ids derive from it, the org key and each action's number */
  workshopKey: string;
  /** Header of the field holding the workshop's number of the action, the same on every org's copy */
  numberHeader: string;
  org: {
    /** Short handle for ids; never changes once a plan has been applied */
    key: string;
    name: string;
    /** E-mail domain whose new accounts join the org (`Orgs.domain`), if it should claim one */
    domain: string | null;
  };
  placement: OriginalsPlacement;
  /** The roadmap that holds the originals when they are not placed in the shared database */
  roadmap: { name: string, description: string, iterationDescription: string, actor: string };
  copies: ExistingCopy[];
  /**
   * Other imports whose actions are copies of the same originals when they exist: an action there has
   * the id that import derives for the same number. Linked if present, so this plan runs before or after them.
   */
  furtherCopies: { label: string, workshopKey: string, orgKey: string }[];
};

export type PlannedOriginal = {
  id: string;
  nr: string;
  name: string;
  indicator_parameter: string;
  start_year: number | null;
  end_year: number | null;
  fields: (CopyField & { id: string })[];
  /** The existing actions that become copies */
  copies: { id: string, orgName: string, differs: boolean }[];
  /** Ids an action of a further import would have, per import */
  candidates: { label: string, id: string }[];
};

export type OriginalsPlan = {
  input: OriginalsInput;
  orgId: string;
  accessControlId: string;
  roadmapId: string;
  iterationId: string;
  originals: PlannedOriginal[];
  /** Copies without the number field: left alone */
  unmatched: { id: string, orgName: string, name: string }[];
};

/** What makes two actions the same content: name, years and every field in order. */
function contentKey(action: Pick<ExistingCopy, "name" | "start_year" | "end_year" | "fields">): string {
  return JSON.stringify([action.name, action.start_year, action.end_year, [...action.fields].sort((a, b) => a.order - b.order).map(field => [field.header, field.value, field.type])]);
}

/**
 * One original per workshop number, holding what the first org's copy (by name) holds; every
 * copy with that number points at it. Throws when an org has two actions with one number or a
 * copy already has an origin: neither is this plan's to resolve.
 */
export function planWorkshopOriginals(input: OriginalsInput): OriginalsPlan {
  const clusters = new Map<string, ExistingCopy[]>();
  const unmatched: OriginalsPlan["unmatched"] = [];
  for (const copy of input.copies) {
    if (copy.origin_action_id) throw new Error(`"${copy.name}" of ${copy.org.name} already has an origin (${copy.origin_action_id})`);
    const nr = copy.fields.find(field => field.header === input.numberHeader)?.value.trim();
    if (!nr) { unmatched.push({ id: copy.id, orgName: copy.org.name, name: copy.name }); continue; }
    const members = clusters.get(nr) ?? [];
    if (members.some(member => member.org.id === copy.org.id)) throw new Error(`${copy.org.name} has two actions numbered ${nr}`);
    clusters.set(nr, [...members, copy]);
  }

  const originals = [...clusters].sort(([a], [b]) => a.localeCompare(b, "sv", { numeric: true })).map(([nr, members]): PlannedOriginal => {
    const sorted = [...members].sort((a, b) => a.org.name.localeCompare(b.org.name, "sv"));
    const representative = sorted[0];
    const key = contentKey(representative);
    return {
      id: workshopActionId(input.workshopKey, input.org.key, nr),
      nr,
      name: representative.name,
      indicator_parameter: representative.indicator_parameter,
      start_year: representative.start_year,
      end_year: representative.end_year,
      // Every field, in the copy's order: a header the original lacked would show the copy as drifted
      fields: [...representative.fields].sort((a, b) => a.order - b.order).map(field => ({ ...field, id: stableId(input.workshopKey, input.org.key, "field", nr, String(field.order)) })),
      copies: sorted.map(member => ({ id: member.id, orgName: member.org.name, differs: contentKey(member) !== key })),
      candidates: input.furtherCopies.map(further => ({ label: further.label, id: workshopActionId(further.workshopKey, further.orgKey, nr) })),
    };
  });

  return {
    input,
    orgId: stableId(input.workshopKey, input.org.key, "org"),
    accessControlId: stableId(input.workshopKey, input.org.key, "access-control"),
    roadmapId: stableId(input.workshopKey, input.org.key, "roadmap"),
    iterationId: stableId(input.workshopKey, input.org.key, "iteration"),
    originals,
    unmatched,
  };
}

const list = (ids: string[]) => ids.length > 0 ? ids.map(sqlString).join(", ") : "NULL";
const richText = (text: string) => JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const sqlInt = (value: number | null) => value === null ? "NULL" : String(value);

/** `CASE c.id WHEN <copy> THEN <original> … END` over the given pairs. */
function originOf(pairs: { copy: string, original: string }[]): string {
  return `CASE c.\`id\` ${pairs.map(pair => `WHEN ${sqlString(pair.copy)} THEN ${sqlString(pair.original)}`).join(" ")} END`;
}

function pairs(plan: OriginalsPlan): { existing: { copy: string, original: string }[], candidates: { copy: string, original: string }[] } {
  return {
    existing: plan.originals.flatMap(original => original.copies.map(copy => ({ copy: copy.id, original: original.id }))),
    candidates: plan.originals.flatMap(original => original.candidates.map(candidate => ({ copy: candidate.id, original: original.id }))),
  };
}

function counts(plan: OriginalsPlan, present: boolean): StoredCount[] {
  const { input } = plan;
  const inRoadmap = input.placement === OriginalsPlacement.DraftRoadmap;
  const originalIds = list(plan.originals.map(original => original.id));
  const { existing, candidates } = pairs(plan);
  const stored: StoredCount[] = [
    ["org", `SELECT COUNT(*) FROM \`Orgs\` WHERE \`id\` = ${sqlString(plan.orgId)}`, present ? 1 : 0],
    ["roadmap", `SELECT COUNT(*) FROM \`Roadmaps\` r JOIN \`RoadmapIterations\` i ON i.\`roadmap_id\` = r.\`id\` JOIN \`AccessControls\` ac ON ac.\`id\` = r.\`access_control_id\` WHERE r.\`id\` = ${sqlString(plan.roadmapId)} AND i.\`id\` = ${sqlString(plan.iterationId)} AND ac.\`id\` = ${sqlString(plan.accessControlId)}`, present && inRoadmap ? 1 : 0],
    ["originals", `SELECT COUNT(*) FROM \`Actions\` WHERE \`id\` IN (${originalIds})`, present ? plan.originals.length : 0],
    ["original_fields", `SELECT COUNT(*) FROM \`ActionFields\` WHERE \`action_id\` IN (${originalIds})`, present ? plan.originals.reduce((sum, original) => sum + original.fields.length, 0) : 0],
    ["copies_linked", `SELECT COUNT(*) FROM \`Actions\` c WHERE c.\`id\` IN (${list(existing.map(pair => pair.copy))}) AND c.\`origin_action_id\` = ${originOf(existing)}`, present ? existing.length : 0],
  ];
  if (candidates.length > 0) {
    stored.push(present
      // Whichever of the further imports' actions exist point at their original; how many exist is not this plan's to say
      ? ["further_copies_present_but_unlinked", `SELECT COUNT(*) FROM \`Actions\` c WHERE c.\`id\` IN (${list(candidates.map(pair => pair.copy))}) AND (c.\`origin_action_id\` IS NULL OR c.\`origin_action_id\` <> ${originOf(candidates)})`, 0]
      : ["further_copies_still_linked", `SELECT COUNT(*) FROM \`Actions\` c WHERE c.\`id\` IN (${list(candidates.map(pair => pair.copy))}) AND c.\`origin_action_id\` IS NOT NULL`, 0]);
  }
  return stored;
}

/**
 * The org, its roadmap when the originals get one, the originals with their fields, and the
 * links. Guarded so that nothing is written on a second run, or when a copy is no longer what
 * the plan read: renamed, given other fields, or already linked.
 */
export function originalsToSql(plan: OriginalsPlan): PlanSql {
  const { input } = plan;
  const now = "UTC_TIMESTAMP(3)";
  const org = sqlString(plan.orgId);
  const { existing, candidates } = pairs(plan);
  const copyIds = list(existing.map(pair => pair.copy));
  const copies = plan.originals.flatMap(original => original.copies.map(copy => ({ copy, original })));

  const guards = [
    raiseIf(
      `EXISTS (SELECT 1 FROM \`Orgs\` WHERE \`id\` = ${org}) OR EXISTS (SELECT 1 FROM \`Actions\` WHERE \`id\` IN (${list(plan.originals.map(original => original.id))})) OR EXISTS (SELECT 1 FROM \`Roadmaps\` WHERE \`id\` = ${sqlString(plan.roadmapId)})`,
      "The plan is already applied; run the undo file first",
    ),
    raiseIf(
      `EXISTS (SELECT 1 FROM \`Orgs\` WHERE \`name\` = ${sqlString(input.org.name)}${input.org.domain ? ` OR \`domain\` = ${sqlString(input.org.domain)}` : ""})`,
      `An org named ${input.org.name}${input.org.domain ? `, or one claiming ${input.org.domain},` : ""} already exists; nothing written`,
    ),
    raiseIf(
      `(SELECT COUNT(*) FROM \`Actions\` c WHERE c.\`id\` IN (${copyIds}) AND c.\`origin_action_id\` IS NULL AND NOT EXISTS (SELECT 1 FROM \`Actions\` d WHERE d.\`origin_action_id\` = c.\`id\`)) <> ${existing.length}`,
      "An action that should become a copy is gone, already has an origin, or has copies of its own; nothing written",
    ),
    // The originals are written from what the plan read: a copy edited since would be marked as drifted from the start
    raiseIf(
      `(SELECT COUNT(*) FROM \`Actions\` c WHERE ${copies.map(({ copy, original }) => `(c.\`id\` = ${sqlString(copy.id)} AND c.\`name\` = ${sqlString(original.name)})`).join(" OR ")}) <> ${copies.filter(({ copy }) => !copy.differs).length}
     OR (SELECT COUNT(*) FROM \`ActionFields\` WHERE \`action_id\` IN (${copyIds})) <> ${input.copies.filter(copy => existing.some(pair => pair.copy === copy.id)).reduce((sum, copy) => sum + copy.fields.length, 0)}`,
      "The actions' names or fields changed since this file was generated; generate it again",
    ),
  ];

  const statements: string[] = [
    `INSERT INTO \`Orgs\` (\`id\`, \`name\`, \`domain\`, \`geo_area_code\`) VALUES (${org}, ${sqlString(input.org.name)}, ${sqlString(input.org.domain)}, NULL);`,
  ];
  if (input.placement === OriginalsPlacement.DraftRoadmap) {
    statements.push(
      `INSERT INTO \`AccessControls\` (\`id\`, \`created_at\`, \`updated_at\`, \`org_id\`, \`sharing\`) VALUES (${sqlString(plan.accessControlId)}, ${now}, ${now}, ${org}, 'ORG');`,
      `INSERT INTO \`Roadmaps\` (\`id\`, \`created_at\`, \`updated_at\`, \`name\`, \`description\`, \`type\`, \`actor\`, \`geo_area_code\`, \`hidden\`, \`author_id\`, \`access_control_id\`) VALUES (${sqlString(plan.roadmapId)}, ${now}, ${now}, ${sqlString(input.roadmap.name)}, ${sqlString(richText(input.roadmap.description))}, 'OTHER', ${sqlString(input.roadmap.actor)}, NULL, 0, NULL, ${sqlString(plan.accessControlId)});`,
      `INSERT INTO \`RoadmapIterations\` (\`id\`, \`created_at\`, \`updated_at\`, \`author_id\`, \`description\`, \`roadmap_id\`, \`version\`, \`status\`, \`published_at\`) VALUES (${sqlString(plan.iterationId)}, ${now}, ${now}, NULL, ${sqlString(richText(input.roadmap.iterationDescription))}, ${sqlString(plan.roadmapId)}, 1, 'DRAFT', NULL);`,
    );
  }
  const iteration = input.placement === OriginalsPlacement.DraftRoadmap ? sqlString(plan.iterationId) : "NULL";
  for (const original of plan.originals) {
    statements.push(`INSERT INTO \`Actions\` (\`id\`, \`created_at\`, \`updated_at\`, \`org_id\`, \`name\`, \`indicator_parameter\`, \`start_year\`, \`end_year\`, \`roadmap_iteration_id\`, \`origin_action_id\`) VALUES (${sqlString(original.id)}, ${now}, ${now}, ${org}, ${sqlString(original.name)}, ${sqlString(original.indicator_parameter)}, ${sqlInt(original.start_year)}, ${sqlInt(original.end_year)}, ${iteration}, NULL);`);
    if (original.fields.length > 0) statements.push(`INSERT INTO \`ActionFields\` (\`id\`, \`action_id\`, \`header\`, \`value\`, \`type\`, \`order\`) VALUES ${original.fields.map(field => `(${sqlString(field.id)}, ${sqlString(original.id)}, ${sqlString(field.header)}, ${sqlString(field.value)}, ${sqlString(field.type)}, ${field.order})`).join(", ")};`);
  }
  statements.push(`UPDATE \`Actions\` c SET c.\`origin_action_id\` = ${originOf(existing)} WHERE c.\`id\` IN (${copyIds}) AND c.\`origin_action_id\` IS NULL;`);
  // Actions of the further imports, where they exist and are free to link (no origin yet, no copies of their own)
  if (candidates.length > 0) statements.push(`UPDATE \`Actions\` c LEFT JOIN \`Actions\` d ON d.\`origin_action_id\` = c.\`id\` SET c.\`origin_action_id\` = ${originOf(candidates)} WHERE c.\`id\` IN (${list(candidates.map(pair => pair.copy))}) AND c.\`origin_action_id\` IS NULL AND d.\`id\` IS NULL;`);

  return { guards, statements, ...storedChecks(counts(plan, true)) };
}

/**
 * Takes the links off and deletes the originals, the roadmap and the org. Refuses when the
 * org has since got members or content of its own, an original has got an effect, or
 * some other action has been made a copy of an original: that is no longer the plan's to delete.
 */
export function originalsToUndoSql(plan: OriginalsPlan): PlanSql {
  const org = sqlString(plan.orgId);
  const originalIds = list(plan.originals.map(original => original.id));
  const { existing, candidates } = pairs(plan);
  const known = list([...existing, ...candidates].map(pair => pair.copy));
  const guards = [
    raiseIf(
      `EXISTS (SELECT 1 FROM \`OrgMemberships\` WHERE \`org_id\` = ${org}) OR EXISTS (SELECT 1 FROM \`Groups\` WHERE \`org_id\` = ${org}) OR EXISTS (SELECT 1 FROM \`AccessControls\` WHERE \`org_id\` = ${org} AND \`id\` <> ${sqlString(plan.accessControlId)}) OR EXISTS (SELECT 1 FROM \`Actions\` WHERE \`org_id\` = ${org} AND \`id\` NOT IN (${originalIds})) OR EXISTS (SELECT 1 FROM \`DataSeries\` WHERE \`org_id\` = ${org}) OR EXISTS (SELECT 1 FROM \`Recipes\` WHERE \`org_id\` = ${org})`,
      `${plan.input.org.name} has members or content the plan did not create; deleting the org would delete them. Remove it by hand`,
    ),
    raiseIf(
      `EXISTS (SELECT 1 FROM \`Goals\` WHERE \`roadmap_iteration_id\` = ${sqlString(plan.iterationId)}) OR EXISTS (SELECT 1 FROM \`RoadmapIterations\` WHERE \`roadmap_id\` = ${sqlString(plan.roadmapId)} AND \`id\` <> ${sqlString(plan.iterationId)}) OR EXISTS (SELECT 1 FROM \`Effects\` WHERE \`action_id\` IN (${originalIds})) OR EXISTS (SELECT 1 FROM \`Actions\` WHERE \`origin_action_id\` IN (${originalIds}) AND \`id\` NOT IN (${known}))`,
      "The originals have effects, copies or a roadmap content the plan did not create; remove them by hand",
    ),
  ];
  const statements = [
    `UPDATE \`Actions\` SET \`origin_action_id\` = NULL WHERE \`origin_action_id\` IN (${originalIds});`,
    `DELETE FROM \`ActionFields\` WHERE \`action_id\` IN (${originalIds});`,
    `DELETE FROM \`Actions\` WHERE \`id\` IN (${originalIds});`,
    `DELETE FROM \`RoadmapIterations\` WHERE \`id\` = ${sqlString(plan.iterationId)};`,
    `DELETE FROM \`Roadmaps\` WHERE \`id\` = ${sqlString(plan.roadmapId)};`,
    `DELETE FROM \`AccessControls\` WHERE \`id\` = ${sqlString(plan.accessControlId)};`,
    `DELETE FROM \`Orgs\` WHERE \`id\` = ${org};`,
  ];
  return { guards, statements, ...storedChecks(counts(plan, false)) };
}

/** What the plan creates and who will see it, in Swedish, for the people reviewing it. */
export function originalsToReport(plan: OriginalsPlan, heading: string[]): string {
  const { input } = plan;
  const copies = plan.originals.flatMap(original => original.copies);
  const perOrg = new Map<string, number>();
  for (const copy of copies) perOrg.set(copy.orgName, (perOrg.get(copy.orgName) ?? 0) + 1);
  const lines: string[] = [`# Original för workshopens åtgärder: ${input.org.name}`, "", ...heading, ""];
  lines.push(`- Organisation som skapas: "${input.org.name}" (${plan.orgId})${input.org.domain ? `, e-postdomän ${input.org.domain}: nya konton med en adress där blir medlemmar` : ", utan e-postdomän"}; inga medlemmar, inga ansvariga.`);
  lines.push(input.placement === OriginalsPlacement.DraftRoadmap
    ? `- Originalen läggs i färdplanen "${input.roadmap.name}" (/roadmap/${plan.roadmapId}), version 1 som utkast med delningen Organisation: de syns bara för den som får redigera färdplanen (organisationens ansvariga och superadministratörer).`
    : "- Originalen läggs utan färdplan, i den delade åtgärdsdatabasen: de syns för alla, även utan inloggning, så snart planen är körd, och redigeras av organisationens ansvariga.");
  lines.push(`- Original: ${plan.originals.length}, med ${plan.originals.reduce((sum, original) => sum + original.fields.length, 0)} fält (namn, taggar, beskrivningar och övriga fält som på kopiorna).`);
  lines.push(`- Befintliga åtgärder som får ett ursprung (origin_action_id): ${copies.length} (${[...perOrg].map(([name, count]) => `${name} ${count}`).join(", ")}). Inget annat ändras på dem.`);
  lines.push(`- Kopior vars innehåll skiljer sig från originalet: ${copies.filter(copy => copy.differs).length}.`);
  for (const further of input.furtherCopies) lines.push(`- Åtgärder från ${further.label} med samma nummer pekas också hit om de finns när planen körs; finns de inte gör planen inget med dem.`);
  if (plan.unmatched.length > 0) lines.push(`- Åtgärder utan fältet "${input.numberHeader}", lämnas orörda: ${plan.unmatched.length}.`);
  lines.push("", `| ${input.numberHeader} | Original | Åtgärd | Kopior |`, "|---|---|---|---|");
  for (const original of plan.originals) lines.push(`| ${original.nr} | ${original.id} | ${original.name} | ${original.copies.map(copy => `${copy.orgName}${copy.differs ? " (skiljer sig)" : ""}`).join(", ")} |`);
  if (plan.unmatched.length > 0) lines.push("", "## Utan nummer", "", ...plan.unmatched.map(copy => `- ${copy.orgName}: ${copy.id} "${copy.name}"`));
  return lines.join("\n") + "\n";
}
