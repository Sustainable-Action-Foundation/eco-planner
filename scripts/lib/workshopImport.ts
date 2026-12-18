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
import { notIn, raiseIf, sameIgnoringCase, storedChecks } from "./planSql";
import type { PlanSql, StoredCount } from "./planSql";
import { SQL_UTC_NOW, sqlBoolean, sqlNumber, sqlString } from "./sqlLiterals";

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
  /** The user the new roadmap and its version are attributed to, if anyone (authorship gives no access of its own) */
  authorId?: string | null;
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
  /** Not in the database yet: created by the same transaction as the import (a scaled copy, see `GoalCopies`) */
  planned?: boolean;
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
  /** Further tags of the row, from the optional column "Taggar" */
  tags: string[];
  /** Further fields of the row, from the optional columns named "Fält: <rubrik>"; empty cells give no field */
  fields: { header: string, value: string }[];
  /** False when the optional column "Effekt" says "nej": the row's goals are then only written as proposals */
  effects: boolean;
  /**
   * From the optional column "Ursprung-id": an action outside this import that the row's
   * action is a copy of. The link is made only if that action exists when the SQL runs.
   */
  originId: string | null;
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
/** Optional columns: more tags ("|" between them), whether the goals become effects, an origin outside the import, and one free field per column. */
export const tagsHeader = "Taggar";
export const effectsHeader = "Effekt";
export const originHeader = "Ursprung-id";
export const fieldPrefix = "Fält:";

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
  const tagsColumn = header.findIndex(cell => cell.trim() === tagsHeader);
  const effectsColumn = header.findIndex(cell => cell.trim() === effectsHeader);
  const originColumn = header.findIndex(cell => cell.trim() === originHeader);
  const fieldColumns = header.flatMap((cell, index) => cell.trim().startsWith(fieldPrefix) ? [{ index, header: cell.trim().slice(fieldPrefix.length).trim() }] : []);
  const list = (cell: string | undefined) => [...new Set((cell ?? "").split("|").map(item => item.trim()).filter(Boolean))];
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
      elements: list(cells[elementColumn]),
      tags: list(cells[tagsColumn]),
      fields: fieldColumns.flatMap(({ index, header }) => (cells[index] ?? "").trim() ? [{ header, value: cells[index].trim() }] : []),
      effects: (cells[effectsColumn] ?? "").trim().toLowerCase() !== "nej",
      originId: (cells[originColumn] ?? "").trim() || null,
      // "ja" and an empty cell both mean include
      include: value("include").toLowerCase() !== "nej",
    };
  });
}

/**
 * A goal selection file: the ids in its column "Mål-id", one goal per row, leaving out
 * rows with "nej" in "Ta med" (or "Ta med?") when the file has that column. Other
 * columns are for the people reviewing the selection.
 */
export function parseGoalSelection(text: string): string[] {
  const [header, ...lines] = parseDelimited(text);
  const idColumn = header.findIndex(cell => reviewHeaders.goalIds.some(name => name === cell.trim()));
  if (idColumn < 0) throw new Error(`The goal selection lacks the column "${reviewHeaders.goalIds[0]}"`);
  const includeColumn = header.findIndex(cell => reviewHeaders.include.some(name => name === cell.trim()));
  const ids = lines
    .filter(cells => (cells[includeColumn] ?? "").trim().toLowerCase() !== "nej")
    .map(cells => (cells[idColumn] ?? "").trim())
    .filter(Boolean);
  const repeated = ids.find((id, index) => ids.indexOf(id) !== index);
  if (repeated) throw new Error(`The goal ${repeated} is in the goal selection twice`);
  return ids;
}

/**
 * The goal export: PostgreSQL's COPY text format with a header row, as
 * `COPY (<query>) TO STDOUT WITH (FORMAT text, HEADER)` writes it (the query is in the
 * header of scripts/prisma/import-workshop-actions.ts). Tab separated, `\N` for NULL,
 * backslash escapes, `t` and `f` for booleans.
 */
export function parseGoalCatalogue(text: string): CatalogueGoal[] {
  const escapes: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
  const unescape = (value: string) => value.replace(/\\(.)/g, (_, char: string) => escapes[char] ?? char);
  // A tab or a line break inside a value is written as an escape, so every raw one is a separator
  const [header, ...lines] = stripBom(text).split(/\r?\n/).filter(Boolean).map(line => line.split("\t"));
  const column = (name: string) => {
    const index = header.indexOf(name);
    if (index < 0) throw new Error(`The goal export lacks the column "${name}"`);
    return index;
  };
  const at = { id: column("goal_id"), name: column("name"), indicator: column("indicator_parameter"), roadmapId: column("roadmap_id"), roadmapName: column("roadmap_name"), version: column("version"), status: column("status"), hidden: column("hidden") };
  return lines.map((cells, index) => {
    // An export in another format (another client, another database) must not read as "no goal is hidden"
    if (cells[at.hidden] !== "t" && cells[at.hidden] !== "f") throw new Error(`The goal export's row ${index + 1} has "${cells[at.hidden]}" as hidden, not t or f: it is not PostgreSQL COPY output`);
    return {
      id: cells[at.id],
      name: cells[at.name] === "\\N" ? null : unescape(cells[at.name]),
      indicatorParameter: unescape(cells[at.indicator]),
      roadmapId: cells[at.roadmapId],
      roadmapName: unescape(cells[at.roadmapName]),
      version: Number(cells[at.version]),
      status: cells[at.status],
      hidden: cells[at.hidden] === "t",
    };
  });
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
  /** An action outside the plan to point at as origin, if it exists when the SQL runs (the row's "Ursprung-id") */
  externalOriginId: string | null;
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
  /** Create the version PUBLISHED instead of DRAFT: everyone the roadmap's sharing reaches then sees it at once */
  published?: boolean;
  /** The new roadmaps' sharing (default ORG: the org's members). PUBLIC with `published` shows everything to anyone, signed in or not */
  sharing?: WorkshopSharing;
};

export const WorkshopSharing = {
  Org: "ORG",
  Public: "PUBLIC",
} as const;
export type WorkshopSharing = (typeof WorkshopSharing)[keyof typeof WorkshopSharing];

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

/** The id the import gives a row's action in an org: what another plan can point at, before or after the import has run. */
export function workshopActionId(workshopKey: string, orgKey: string, nr: string): string {
  return stableId(workshopKey, orgKey, "action", nr);
}

/** The ids the plan gives an org's roadmap, before there is a plan: what a goal copy made for the same transaction is put into. */
export function workshopRoadmapIds(workshop: Workshop, org: WorkshopOrg): { accessControlId: string, roadmapId: string, iterationId: string } {
  return {
    accessControlId: stableId(workshop.key, org.key, "access-control"),
    roadmapId: stableId(workshop.key, org.key, "roadmap"),
    iterationId: stableId(workshop.key, org.key, "iteration"),
  };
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
  // One origin per action: a row pointing outside the import cannot also point at another org of it, nor serve several orgs at once
  if (included.some(row => row.originId) && (options.originOrgKey || orgs.length > 1)) throw new Error(`"${originHeader}" names one origin per row, so it needs a single org and no --origin`);

  const actionId = (org: WorkshopOrg, row: ReviewRow) => workshopActionId(workshop.key, org.key, row.nr);
  const originOrg = orgs.find(org => org.key === options.originOrgKey) ?? null;

  const orgPlans = orgs.map((org): OrgPlan => ({
    org,
    ...workshopRoadmapIds(workshop, org),
    roadmapName: workshop.roadmapName(org),
    actions: included.map(row => {
      const id = actionId(org, row);
      const effects: CatalogueGoal[] = [];
      const proposed: CatalogueGoal[] = [];
      for (const goal of row.goalIds.map(goalId => goalsById.get(goalId)!)) {
        const target = !row.effects ? null : options.link === GoalLink.Direct ? goal : options.link === GoalLink.Own ? ownGoal(goal, org, catalogue) : null;
        if (target === "ambiguous") warnings.push(`${row.nr} (${org.name}): flera mål med indikatorn ${goal.indicatorParameter} i organisationens färdplan, ingen effekt skapad`);
        if (target && target !== "ambiguous" && !effects.includes(target)) effects.push(target);
        else if (!target || target === "ambiguous") proposed.push(goal);
      }
      const values: Omit<PlannedField, "id" | "order">[] = [
        { header: "TAG", value: workshop.tag, type: "SHORT" },
        ...(row.comment ? [{ header: "DESCRIPTION", value: row.comment, type: "PARAGRAPH" as const }] : []),
        { header: fieldHeaders.area, value: row.area, type: "SHORT" },
        // A row from another source than a workshop has no workshop goal; the fields after it then move up one
        ...(row.workshopGoal ? [{ header: fieldHeaders.workshopGoal, value: row.workshopGoal, type: "SHORT" as const }] : []),
        ...proposed.map(goal => ({ header: fieldHeaders.proposedGoal, value: `${readableIndicator(goal)} (${goal.roadmapName})`, type: "SHORT" as const })),
        { header: fieldHeaders.nr, value: row.nr, type: "SHORT" },
        // Last, so the other fields keep the ids they had before the elements were added
        ...row.elements.map(element => ({ header: "TAG", value: element, type: "SHORT" as const })),
        ...row.tags.map(tag => ({ header: "TAG", value: tag, type: "SHORT" as const })),
        ...row.fields.map(field => ({ ...field, type: "SHORT" as const })),
      ];
      return {
        id,
        nr: row.nr,
        name: row.action,
        indicatorParameter: [row.area, row.workshopGoal].filter(Boolean).join("\\") || row.action,
        originActionId: originOrg && originOrg !== org ? actionId(originOrg, row) : null,
        externalOriginId: row.originId,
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
      [`${key}_roadmaps`, `SELECT COUNT(*) FROM "Roadmaps" r JOIN "RoadmapIterations" i ON i."roadmap_id" = r."id" JOIN "AccessControls" ac ON ac."id" = r."access_control_id" WHERE r."id" = ${sqlString(orgPlan.roadmapId)} AND i."id" = ${sqlString(orgPlan.iterationId)} AND ac."org_id" = ${sqlString(orgPlan.org.id)}`, present ? 1 : 0],
      [`${key}_grants`, `SELECT COUNT(*) FROM "AccessGrants" WHERE "access_control_id" = ${sqlString(orgPlan.accessControlId)}`, present && orgPlan.org.editorGroup ? 1 : 0],
      [`${key}_actions`, `SELECT COUNT(*) FROM "Actions" WHERE "id" IN (${actionIds})`, present ? orgPlan.actions.length : 0],
      [`${key}_fields`, `SELECT COUNT(*) FROM "ActionFields" WHERE "action_id" IN (${actionIds})`, present ? orgPlan.actions.reduce((sum, action) => sum + action.fields.length, 0) : 0],
      [`${key}_effects`, `SELECT COUNT(*) FROM "Effects" WHERE "action_id" IN (${actionIds})`, present ? orgPlan.actions.reduce((sum, action) => sum + action.effects.length, 0) : 0],
    ];
  });
}

/** `CASE c.id WHEN <action> THEN <origin> … END` over the actions that name an origin outside the plan. */
function externalOriginOf(actions: PlannedAction[]): string {
  return `CASE c."id" ${actions.map(action => `WHEN ${sqlString(action.id)} THEN ${sqlString(action.externalOriginId)}`).join(" ")} END`;
}

/**
 * Goals made for the import and stored by its transaction, per org key: scaled copies
 * of the goals the actions are matched to, put into the org's new roadmap so the
 * effects have goals of the org's own to land on (see scripts/lib/areaCopy.ts).
 * In the catalogue they are the goals marked `planned`.
 */
export type GoalCopies = Map<string, {
  goalIds: string[];
  guards: string[];
  /** Run after the version exists and before the effects */
  statements: string[];
  stored: StoredCount[];
  /** Deletes exactly what `statements` stored */
  undo: string[];
}>;

/** The inserts, guarded so that a second run (or a database that differs from the export) stops before anything is written. */
export function planToSql(plan: WorkshopPlan, copies: GoalCopies = new Map()): PlanSql {
  const guards: string[] = [];
  const statements: string[] = [];
  const originChecks: StoredCount[] = [];
  const now = SQL_UTC_NOW;
  for (const orgPlan of plan.orgs) {
    const { org } = orgPlan;
    const actionIds = list(orgPlan.actions.map(action => action.id));
    // Goals the same transaction creates cannot be asked for beforehand
    const goalIds = [...new Set(orgPlan.actions.flatMap(action => action.effects.filter(goal => !goal.planned).map(goal => goal.id)))];
    const author = sqlString(org.authorId ?? null);
    if (org.authorId) guards.push(raiseIf(`(SELECT COUNT(*) FROM "Users" WHERE "id" = ${author}) <> 1`, `The author of ${org.name}'s roadmap was not found`));
    guards.push(...copies.get(org.key)?.guards ?? []);
    // The name is there to tell that the id is the org meant, which a change of case does not put in doubt
    guards.push(raiseIf(`(SELECT COUNT(*) FROM "Orgs" WHERE "id" = ${sqlString(org.id)} AND ${sameIgnoringCase('"name"', org.name)}) <> 1`, `The org ${org.name} was not found under the expected id`));
    guards.push(raiseIf(
      `EXISTS (SELECT 1 FROM "Roadmaps" WHERE "id" = ${sqlString(orgPlan.roadmapId)}) OR EXISTS (SELECT 1 FROM "AccessControls" WHERE "id" = ${sqlString(orgPlan.accessControlId)}) OR EXISTS (SELECT 1 FROM "Actions" WHERE "id" IN (${actionIds}))`,
      `The plan is already applied for ${org.name}; run the undo file first`,
    ));
    if (org.editorGroup) guards.push(raiseIf(`(SELECT COUNT(*) FROM "Groups" WHERE "org_id" = ${sqlString(org.id)} AND "name" = ${sqlString(org.editorGroup)}) <> 1`, `The group ${org.editorGroup} was not found in ${org.name}`));
    if (goalIds.length > 0) guards.push(raiseIf(`(SELECT COUNT(*) FROM "Goals" WHERE "id" IN (${list(goalIds)})) <> ${goalIds.length}`, `A goal the plan links ${org.name}'s actions to is missing`));

    statements.push(`INSERT INTO "AccessControls" ("id", "created_at", "updated_at", "org_id", "sharing") VALUES (${sqlString(orgPlan.accessControlId)}, ${now}, ${now}, ${sqlString(org.id)}, ${sqlString(plan.options.sharing ?? WorkshopSharing.Org)});`);
    if (org.editorGroup) statements.push(`INSERT INTO "AccessGrants" ("access_control_id", "group_id", "org_id", "access_level") SELECT ${sqlString(orgPlan.accessControlId)}, "id", "org_id", 'RW'::"AccessLevel" FROM "Groups" WHERE "org_id" = ${sqlString(org.id)} AND "name" = ${sqlString(org.editorGroup)};`);
    statements.push(`INSERT INTO "Roadmaps" ("id", "created_at", "updated_at", "name", "description", "type", "actor", "geo_area_code", "hidden", "author_id", "access_control_id") VALUES (${sqlString(orgPlan.roadmapId)}, ${now}, ${now}, ${sqlString(orgPlan.roadmapName)}, ${sqlString(richText(plan.workshop.roadmapDescription))}, 'MUNICIPAL', ${sqlString(org.actor)}, ${sqlString(org.geoAreaCode)}, ${sqlBoolean(plan.options.hidden)}, ${author}, ${sqlString(orgPlan.accessControlId)});`);
    statements.push(`INSERT INTO "RoadmapIterations" ("id", "created_at", "updated_at", "author_id", "description", "roadmap_id", "version", "status", "published_at") VALUES (${sqlString(orgPlan.iterationId)}, ${now}, ${now}, ${author}, ${sqlString(richText(plan.workshop.iterationDescription))}, ${sqlString(orgPlan.roadmapId)}, 1, ${plan.options.published ? `'PUBLISHED', ${now}` : "'DRAFT', NULL"});`);
    statements.push(...copies.get(org.key)?.statements ?? []);
    for (const action of orgPlan.actions) {
      statements.push(`INSERT INTO "Actions" ("id", "created_at", "updated_at", "org_id", "name", "indicator_parameter", "roadmap_iteration_id", "origin_action_id") VALUES (${sqlString(action.id)}, ${now}, ${now}, ${sqlString(org.id)}, ${sqlString(action.name)}, ${sqlString(action.indicatorParameter)}, ${sqlString(orgPlan.iterationId)}, ${sqlString(action.originActionId)});`);
      statements.push(`INSERT INTO "ActionFields" ("id", "action_id", "header", "value", "type", "order") VALUES ${action.fields.map(field => `(${sqlString(field.id)}, ${sqlString(action.id)}, ${sqlString(field.header)}, ${sqlString(field.value)}, ${sqlString(field.type)}, ${sqlNumber(field.order)})`).join(", ")};`);
      // An effect without a data series: the link alone, numbers are added in the app
      for (const goal of action.effects) statements.push(`INSERT INTO "Effects" ("created_at", "updated_at", "impact_type", "action_id", "goal_id", "data_series_id") VALUES (${now}, ${now}, 'ABSOLUTE', ${sqlString(action.id)}, ${sqlString(goal.id)}, NULL);`);
    }
    // Origins outside the plan: linked where the original is there (and is no copy itself, origins being one level deep), left alone where it is not
    const external = orgPlan.actions.filter(action => action.externalOriginId);
    if (external.length > 0) {
      statements.push(`UPDATE "Actions" c SET "origin_action_id" = o."id" FROM "Actions" o WHERE o."id" = ${externalOriginOf(external)} AND c."id" IN (${list(external.map(action => action.id))}) AND o."origin_action_id" IS NULL;`);
      originChecks.push([`${org.key}_origins_present_but_unlinked`, `SELECT COUNT(*) FROM "Actions" c JOIN "Actions" o ON o."id" = ${externalOriginOf(external)} WHERE c."id" IN (${list(external.map(action => action.id))}) AND o."origin_action_id" IS NULL AND (c."origin_action_id" IS NULL OR c."origin_action_id" <> o."id")`, 0]);
    }
  }
  return { guards, statements, ...storedChecks([...counts(plan, true), ...originChecks, ...[...copies.values()].flatMap(copy => copy.stored)]) };
}

/**
 * Deletes exactly what the plan created, by id. Refuses when someone has since put
 * goals or other actions into one of the roadmaps, or given an imported effect numbers:
 * that is no longer the import's to delete.
 */
export function planToUndoSql(plan: WorkshopPlan, copies: GoalCopies = new Map()): PlanSql {
  const guards: string[] = [];
  const statements: string[] = [];
  for (const orgPlan of plan.orgs) {
    const actions = orgPlan.actions.map(action => action.id);
    const actionIds = list(actions);
    const iteration = sqlString(orgPlan.iterationId);
    // An import without goal copies has none to except: every goal in the version is then someone else's
    const copied = copies.get(orgPlan.org.key)?.goalIds ?? [];
    guards.push(raiseIf(
      `EXISTS (SELECT 1 FROM "Goals" WHERE "roadmap_iteration_id" = ${iteration} AND ${notIn('"id"', copied)}) OR EXISTS (SELECT 1 FROM "Effects" WHERE "goal_id" IN (${list(copied)}) AND ${notIn('"action_id"', actions)}) OR EXISTS (SELECT 1 FROM "Actions" WHERE "roadmap_iteration_id" = ${iteration} AND ${notIn('"id"', actions)}) OR EXISTS (SELECT 1 FROM "RoadmapIterations" WHERE "roadmap_id" = ${sqlString(orgPlan.roadmapId)} AND "id" <> ${iteration}) OR EXISTS (SELECT 1 FROM "Effects" WHERE "action_id" IN (${actionIds}) AND "data_series_id" IS NOT NULL)`,
      `${orgPlan.roadmapName} holds content the import did not create; remove it by hand`,
    ));
  }
  // Copies before their origins, whichever order the orgs were created in
  for (const orgPlan of [...plan.orgs].reverse()) {
    const actionIds = list(orgPlan.actions.map(action => action.id));
    statements.push(`DELETE FROM "Effects" WHERE "action_id" IN (${actionIds});`);
    statements.push(`DELETE FROM "ActionFields" WHERE "action_id" IN (${actionIds});`);
    statements.push(`DELETE FROM "Actions" WHERE "id" IN (${actionIds});`);
    statements.push(...copies.get(orgPlan.org.key)?.undo ?? []);
    statements.push(`DELETE FROM "RoadmapIterations" WHERE "id" = ${sqlString(orgPlan.iterationId)};`);
    statements.push(`DELETE FROM "Roadmaps" WHERE "id" = ${sqlString(orgPlan.roadmapId)};`);
    statements.push(`DELETE FROM "AccessGrants" WHERE "access_control_id" = ${sqlString(orgPlan.accessControlId)};`);
    statements.push(`DELETE FROM "AccessControls" WHERE "id" = ${sqlString(orgPlan.accessControlId)};`);
  }
  const goalsLeft = plan.orgs.filter(orgPlan => copies.has(orgPlan.org.key)).map((orgPlan): StoredCount => [`${orgPlan.org.key}_goals`, `SELECT COUNT(*) FROM "Goals" WHERE "id" IN (${list(copies.get(orgPlan.org.key)!.goalIds)})`, 0]);
  return { guards, statements, ...storedChecks([...counts(plan, false), ...goalsLeft]) };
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
  const sharing = plan.options.sharing ?? WorkshopSharing.Org;
  const hiddenText = plan.options.hidden ? " och dolda i listningar" : "";
  if (!plan.options.published) lines.push(`- Färdplanerna skapas som utkast (version 1, DRAFT)${hiddenText}; inget syns för andra än de som får redigera förrän någon publicerar.`);
  else if (sharing === WorkshopSharing.Public) lines.push(`- Färdplanerna skapas publicerade (version 1, PUBLISHED) med delningen Publik${hiddenText}: färdplan, målbanor, åtgärder, effekter och taggar syns för alla, även utan inloggning, så snart planen är körd.`);
  else lines.push(`- Färdplanerna skapas publicerade (version 1, PUBLISHED) med delningen Organisation${hiddenText}: allt syns för organisationens medlemmar så snart planen är körd, inte för andra.`);
  const ownHeaders = Object.values(fieldHeaders).filter(header => plan.orgs.some(orgPlan => orgPlan.actions.some(action => action.fields.some(field => field.header === header))));
  lines.push(`- Varje åtgärd får taggen "${plan.workshop.tag}" och, där raden har ett värde, fälten ${ownHeaders.map(header => `"${header}"`).join(", ")}; kommentaren blir åtgärdens beskrivning.`);
  const extraTags = new Map<string, number>();
  for (const action of plan.orgs[0]?.actions ?? []) for (const field of action.fields.slice(1)) if (field.header === "TAG") extraTags.set(field.value, (extraTags.get(field.value) ?? 0) + 1);
  if (extraTags.size > 0) lines.push(`- Ytterligare taggar ur granskningsfilen, per organisation: ${[...extraTags].map(([tag, count]) => `"${tag}" (${count})`).join(", ")}.`);
  const extraFields = [...new Set(plan.orgs[0]?.actions.flatMap(action => action.fields.filter(field => field.header !== "TAG" && field.header !== "DESCRIPTION" && !(Object.values(fieldHeaders) as string[]).includes(field.header)).map(field => field.header)) ?? [])];
  if (extraFields.length > 0) lines.push(`- Ytterligare fält ur granskningsfilen: ${extraFields.map(header => `"${header}"`).join(", ")}.`);
  if (plan.orgs.some(orgPlan => orgPlan.actions.some(action => action.effects.some(goal => goal.planned)))) lines.push("- Effekterna landar på skalade kopior av de matchade nationella målbanorna, som skapas i samma färdplan av samma körning.");
  if (plan.options.originOrgKey) lines.push(`- Övriga organisationers åtgärder pekar på ${plan.options.originOrgKey} som ursprung (origin_action_id).`);
  const withExternalOrigin = plan.orgs.reduce((sum, orgPlan) => sum + orgPlan.actions.filter(action => action.externalOriginId).length, 0);
  if (withExternalOrigin > 0) lines.push(`- ${withExternalOrigin} åtgärder per organisation namnger ett ursprung utanför importen (kolumnen "${originHeader}"): länken (origin_action_id) sätts om ursprunget finns när planen körs, annars lämnas åtgärden utan ursprung.`);
  lines.push("");
  for (const orgPlan of plan.orgs) {
    const effects = orgPlan.actions.flatMap(action => action.effects.map(goal => ({ action, goal })));
    const withProposal = orgPlan.actions.filter(action => action.proposed.length > 0 && action.effects.length === 0).length;
    const without = orgPlan.actions.filter(action => action.proposed.length === 0 && action.effects.length === 0).length;
    lines.push(`## ${orgPlan.org.name}`, "");
    lines.push(`- Färdplan: "${orgPlan.roadmapName}", /roadmap/${orgPlan.roadmapId}${orgPlan.org.editorGroup ? `; gruppen "${orgPlan.org.editorGroup}" får redigera` : "; organisationens ansvariga får redigera"}${orgPlan.org.authorId ? `; författare: användare ${orgPlan.org.authorId}` : ""}`);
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
      for (const { action, goal } of effects) lines.push(`| ${action.nr} | ${action.name} | ${readableIndicator(goal)} | ${goal.roadmapName} (v${goal.version}, ${goal.status}${goal.hidden ? ", dold" : ""}${goal.planned ? ", skapas av importen" : ""}) | ${goal.id} |`);
      lines.push("");
    }
  }
  lines.push("## Rader som inte importeras", "");
  lines.push(...(plan.skipped.length > 0 ? plan.skipped.map(row => `- ${row.nr}: ${row.reason}`) : ["Inga."]), "");
  if (plan.warnings.length > 0) lines.push("## Varningar", "", ...plan.warnings.map(warning => `- ${warning}`), "");
  return lines.join("\n");
}
