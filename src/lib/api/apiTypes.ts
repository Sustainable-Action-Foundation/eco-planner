import type { PxWebCompatMetricDimension, PxWebCompatTimeDimension, PxWebCompatRegularDimension } from "./pxWeb/pxWebApiV2Types";
import type { TrafaCompatHierarchy, TrafaCompatMetricDimension, TrafaCompatRegularDimension, TrafaCompatTimeDimension } from "./trafa/trafaTypes";
import type { KoladaCompatMetricDimension, KoladaCompatRegularDimension, KoladaCompatTimeDimension } from "./kolada/koladaTypes";

/** The external datasets we know how to talk to. */
export type DatasetKeys = "SCB" | "Trafa" | "SSB" | "STEM" | "Kolada";

/**
 * Called by the external API cores when a request failed for a reason that may pass (network
 * error, rate limit, server error), as opposed to the upstream answering that there is no such
 * data. Cached callers use it to cache a failure only briefly.
 */
export type UpstreamFailureReporter = () => void;

/** How to reach a single external dataset; see `ExternalDataset` in `./utility` for the instances. */
export type DatasetData = {
  baseUrl: string,
  userFacingUrl: string,
  supportedLanguages: string[],
  api: "PxWeb" | "Trafa" | "Kolada",
  fullName?: string,
  alternateNames?: string[]
};

export type ApiTableContent = {
  id: string;
  values: {
    period: string;
    value: string;
  }[];
  metadata: {
    label?: string;
    source?: string;
  }[];
  /** What the source says about the unit, when it says anything; see `readReportedUnit` */
  unit?: {
    /** The unit in the source's own words */
    base?: string;
    decimals?: number;
    /** One of our units for the values as fetched, with any scale the source states (tusental, kton, mnkr) */
    suggested?: string;
    /** A scale the source states that no unit of ours carries: the values are not in the bare unit */
    unstatedScale?: string;
  }
}

/** Might require processing before being sent to some external APIs, but works for PxWeb-based APIs as-is */
export type ApiSelectionItem = {
  variableCode: string;
  valueCodes: string[];
}

/**
 * One entry in a dataset's table catalog, as returned by `getTables`.
 * Everything beyond `tableId`/`label` exists to power client-side filtering of the
 * catalog, and is only present when the source's catalog endpoint provides it
 * (PxWeb's `/tables` does; Trafa's `/structure` does not; Kolada's are filled in from its KPI records).
 */
export type ApiTableListEntry = {
  tableId: string;
  label: string;
  /** Names of the table's variables/dimensions, in the catalog's language */
  variableNames?: string[];
  timeUnit?: "Annual" | "Quarterly" | "Monthly" | "Weekly" | "Other";
  /** Possible format examples: "2024" | "2024K2" | "2024M5" | "2025W18" */
  firstPeriod?: string | null;
  /** Possible format examples: "2024" | "2024K2" | "2024M5" | "2025W18" */
  lastPeriod?: string | null;
}

export type TrafaCompatTableMetadata = {
  tableId: string;
  metricDimensions: TrafaCompatMetricDimension[];
  timeDimensions: TrafaCompatTimeDimension[];
  regularDimensions: TrafaCompatRegularDimension[];
  hierarchies: TrafaCompatHierarchy[];
  language: string;
  /** What the source says the table measures, when it says; only Kolada does today */
  description?: string;
  api: "Trafa";
}

export type PxWebCompatTableMetadata = {
  tableId: string;
  metricDimensions: PxWebCompatMetricDimension[];
  timeDimensions: PxWebCompatTimeDimension[];
  // Any PxWeb geo dimensions are bundled together with regular dimensions for now.
  // Consider updating if we see a need for it, as well as proof of their existence :)
  regularDimensions: PxWebCompatRegularDimension[];
  hierarchies?: never;
  language: string;
  /** What the source says the table measures, when it says; only Kolada does today */
  description?: string;
  api: "PxWeb";
}

/**
 * A Kolada table is one KPI: a single measure with every year, so there is no metric and no
 * time dimension to choose from, only the area. The selection UIs must cope with both being empty.
 */
export type KoladaCompatTableMetadata = {
  tableId: string;
  metricDimensions: KoladaCompatMetricDimension[];
  timeDimensions: KoladaCompatTimeDimension[];
  regularDimensions: KoladaCompatRegularDimension[];
  hierarchies?: never;
  language: string;
  /**
   * Kolada's description of the KPI: what is counted, for whom, and its source. A title alone
   * misleads ("Timavlönade, kommun, antal" counts the municipality's own staff, not the area's).
   */
  description?: string;
  api: "Kolada";
}

export type ApiTableMetadata = TrafaCompatTableMetadata | PxWebCompatTableMetadata | KoladaCompatTableMetadata;

export type ApiMetadataDimensionBase = {
  type: "metric" | "time" | "dimension";
  /** The value used to refer to a dimension when querying an API. Not necessarily the `id` property of the dimension in question; both trafa and PxWeb use a name-like property for this. */
  id: string;
  /** `name` is usually an internal, non-localized name used by the external API; if present, prefer using `label` for user-facing text */
  name: string;
  /** usually a localized string used as display name; prefer this for any user-facing text, but fall back to `name` if not present */
  label?: string;
  optional?: boolean | null;
  options: ApiSelectOptionBase[];
}

export type AnyApiMetadataDimension = TrafaCompatMetricDimension | TrafaCompatTimeDimension | TrafaCompatRegularDimension | PxWebCompatMetricDimension | PxWebCompatTimeDimension | PxWebCompatRegularDimension | KoladaCompatMetricDimension | KoladaCompatTimeDimension | KoladaCompatRegularDimension;

export type ApiHierarchyBase = {
  type: "hierarchy";
  id: string;
  name: string;
  label?: string;
  children: ApiMetadataDimensionBase[];
}

export type ApiSelectOptionBase = {
  type: "dimensionValue" | "filter";
  label?: string;
  value: string;
  /** Free-text explanation from the source, when it provides one (e.g. Trafa metric descriptions); often the only place a unit is stated */
  description?: string;
}