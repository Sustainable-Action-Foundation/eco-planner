import { isStandardObject } from "@/types/typeguards";
import type { ApiSelectionItem, ApiTableContent, ApiTableMetadata, DatasetData, DatasetKeys } from "./apiTypes";

// TODO: Refactor file

/** Waits `ms` milliseconds; the PxWeb fetchers take it as a parameter so tests can run their 429 retries without waiting. */
export type Sleep = (ms: number) => Promise<void>;
export const sleep: Sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Upstream statuses that may pass on retry: rate limiting and server errors */
export function isTransientStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** Longest a 429 retry may wait. Upstream fetches run inside cache fills, so a long wait stalls every request waiting on that entry. */
export const MaxRetryAfterMs = 15_000;

/**
 * How long a 429 asks us to wait before retrying, in ms: the response's Retry-After (default 10 s),
 * or null when it exceeds `MaxRetryAfterMs`. A null means "don't retry now": report the failure so
 * the empty result is cached for minutes and the next request tries again.
 */
export function retryAfterMs(response: Response): number | null {
  const retryAfterSeconds = parseInt(response.headers.get("Retry-After") ?? "", 10);
  const waitMs = (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds : 10) * 1000;
  return waitMs <= MaxRetryAfterMs ? waitMs : null;
}

export function isDataSetKeys(value: unknown): value is DatasetKeys {
  return typeof value === "string" && ExternalDataset.knownDatasetKeys.includes(value as DatasetKeys);
}

/**
 * # **DOCSTRING OUTDATED**
 * 
 * Key-value pairs of of external datasets.
 * @param key The key is the name of the dataset, e.g. "SCB" or "Trafa".
 * @param baseUrl The base URL points to the base of the API, without a trailing slash, e.g. "https://api.scb.se/ov0104/v2beta/api/v2".
 * To fetch any data, an additional path must be appended to the end, for example "/navigation", "/tables" or "/tables/{tableId}/data".
 * @param userFacingUrl User facing URL is the link to the website where the user will be directed when clicking the link declaring where historical data is fetched from.
 * @param supportedLanguages Supported languages is a list of languages that each dataset supports. First language in the list will be used as a fallback if the user's preferred language is not supported.
 * @param api Api is which api the dataset is using.
 * @param fullName Full name is the full name of the dataset as the key will usually be a shorthand for the full name.
 */
export class ExternalDataset {
  // PxWeb-based APIs
  /** An API provided by Swedish SCB, using the PxWeb API v2 */
  static SCB: DatasetData = {
    baseUrl: "https://statistikdatabasen.scb.se/api/v2/",
    userFacingUrl: "https://www.statistikdatabasen.scb.se/",
    supportedLanguages: ["sv", "en"],
    api: "PxWeb",
    fullName: "Statistiska centralbyrån",
    alternateNames: ["scb", "statistics sweden"],
  };
  static scb = this.SCB;

  /** An API provided by Norwegian SSB, using the PxWeb API v2 */
  static SSB: DatasetData = {
    baseUrl: "https://data.ssb.no/api/pxwebapi/v2/",
    userFacingUrl: "https://www.ssb.no/statbank2/",
    supportedLanguages: ["no", "en"],
    api: "PxWeb",
    fullName: "Statistisk sentralbyrå",
    alternateNames: ["statistisk sentralbyrå", "statistics norway"],
  };
  static ssb = this.SSB;

  /** An API provided by Swedish Energimyndigheten, using th PxWeb API v2 */
  static STEM: DatasetData = {
    baseUrl: "https://api.pxexternal2.energimyndigheten.se/",
    userFacingUrl: "https://pxexternal.energimyndigheten.se/pxweb/",
    supportedLanguages: ["sv"/*, "en"*/], // English support is currently (2026-05-22) very spotty from their side, so we won't list it as supported until it's more reliable
    api: "PxWeb",
    fullName: "Energimyndigheten",
    alternateNames: ["energimyndigheten", "swedish energy agency", "statens energimyndighet"],
  };
  static stem = this.STEM;


  // Trafa-based APIs
  /** An API provided by Swedish Trafikanalys, with their own data format */
  static Trafa: DatasetData = {
    baseUrl: "https://api.trafa.se/api/",
    userFacingUrl: "https://www.trafa.se/sidor/statistikportalen/",
    supportedLanguages: ["sv"],
    api: "Trafa",
    fullName: "Trafikanalys",
    alternateNames: ["trafa"],
  };
  static trafa = this.Trafa;


  // Kolada
  /**
   * Municipal and regional key figures (KPIs) from RKA, Rådet för främjande av kommunala analyser, with their own REST API (v3).
   * Their terms: state "Källa: Kolada" for their data as is, and do not name Kolada as the source of anything we have processed ourselves.
   */
  static Kolada: DatasetData = {
    baseUrl: "https://api.kolada.se/v3/",
    userFacingUrl: "https://www.kolada.se/",
    supportedLanguages: ["sv"],
    api: "Kolada",
    fullName: "Kolada",
    alternateNames: ["kolada", "rka", "rådet för främjande av kommunala analyser"],
  };
  static kolada = this.Kolada;


  // Utility methods and properties
  /** A list of dataset keys with "canonical" casing. Should match the main keys of the class and be safe to use everywhere */
  static knownDatasetKeys: DatasetKeys[] = ["SCB", "SSB", "Trafa", "STEM", "Kolada"];

  /**
   * Returns a list of datasets using the specified API(s).
   */
  static getDatasetsByApi(apiName: DatasetData["api"] | (DatasetData["api"])[]): DatasetKeys[] {
    if (typeof apiName === "string") {
      const entries = Object.entries(this)
        .filter(([, value]) => typeof value === "object" && "api" in value && (value as DatasetData).api === apiName)
        .filter(([key]) => this.knownDatasetKeys.includes(key as DatasetKeys));

      return entries.map(([key]) => key as DatasetKeys);
    } else if (Array.isArray(apiName)) {
      const datasets: DatasetKeys[] = [];
      for (const api of apiName) {
        const keys = this.getDatasetsByApi(api);
        if (keys) {
          datasets.push(...keys);
        }
      }
      return datasets.filter((value, index, self) => self.indexOf(value) === index); // Remove duplicates
    } else {
      return [];
    }
  }

  /** Narrows a static member of this class to a dataset entry; the class also carries methods and key lists. */
  static isDatasetData(value: unknown): value is DatasetData {
    return isStandardObject(value) && "baseUrl" in value && "api" in value;
  }

  private static datasetAt(key: string): DatasetData | null {
    const value: unknown = Reflect.get(ExternalDataset, key);
    return ExternalDataset.isDatasetData(value) ? value : null;
  }

  /**
   * Searches for a dataset by any of its alternate names, full name, or key,
   * and returns the dataset data if found.
   */
  static getDatasetByAlternateName(alternateName: string): DatasetData | null {
    if (!alternateName || typeof alternateName !== "string") {
      return null;
    }

    const lowerAlternateName = alternateName.toLowerCase();
    const direct = ExternalDataset.datasetAt(alternateName) ?? ExternalDataset.datasetAt(lowerAlternateName);
    if (direct) {
      return direct;
    }

    const datasetName = Object.entries(ExternalDataset)
      .filter((entry): entry is [string, DatasetData] => ExternalDataset.isDatasetData(entry[1]))
      .find(([key, value]) => [key, value.fullName, ...(value.alternateNames ?? [])].some(alias => alias?.toLowerCase() === lowerAlternateName))?.[0];

    return datasetName ? ExternalDataset.datasetAt(datasetName) : null;
  }
}

export function parsePeriod(period: string): Date {
  period = period.trim().toUpperCase();

  const quarterDividers = ["Q", "K"];
  const monthDividers = ["M"];
  const weekDividers = ["W", "V"];

  // If period is a quarter (kvartal)
  const hasQuarterDivider = quarterDividers.find(divider => period.includes(divider));
  if (hasQuarterDivider) {
    const parts = period.split(hasQuarterDivider);
    return new Date(Date.UTC(
      parseInt(parts[0], 10), // Year
      (parseInt(parts[1], 10) - 1) * 3), // Month (0-indexed, so subtract 1 and multiply by 3 to align to quarters)
    );
  }

  // If period is a month (månad)
  const hasMonthDivider = monthDividers.find(divider => period.includes(divider));
  if (hasMonthDivider) {
    const parts = period.split(hasMonthDivider);
    return new Date(Date.UTC(
      parseInt(parts[0], 10), // Year
      parseInt(parts[1], 10) - 1), // Month (0-indexed, so subtract 1)
    );
  }

  // If period is a week (vecka)
  const hasWeekDivider = weekDividers.find(divider => period.includes(divider));
  if (hasWeekDivider) {
    const parts = period.split(hasWeekDivider);

    const year = parseInt(parts[0], 10);
    const week = parseInt(parts[1], 10);

    // The first week of the year always contains the 4th of January
    // This allows us to calculate an offset between the first day of the year and the first day of the first week
    const dayOffset = new Date(Date.UTC(year, 0, 4)).getUTCDay() + 3;

    // If Jan 1 is a Sunday, we'll see this returning 1 + 7 - 10 = -2 for week 1, meaning that the first week starts Dec 29 previous year
    // If Jan 1 is a Monday, we'll see this returning 1 + 7 - 4 = 4 for week 1, meaning that the first week starts Jan 4
    const date = new Date(Date.UTC(year, 0, 1));
    date.setUTCDate(1 + (week) * 7 - dayOffset);
    return date;
  }

  const yearPattern = /^\d{4}$/;
  if (yearPattern.test(period.trim())) {
    return new Date(Date.UTC(parseInt(period.trim(), 10), 0));
  }

  throw new Error(`Unrecognized period format: ${period}`);
}

/**
 * The year a period string is written for, which is what its reading is filed under. For weeks this is
 * the ISO week-year: week 1 can start in the previous December, so the calendar year of its Monday
 * (`parsePeriod(period).getUTCFullYear()`) would file it under the wrong year.
 */
export function periodYear(period: string): number {
  parsePeriod(period); // Rejects unrecognized formats
  return parseInt(period.trim(), 10);
}

/** 
 * Since there can be multiple readings a year, this picks the first reading for each year, no more.
 */
export function filterToInitialYearlyRecords(periodValuePairs: ApiTableContent["values"]): ApiTableContent["values"] {
  const filteredValues: ApiTableContent["values"] = [];
  const seenYears: Set<number> = new Set();

  for (const entry of periodValuePairs) {
    const year = periodYear(entry.period);

    if (!seenYears.has(year)) {
      seenYears.add(year);
      filteredValues.push(entry);
    }
  }

  return filteredValues;
}

/**
 * A utility function to parse a FormData object into an array of ApiSelectionItem objects,
 * made to be shared by all query building components.
 * @param formData A `FormData` object to parse into `ApiSelectionItem[]` format
 * @param ignoreKeys Additional keys from the `FormData` object to ignore when parsing. The keys "externalDataset" and "externalTableId" are always ignored.
 * @param mainPxWebTimeVariableKey The key of the main PxWeb time variable, if any. If provided, the value for this key will be wrapped in a `FROM()` function in order to also include all subsequent values in the dimension.
 */
export function formQueryHelper(formData: FormData, tableMetadata: ApiTableMetadata | null, mainPxWebTimeVariableKey?: string | null): ApiSelectionItem[] {
  if (!tableMetadata) return [];

  const selection: ApiSelectionItem[] = [];

  const keysToSelect = new Set<string>();
  tableMetadata.metricDimensions.forEach(dimension => keysToSelect.add(dimension.id));
  tableMetadata.timeDimensions.forEach(dimension => keysToSelect.add(dimension.id));
  tableMetadata.regularDimensions.forEach(dimension => keysToSelect.add(dimension.id));
  tableMetadata.hierarchies?.forEach(hierarchy => hierarchy.children.forEach(child => keysToSelect.add(child.id)));

  for (const key of keysToSelect) {
    if (formData.has(key)) {
      const value = formData.get(key);
      if (typeof value === "string" && value.trim() !== "") {
        if (mainPxWebTimeVariableKey && key === mainPxWebTimeVariableKey && tableMetadata.api === "PxWeb") {
          // If the key is the main PxWeb time variable, we need to wrap the value in a FROM() function, but only for PxWeb datasets
          selection.push({ variableCode: key, valueCodes: [`FROM(${value})`] });
        } else {
          selection.push({ variableCode: key, valueCodes: [value] });
        }
      }
    }
  }

  return selection;
}