/**
 * Plans the import of a workshop's action list (a reviewed CSV) as one roadmap per
 * org, entirely from files: the review CSV and an export of the target database's
 * goals. Nothing here talks to a database; the plan becomes a SQL file with guards
 * (scripts/lib/planSql.ts), a matching undo file and a report for a human.
 *
 * What the data model gives (see the script's header for the reasoning):
 * - the marker is an ordinary TAG field, which /actions already filters on; a row's
 *   Transition Elements are further TAG fields, so the actions can be filtered by element
 * - the actions sit under a roadmap of their own in a DRAFT version, so nothing is
 *   visible to anyone but its editors until someone publishes it
 * - an action hangs on a goal through an Effect, which may lack a data series
 */
import { createHash } from "node:crypto";
import { raiseIf, sqlString, storedChecks } from "./planSql";
import type { PlanSql, StoredCount } from "./planSql";

/** How a reviewed goal id becomes an Effect. */
export const GoalLink = {
  /** Only onto the org's own goal with the same indicator, in the roadmaps listed for the org */
  Own: "OWN",
  /** Onto the reviewed goal itself, whoever owns it: the action's name then shows on that goal's page */
  Direct: "DIRECT",
  /** No effects; the proposed goal is only written as a field */
  None: "NONE",
} as const;
export type GoalLink = (typeof GoalLink)[keyof typeof GoalLink];

export type WorkshopOrg = {
  /** Short handle for flags and ids; never changes once a plan has been applied */
  key: string;
  id: string;
  name: string;
  /** Display label of the roadmap's target */
  actor: string;
  geoAreaCode: string;
  /** A group of the org that gets RW on the new roadmap, for orgs whose members would otherwise not see a draft */
  editorGroup: string | null;
  /** Roadmaps of the org whose goals actions may hang on */
  goalRoadmapIds: string[];
};

export type Workshop = {
  /** Namespace of every generated id: the same workshop always yields the same ids */
  key: string;
  tag: string;
  roadmapName: (org: WorkshopOrg) => string;
  roadmapDescription: string;
  iterationDescription: string;
};

/** A goal of the target database, from the export. */
export type CatalogueGoal = {
  id: string;
  name: string | null;
  indicatorParameter: string;
  roadmapId: string;
  roadmapName: string;
  version: number;
  status: string;
  hidden: boolean;
};

export type ReviewRow = {
  nr: string;
  area: string;
  action: string;
  comment: string;
  workshopGoal: string;
  goalIds: string[];
  /** Transition Elements the row was matched to; each becomes a tag of its own */
  elements: string[];
  include: boolean;
};

/** Columns are found by header, wherever they stand; columns not named here are ignored. */
export const reviewHeaders = {
  nr: ["Nr"],
  area: ["Område"],
  action: ["Åtgärd"],
  comment: ["Kommentar från workshopen"],
  workshopGoal: ["Målbana enligt workshopen"],
  goalIds: ["Mål-id"],
  include: ["Ta med", "Ta med?"],
} as const;
/** Present only in files that have been matched against the Transition Element Framework. */
export const elementHeader = "Transition Element";

/** Excel and the like put a byte order mark first. */
const stripBom = (text: string) => text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;

/** RFC 4180 with a detected delimiter (Swedish Excel writes semicolons) and an optional BOM. */
export function parseDelimited(text: string): string[][] {
  const input = stripBom(text);
  const firstLine = input.slice(0, input.search(/\r?\n|$/));
  const delimiter = [";", "\t", ","].find(candidate => firstLine.includes(candidate)) ?? ";";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (quoted) {
      if (char === '"' && input[i + 1] === '"') { cell += '"'; i++; }
      else if (char === '"') quoted = false;
      else cell += char;
    }
    else if (char === '"' && cell === "") quoted = true;
    else if (char === delimiter) { row.push(cell); cell = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && input[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      rows.push(row); row = [];
    }
    else cell += char;
  }
  if (cell !== "" || row.length > 0) { row.push(cell); rows.push(row); }
  return rows.filter(cells => cells.some(value => value.trim() !== ""));
}

/** The review file's rows, in file order. Throws on a missing column or a repeated Nr. */
export function parseReview(text: string): ReviewRow[] {
  const [header, ...lines] = parseDelimited(text);
  const column = (names: readonly string[]) => {
    const index = header.findIndex(cell => names.includes(cell.trim()));
    if (index < 0) throw new Error(`The review file lacks the column "${names[0]}"`);
    return index;
  };
  const columns = Object.fromEntries(Object.entries(reviewHeaders).map(([key, names]) => [key, column(names)])) as Record<keyof typeof reviewHeaders, number>;
  const elementColumn = header.findIndex(cell => cell.trim() === elementHeader);
  const seen = new Set<string>();
  return lines.map(cells => {
    const value = (key: keyof typeof reviewHeaders) => (cells[columns[key]] ?? "").trim();
    const nr = value("nr");
    if (!nr || seen.has(nr)) throw new Error(`Missing or repeated Nr "${nr}" in the review file`);
    seen.add(nr);
    return {
      nr,
      area: value("area"),
      action: value("action"),
      comment: value("comment"),
      workshopGoal: value("workshopGoal"),
      goalIds: value("goalIds").split(/[\s,]+/).filter(Boolean),
      elements: [...new Set((cells[elementColumn] ?? "").split("|").map(element => element.trim()).filter(Boolean))],
      // "ja" and an empty cell both mean include
      include: value("include").toLowerCase() !== "nej",
    };
  });
}

/** The goal export: tab separated with a header row, as the mariadb client writes it in batch mode (NULL, escaped backslashes). */
export function parseGoalCatalogue(text: string): CatalogueGoal[] {
  const unescape = (value: string) => value.replace(/\\([\\tn0])/g, (_, char: string) => char === "t" ? "\t" : char === "n" ? "\n" : char === "0" ? "\0" : "\\");
  const [header, ...lines] = stripBom(text).split(/\r?\n/).filter(Boolean).map(line => line.split("\t"));
  const column = (name: string) => {
    const index = header.indexOf(name);
    if (index < 0) throw new Error(`The goal export lacks the column "${name}"`);
    return index;
  };
  const at = { id: column("goal_id"), name: column("name"), indicator: column("indicator_parameter"), roadmapId: column("roadmap_id"), roadmapName: column("roadmap_name"), version: column("version"), status: column("status"), hidden: column("hidden") };
  return lines.map(cells => ({
    id: cells[at.id],
    name: cells[at.name] === "NULL" ? null : unescape(cells[at.name]),
    indicatorParameter: unescape(cells[at.indicator]),
    roadmapId: cells[at.roadmapId],
    roadmapName: unescape(cells[at.roadmapName]),
    version: Number(cells[at.version]),
    status: cells[at.status],
    hidden: cells[at.hidden] === "1",
  }));
}

/** A stable UUID (version 5 layout) for a name inside the workshop's namespace. */
export function stableId(...parts: string[]): string {
  const bytes = createHash("sha1").update(parts.join("\u0000")).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export type PlannedField = { id: string; header: string; value: string; type: "PARAGRAPH" | "SHORT"; order: number };
export type PlannedAction = {
  id: string;
  nr: string;
  name: string;
  indicatorParameter: string;
  originActionId: string | null;
  fields: PlannedField[];
  /** Goals the action gets an effect on */
  effects: CatalogueGoal[];
  /** Reviewed goals that did not become an effect, kept as a field */
  proposed: CatalogueGoal[];
};
export type OrgPlan = {
  org: WorkshopOrg;
  accessControlId: string;
  roadmapId: string;
  roadmapName: string;
  iterationId: string;
  actions: PlannedAction[];
};
export type WorkshopPlan = {
  workshop: Workshop;
  options: PlanOptions;
  orgs: OrgPlan[];
  skipped: { nr: string; reason: string }[];
  warnings: string[];
};
export type PlanOptions = {
  link: GoalLink;
  /** Leave out rows without any reviewed goal */
  onlyMatched: boolean;
  /** Create the roadmaps hidden from listings, on top of their draft status */
  hidden: boolean;
  /** Key of the org whose actions the other orgs' actions point at through origin_action_id */
  originOrgKey: string | null;
};

export const fieldHeaders = {
  area: "Område",
  workshopGoal: "Målbana enligt workshopen",
  proposedGoal: "Föreslagen målbana",
  nr: "Workshop-nr",
} as const;

const NAME_MAX = 191;

/** The goal's indicator path without the LEAP "Key" root, for people. */
export function readableIndicator(goal: CatalogueGoal): string {
  const parts = goal.indicatorParameter.split("\\").filter(Boolean);
  return (parts[0] === "Key" ? parts.slice(1) : parts).join(" › ");
}

/**
 * The org's own goal for a reviewed goal: the goal itself when it already sits in one
 * of the org's roadmaps, else the one goal with the same indicator there (latest version).
 * Several equally named goals are not guessed between.
 */
function ownGoal(goal: CatalogueGoal, org: WorkshopOrg, catalogue: CatalogueGoal[]): CatalogueGoal | "ambiguous" | null {
  if (org.goalRoadmapIds.includes(goal.roadmapId)) return goal;
  for (const roadmapId of org.goalRoadmapIds) {
    const inRoadmap = catalogue.filter(candidate => candidate.roadmapId === roadmapId);
    const latest = Math.max(...inRoadmap.map(candidate => candidate.version));
    const matches = inRoadmap.filter(candidate => candidate.version === latest && candidate.indicatorParameter === goal.indicatorParameter);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return "ambiguous";
  }
  return null;
}

export function planWorkshopImport(rows: ReviewRow[], catalogue: CatalogueGoal[], workshop: Workshop, orgs: WorkshopOrg[], options: PlanOptions): WorkshopPlan {
  const goalsById = new Map(catalogue.map(goal => [goal.id, goal]));
  const skipped: WorkshopPlan["skipped"] = [];
  const warnings: string[] = [];
  const included = rows.filter(row => {
    // Unknown ids are an error even on rows left out, so a typo never passes silently
    for (const id of row.goalIds) if (!goalsById.has(id)) throw new Error(`${row.nr}: the goal id ${id} is not in the goal export`);
    if (!row.action) skipped.push({ nr: row.nr, reason: "ingen åtgärd angiven" });
    else if (!row.include) skipped.push({ nr: row.nr, reason: "Ta med = nej" });
    else if (options.onlyMatched && row.goalIds.length === 0) skipped.push({ nr: row.nr, reason: "ingen målbana (--only-matched)" });
    else if (row.action.length > NAME_MAX) throw new Error(`${row.nr}: the action name is longer than ${NAME_MAX} characters`);
    else return true;
    return false;
  });
  if (options.originOrgKey && !orgs.some(org => org.key === options.originOrgKey)) throw new Error(`Unknown origin org "${options.originOrgKey}"`);

  const actionId = (org: WorkshopOrg, row: ReviewRow) => stableId(workshop.key, org.key, "action", row.nr);
  const originOrg = orgs.find(org => org.key === options.originOrgKey) ?? null;

  const orgPlans = orgs.map((org): OrgPlan => ({
    org,
    accessControlId: stableId(workshop.key, org.key, "access-control"),
    roadmapId: stableId(workshop.key, org.key, "roadmap"),
    roadmapName: workshop.roadmapName(org),
    iterationId: stableId(workshop.key, org.key, "iteration"),
    actions: included.map(row => {
      const id = actionId(org, row);
      const effects: CatalogueGoal[] = [];
      const proposed: CatalogueGoal[] = [];
      for (const goal of row.goalIds.map(goalId => goalsById.get(goalId)!)) {
        const target = options.link === GoalLink.Direct ? goal : options.link === GoalLink.Own ? ownGoal(goal, org, catalogue) : null;
        if (target === "ambiguous") warnings.push(`${row.nr} (${org.name}): flera mål med indikatorn ${goal.indicatorParameter} i organisationens färdplan, ingen effekt skapad`);
        if (target && target !== "ambiguous" && !effects.includes(target)) effects.push(target);
        else if (!target || target === "ambiguous") proposed.push(goal);
      }
      const values: Omit<PlannedField, "id" | "order">[] = [
        { header: "TAG", value: workshop.tag, type: "SHORT" },
        ...(row.comment ? [{ header: "DESCRIPTION", value: row.comment, type: "PARAGRAPH" as const }] : []),
        { header: fieldHeaders.area, value: row.area, type: "SHORT" },
        { header: fieldHeaders.workshopGoal, value: row.workshopGoal, type: "SHORT" },
        ...proposed.map(goal => ({ header: fieldHeaders.proposedGoal, value: `${readableIndicator(goal)} (${goal.roadmapName})`, type: "SHORT" as const })),
        { header: fieldHeaders.nr, value: row.nr, type: "SHORT" },
        // Last, so the other fields keep the ids they had before the elements were added
        ...row.elements.map(element => ({ header: "TAG", value: element, type: "SHORT" as const })),
      ];
      return {
        id,
        nr: row.nr,
        name: row.action,
        indicatorParameter: [row.area, row.workshopGoal].filter(Boolean).join("\\") || row.action,
        originActionId: originOrg && originOrg !== org ? actionId(originOrg, row) : null,
        fields: values.map((field, order) => ({ ...field, id: stableId(workshop.key, org.key, "field", row.nr, String(order)), order })),
        effects,
        proposed,
      };
    }),
  }));
  // Origins are inserted before the actions that point at them
  if (originOrg) orgPlans.sort((a, b) => Number(b.org === originOrg) - Number(a.org === originOrg));
  return { workshop, options, orgs: orgPlans, skipped, warnings };
}

const list = (ids: string[]) => ids.length > 0 ? ids.map(sqlString).join(", ") : "NULL";
/** A ProseMirror document with one paragraph, as the roadmap editor stores descriptions. */
const richText = (text: string) => JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

function counts(plan: WorkshopPlan, present: boolean): StoredCount[] {
  return plan.orgs.flatMap((orgPlan): StoredCount[] => {
    const actionIds = list(orgPlan.actions.map(action => action.id));
    const key = orgPlan.org.key;
    return [
      [`${key}_roadmaps`, `SELECT COUNT(*) FROM \`Roadmaps\` r JOIN \`RoadmapIterations\` i ON i.\`roadmap_id\` = r.\`id\` JOIN \`AccessControls\` ac ON ac.\`id\` = r.\`access_control_id\` WHERE r.\`id\` = ${sqlString(orgPlan.roadmapId)} AND i.\`id\` = ${sqlString(orgPlan.iterationId)} AND ac.\`org_id\` = ${sqlString(orgPlan.org.id)}`, present ? 1 : 0],
      [`${key}_grants`, `SELECT COUNT(*) FROM \`AccessGrants\` WHERE \`access_control_id\` = ${sqlString(orgPlan.accessControlId)}`, present && orgPlan.org.editorGroup ? 1 : 0],
      [`${key}_actions`, `SELECT COUNT(*) FROM \`Actions\` WHERE \`id\` IN (${actionIds})`, present ? orgPlan.actions.length : 0],
      [`${key}_fields`, `SELECT COUNT(*) FROM \`ActionFields\` WHERE \`action_id\` IN (${actionIds})`, present ? orgPlan.actions.reduce((sum, action) => sum + action.fields.length, 0) : 0],
      [`${key}_effects`, `SELECT COUNT(*) FROM \`Effects\` WHERE \`action_id\` IN (${actionIds})`, present ? orgPlan.actions.reduce((sum, action) => sum + action.effects.length, 0) : 0],
    ];
  });
}

/** The inserts, guarded so that a second run (or a database that differs from the export) stops before anything is written. */
export function planToSql(plan: WorkshopPlan): PlanSql {
  const guards: string[] = [];
  const statements: string[] = [];
  const now = "UTC_TIMESTAMP(3)";
  for (const orgPlan of plan.orgs) {
    const { org } = orgPlan;
    const actionIds = list(orgPlan.actions.map(action => action.id));
    const goalIds = [...new Set(orgPlan.actions.flatMap(action => action.effects.map(goal => goal.id)))];
    guards.push(raiseIf(`(SELECT COUNT(*) FROM \`Orgs\` WHERE \`id\` = ${sqlString(org.id)} AND \`name\` = ${sqlString(org.name)}) <> 1`, `The org ${org.name} was not found under the expected id`));
    guards.push(raiseIf(
      `EXISTS (SELECT 1 FROM \`Roadmaps\` WHERE \`id\` = ${sqlString(orgPlan.roadmapId)}) OR EXISTS (SELECT 1 FROM \`AccessControls\` WHERE \`id\` = ${sqlString(orgPlan.accessControlId)}) OR EXISTS (SELECT 1 FROM \`Actions\` WHERE \`id\` IN (${actionIds}))`,
      `The plan is already applied for ${org.name}; run the undo file first`,
    ));
    if (org.editorGroup) guards.push(raiseIf(`(SELECT COUNT(*) FROM \`Groups\` WHERE \`org_id\` = ${sqlString(org.id)} AND \`name\` = ${sqlString(org.editorGroup)}) <> 1`, `The group ${org.editorGroup} was not found in ${org.name}`));
    if (goalIds.length > 0) guards.push(raiseIf(`(SELECT COUNT(*) FROM \`Goals\` WHERE \`id\` IN (${list(goalIds)})) <> ${goalIds.length}`, `A goal the plan links ${org.name}'s actions to is missing`));

    statements.push(`INSERT INTO \`AccessControls\` (\`id\`, \`created_at\`, \`updated_at\`, \`org_id\`, \`sharing\`) VALUES (${sqlString(orgPlan.accessControlId)}, ${now}, ${now}, ${sqlString(org.id)}, 'ORG');`);
    if (org.editorGroup) statements.push(`INSERT INTO \`AccessGrants\` (\`access_control_id\`, \`group_id\`, \`org_id\`, \`access_level\`) SELECT ${sqlString(orgPlan.accessControlId)}, \`id\`, \`org_id\`, 'RW' FROM \`Groups\` WHERE \`org_id\` = ${sqlString(org.id)} AND \`name\` = ${sqlString(org.editorGroup)};`);
    statements.push(`INSERT INTO \`Roadmaps\` (\`id\`, \`created_at\`, \`updated_at\`, \`name\`, \`description\`, \`type\`, \`actor\`, \`geo_area_code\`, \`hidden\`, \`access_control_id\`) VALUES (${sqlString(orgPlan.roadmapId)}, ${now}, ${now}, ${sqlString(orgPlan.roadmapName)}, ${sqlString(richText(plan.workshop.roadmapDescription))}, 'MUNICIPAL', ${sqlString(org.actor)}, ${sqlString(org.geoAreaCode)}, ${plan.options.hidden ? 1 : 0}, ${sqlString(orgPlan.accessControlId)});`);
    statements.push(`INSERT INTO \`RoadmapIterations\` (\`id\`, \`created_at\`, \`updated_at\`, \`description\`, \`roadmap_id\`, \`version\`, \`status\`) VALUES (${sqlString(orgPlan.iterationId)}, ${now}, ${now}, ${sqlString(richText(plan.workshop.iterationDescription))}, ${sqlString(orgPlan.roadmapId)}, 1, 'DRAFT');`);
    for (const action of orgPlan.actions) {
      statements.push(`INSERT INTO \`Actions\` (\`id\`, \`created_at\`, \`updated_at\`, \`org_id\`, \`name\`, \`indicator_parameter\`, \`roadmap_iteration_id\`, \`origin_action_id\`) VALUES (${sqlString(action.id)}, ${now}, ${now}, ${sqlString(org.id)}, ${sqlString(action.name)}, ${sqlString(action.indicatorParameter)}, ${sqlString(orgPlan.iterationId)}, ${sqlString(action.originActionId)});`);
      statements.push(`INSERT INTO \`ActionFields\` (\`id\`, \`action_id\`, \`header\`, \`value\`, \`type\`, \`order\`) VALUES ${action.fields.map(field => `(${sqlString(field.id)}, ${sqlString(action.id)}, ${sqlString(field.header)}, ${sqlString(field.value)}, ${sqlString(field.type)}, ${field.order})`).join(", ")};`);
      // An effect without a data series: the link alone, numbers are added in the app
      for (const goal of action.effects) statements.push(`INSERT INTO \`Effects\` (\`created_at\`, \`updated_at\`, \`impact_type\`, \`action_id\`, \`goal_id\`, \`data_series_id\`) VALUES (${now}, ${now}, 'ABSOLUTE', ${sqlString(action.id)}, ${sqlString(goal.id)}, NULL);`);
    }
  }
  return { guards, statements, ...storedChecks(counts(plan, true)) };
}

/**
 * Deletes exactly what the plan created, by id. Refuses when someone has since put
 * goals or other actions into one of the roadmaps, or given an imported effect numbers:
 * that is no longer the import's to delete.
 */
export function planToUndoSql(plan: WorkshopPlan): PlanSql {
  const guards: string[] = [];
  const statements: string[] = [];
  for (const orgPlan of plan.orgs) {
    const actionIds = list(orgPlan.actions.map(action => action.id));
    const iteration = sqlString(orgPlan.iterationId);
    guards.push(raiseIf(
      `EXISTS (SELECT 1 FROM \`Goals\` WHERE \`roadmap_iteration_id\` = ${iteration}) OR EXISTS (SELECT 1 FROM \`Actions\` WHERE \`roadmap_iteration_id\` = ${iteration} AND \`id\` NOT IN (${actionIds})) OR EXISTS (SELECT 1 FROM \`RoadmapIterations\` WHERE \`roadmap_id\` = ${sqlString(orgPlan.roadmapId)} AND \`id\` <> ${iteration}) OR EXISTS (SELECT 1 FROM \`Effects\` WHERE \`action_id\` IN (${actionIds}) AND \`data_series_id\` IS NOT NULL)`,
      `${orgPlan.roadmapName} holds content the import did not create; remove it by hand`,
    ));
  }
  // Copies before their origins, whichever order the orgs were created in
  for (const orgPlan of [...plan.orgs].reverse()) {
    const actionIds = list(orgPlan.actions.map(action => action.id));
    statements.push(`DELETE FROM \`Effects\` WHERE \`action_id\` IN (${actionIds});`);
    statements.push(`DELETE FROM \`ActionFields\` WHERE \`action_id\` IN (${actionIds});`);
    statements.push(`DELETE FROM \`Actions\` WHERE \`id\` IN (${actionIds});`);
    statements.push(`DELETE FROM \`RoadmapIterations\` WHERE \`id\` = ${sqlString(orgPlan.iterationId)};`);
    statements.push(`DELETE FROM \`Roadmaps\` WHERE \`id\` = ${sqlString(orgPlan.roadmapId)};`);
    statements.push(`DELETE FROM \`AccessGrants\` WHERE \`access_control_id\` = ${sqlString(orgPlan.accessControlId)};`);
    statements.push(`DELETE FROM \`AccessControls\` WHERE \`id\` = ${sqlString(orgPlan.accessControlId)};`);
  }
  return { guards, statements, ...storedChecks(counts(plan, false)) };
}

/** What the plan creates, in Swedish, for the people reviewing it. */
export function planToReport(plan: WorkshopPlan, heading: string[]): string {
  const lines: string[] = [`# Importplan: ${plan.workshop.tag}`, "", ...heading, ""];
  const linkText: Record<GoalLink, string> = {
    [GoalLink.Own]: "effekt (utan siffror) bara på organisationens eget mål med samma indikator",
    [GoalLink.Direct]: "effekt (utan siffror) direkt på det granskade målet",
    [GoalLink.None]: "inga effekter, föreslagen målbana skrivs bara som fält",
  };
  lines.push(`- Koppling till målbana: ${linkText[plan.options.link]}`);
  lines.push(`- Färdplanerna skapas som utkast (version 1, DRAFT)${plan.options.hidden ? " och dolda i listningar" : ""}; inget syns för andra än de som får redigera förrän någon publicerar.`);
  lines.push(`- Varje åtgärd får taggen "${plan.workshop.tag}" och fälten ${Object.values(fieldHeaders).map(header => `"${header}"`).join(", ")}; workshopens kommentar blir åtgärdens beskrivning.`);
  const elementTags = plan.orgs[0]?.actions.flatMap(action => action.fields.slice(1).filter(field => field.header === "TAG").map(field => field.value)) ?? [];
  if (elementTags.length > 0) lines.push(`- Åtgärder med ett Transition Element i granskningsfilen får det som ytterligare en tagg: ${elementTags.length} taggar per organisation, ${new Set(elementTags).size} olika element.`);
  if (plan.options.originOrgKey) lines.push(`- Övriga organisationers åtgärder pekar på ${plan.options.originOrgKey} som ursprung (origin_action_id).`);
  lines.push("");
  for (const orgPlan of plan.orgs) {
    const effects = orgPlan.actions.flatMap(action => action.effects.map(goal => ({ action, goal })));
    const withProposal = orgPlan.actions.filter(action => action.proposed.length > 0 && action.effects.length === 0).length;
    const without = orgPlan.actions.filter(action => action.proposed.length === 0 && action.effects.length === 0).length;
    lines.push(`## ${orgPlan.org.name}`, "");
    lines.push(`- Färdplan: "${orgPlan.roadmapName}", /roadmap/${orgPlan.roadmapId}${orgPlan.org.editorGroup ? `; gruppen "${orgPlan.org.editorGroup}" får redigera` : "; organisationens ansvariga får redigera"}`);
    lines.push(`- Åtgärder: ${orgPlan.actions.length} (fält: ${orgPlan.actions.reduce((sum, action) => sum + action.fields.length, 0)})`);
    lines.push(`- Effekter: ${effects.length}, på ${new Set(effects.map(effect => effect.goal.id)).size} mål; åtgärder med effekt: ${orgPlan.actions.filter(action => action.effects.length > 0).length}`);
    lines.push(`- Åtgärder med föreslagen målbana som bara blir fält: ${withProposal}; åtgärder utan målbana: ${without}`, "");
    const byArea = new Map<string, number>();
    for (const action of orgPlan.actions) byArea.set(action.indicatorParameter, (byArea.get(action.indicatorParameter) ?? 0) + 1);
    lines.push("| Område och målbana enligt workshopen | Åtgärder |", "|---|---|");
    for (const [path, count] of byArea) lines.push(`| ${path.replace("\\", " › ")} | ${count} |`);
    lines.push("");
    if (effects.length > 0) {
      lines.push("| Nr | Åtgärd | Effekt på mål | Färdplan | Mål-id |", "|---|---|---|---|---|");
      for (const { action, goal } of effects) lines.push(`| ${action.nr} | ${action.name} | ${readableIndicator(goal)} | ${goal.roadmapName} (v${goal.version}, ${goal.status}${goal.hidden ? ", dold" : ""}) | ${goal.id} |`);
      lines.push("");
    }
  }
  lines.push("## Rader som inte importeras", "");
  lines.push(...(plan.skipped.length > 0 ? plan.skipped.map(row => `- ${row.nr}: ${row.reason}`) : ["Inga."]), "");
  if (plan.warnings.length > 0) lines.push("## Varningar", "", ...plan.warnings.map(warning => `- ${warning}`), "");
  return lines.join("\n");
}
