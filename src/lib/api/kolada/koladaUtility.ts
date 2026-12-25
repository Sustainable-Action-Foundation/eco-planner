import type { ApiSelectionItem, ApiTableContent, ApiTableListEntry, KoladaCompatTableMetadata } from "../apiTypes";
import type { KoladaArea, KoladaCompatDimensionValue, KoladaDataRow, KoladaGender, KoladaKpi, KoladaKpiSummary } from "./koladaTypes";

/** The selection's variable code for the area; the name Kolada's own paths use for it */
export const KoladaAreaVariable = "municipality";
/** The selection's variable code for gender. Not offered in the selection panel yet; a selection without it gets the total. */
export const KoladaGenderVariable = "gender";
/** The area id of the nation ("Riket") */
export const KoladaNationId = "0000";

// Both end up in a request path, and Kolada answers a malformed path with a 500: check them first.
/** A KPI id: N or U and five digits */
export function isKoladaKpiId(value: unknown): value is string {
  return typeof value === "string" && /^[NU]\d{5}$/.test(value);
}
/** A municipality, region or nation id: four digits. Municipality groups ("G…", averages for benchmarking) are left out on purpose. */
export function isKoladaAreaId(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}$/.test(value);
}
function isKoladaGender(value: unknown): value is KoladaGender {
  return value === "T" || value === "K" || value === "M";
}

/** Drops everything but what the table list, the selection metadata and the unit need (the descriptions are half of the catalogue's 5 MB). */
export function summarizeKoladaKpis(kpis: KoladaKpi[]): KoladaKpiSummary[] {
  return kpis
    .filter(kpi => isKoladaKpiId(kpi?.id) && typeof kpi.title === "string")
    .map(kpi => ({
      id: kpi.id,
      title: kpi.title.trim(),
      municipalityType: kpi.municipality_type === "L" || kpi.municipality_type === "A" ? kpi.municipality_type : "K",
      dividedByGender: kpi.is_divided_by_gender === true,
    }));
}

/**
 * The catalogue as a table list: one KPI is one table. The area levels a KPI is published for
 * stand in as its "variables", so the list's variable filter can narrow it to municipal KPIs.
 */
export function koladaKpisToTableList(kpis: KoladaKpiSummary[]): ApiTableListEntry[] {
  return kpis.map(kpi => ({
    tableId: kpi.id,
    label: `${kpi.title} (${kpi.id})`,
    variableNames: [
      ...(kpi.municipalityType !== "L" ? ["Kommun"] : []),
      ...(kpi.municipalityType !== "K" ? ["Region"] : []),
    ],
    // Kolada only has yearly values
    timeUnit: "Annual" as const,
  }));
}

/**
 * The selection metadata of a KPI, built from its catalogue record and the area list (Kolada
 * has no metadata endpoint). A KPI is a single measure with every year, so the only thing to
 * pick is the area: no metric and no time dimension.
 * @param description Kolada's description of the KPI, which the catalogue record does not carry
 */
export function buildKoladaTableMetadata(kpi: KoladaKpiSummary, areas: KoladaArea[], description?: string | null): KoladaCompatTableMetadata {
  const option = (area: KoladaArea): KoladaCompatDimensionValue => ({ type: "dimensionValue", value: area.id, label: area.title });
  const byTitle = (a: KoladaArea, b: KoladaArea) => a.title.localeCompare(b.title, "sv");

  const nation = areas.filter(area => area.id === KoladaNationId);
  const municipalities = kpi.municipalityType !== "L" ? areas.filter(area => area.type === "K").sort(byTitle) : [];
  const regions = kpi.municipalityType !== "K" ? areas.filter(area => area.type === "L" && area.id !== KoladaNationId).sort(byTitle) : [];

  return {
    tableId: kpi.id,
    metricDimensions: [],
    timeDimensions: [],
    regularDimensions: [{
      type: "dimension",
      id: KoladaAreaVariable,
      name: KoladaAreaVariable,
      label: "Område",
      optional: false,
      options: [...nation, ...municipalities, ...regions].map(option),
    }],
    language: "sv",
    ...(description ? { description } : {}),
    api: "Kolada",
  };
}

/** What a selection asks for: the area, and the gender when one is given (the total otherwise). Null without a valid area or with an unknown gender. */
export function readKoladaSelection(selection: ApiSelectionItem[]): { areaId: string, gender: KoladaGender } | null {
  const areaId = selection.find(item => item.variableCode === KoladaAreaVariable)?.valueCodes[0];
  const gender = selection.find(item => item.variableCode === KoladaGenderVariable)?.valueCodes[0] ?? "T";
  if (!isKoladaAreaId(areaId) || !isKoladaGender(gender)) return null;
  return { areaId, gender };
}

/**
 * The yearly values in Kolada's data rows, oldest first. Years without a value are left out:
 * Kolada reports them as rows with a null value ("Missing", or "Privacy" when suppressed) or not at all.
 */
export function koladaRowsToValues(rows: KoladaDataRow[], gender: KoladaGender = "T"): ApiTableContent["values"] {
  const byPeriod = new Map<number, number>();
  for (const row of rows) {
    if (!Number.isInteger(row?.period) || !Array.isArray(row.values)) continue;
    const entry = row.values.find(entry => entry.gender === gender && !entry.isdeleted);
    if (typeof entry?.value !== "number" || !Number.isFinite(entry.value)) continue;
    if (!byPeriod.has(row.period)) byPeriod.set(row.period, entry.value);
  }
  return [...byPeriod]
    .sort(([a], [b]) => a - b)
    .map(([period, value]) => ({ period: String(period), value: String(value) }));
}
