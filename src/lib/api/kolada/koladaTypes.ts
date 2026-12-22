import type { ApiMetadataDimensionBase, ApiSelectOptionBase } from "../apiTypes";

// Kolada (RKA) API v3, https://api.kolada.se/v3/docs. A KPI ("nyckeltal") is one number per
// area, year and gender; there are no dimensions to describe, so a KPI is one "table" here.

/** Every list endpoint answers with a page. `count` is the number of items on this page, not the total: follow `next_url`. */
export type KoladaPage<T> = {
  values: T[];
  next_url: string | null;
  previous_url: string | null;
  count: number;
}

/** Which areas a KPI is published for: K municipalities (and usually the nation), L regions and the nation, A all levels */
export type KoladaMunicipalityType = "K" | "L" | "A";

/** A KPI as `/kpi` returns it; only the fields we read are listed */
export type KoladaKpi = {
  /** "N" or "U" followed by five digits */
  id: string;
  /** Ends with the unit, when there is one; the API has no unit field */
  title: string;
  description?: string | null;
  is_divided_by_gender: boolean;
  municipality_type: KoladaMunicipalityType;
}

/** What we keep of a KPI: enough for the table list, the selection metadata and the unit */
export type KoladaKpiSummary = {
  id: string;
  title: string;
  municipalityType: KoladaMunicipalityType;
  dividedByGender: boolean;
}

/** An area as `/municipality` returns it: 290 municipalities (K), 21 regions and the nation "0000" (both L) */
export type KoladaArea = {
  /** Municipality: SCB's four-digit code. Region: "00" + SCB's county code. Nation: "0000" */
  id: string;
  title: string;
  type: "K" | "L";
}

export type KoladaGender = "T" | "K" | "M";

/** One KPI, area and year as the `/data` endpoints return it */
export type KoladaDataRow = {
  kpi: string;
  municipality: string;
  period: number;
  values: {
    /** T is the total, and the only entry for KPIs that are not divided by gender */
    gender: KoladaGender;
    /** The number of units behind the value */
    count: number;
    /** "" for a value; "Missing" and "Privacy" (suppressed) come with a null value */
    status: string;
    value: number | null;
    isdeleted?: boolean;
  }[];
}

// Compatibility types, compare to the types in trafaTypes.ts and pxWebApiV2Types.ts

export type KoladaCompatMetricDimension = Omit<ApiMetadataDimensionBase, "type"> & {
  type: "metric";
}

export type KoladaCompatTimeDimension = Omit<ApiMetadataDimensionBase, "type"> & {
  type: "time";
}

export type KoladaCompatRegularDimension = Omit<ApiMetadataDimensionBase, "type" | "options"> & {
  type: "dimension";
  optional: boolean;
  options: KoladaCompatDimensionValue[];
}

export type KoladaCompatDimensionValue = Omit<ApiSelectOptionBase, "type"> & {
  type: "dimensionValue";
}
