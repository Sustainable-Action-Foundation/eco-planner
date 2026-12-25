// Cache-safe core for fetching + parsing PxWeb table content. This is intentionally
// NOT a "use server" entry point: the public, guarded action lives in
// ./getPxWebTableContentAction.ts (which the client reaches via getTableContent),
// while cache-scoped callers (e.g. scbPopulationQuery's `use cache` block) call this
// directly — safe because it does no request-scoped work (no cookies()/session).
import "server-only";

import type { JSONValue } from "@/types";
import { isStandardObject } from "@/types/typeguards";
import type { ApiTableContent, ApiSelectionItem, UpstreamFailureReporter } from "../apiTypes";
import { ExternalDataset, isTransientStatus, retryAfterMs, sleep } from "../utility";
import type { Sleep } from "../utility";
import { readReportedUnit } from "../reportedUnit";
import getPxWebTableMetadata from "./getPxWebTableMetadata";
import type { PxWebTableContent } from "./pxWebApiV2Types";

/**
 * @param wait How to wait before retrying after a 429; injectable for tests.
 * @param onFailure Called when a request failed transiently (network error, 429 after one retry, 5xx), including the metadata lookup
 */
export default async function getPxWebTableContent(tableId: string, externalDataset: string, selection: ApiSelectionItem[], language?: string, wait: Sleep = sleep, onFailure?: UpstreamFailureReporter) {
  // Get the base URL for the external dataset, defaulting to SCB
  const dataset = ExternalDataset.getDatasetByAlternateName(externalDataset) ?? ExternalDataset.SCB;
  const url = new URL(`./tables/${tableId}/data`, dataset.baseUrl);

  if (!language || !dataset.supportedLanguages.includes(language)) {
    language = dataset.supportedLanguages[0];
  }
  if (language) {
    url.searchParams.append('lang', language);
  }
  // Decide preferred format of the response. Available formats are "json-stat2" (application/json), "json-px" (application/json), "csv" (text/csv), "px" (application/octet-stream), "xlsx" (application/vnd.openxmlformats-officedocument.spreadsheetml.sheet), and "html" (text/html)
  url.searchParams.append('outputFormat', 'json-stat2');

  const payload: { selection: ApiSelectionItem[] } = {
    selection: selection,
  };

  // If no time selection is provided, try to add a default time selection to the payload
  const times = await getPxWebTableMetadata(tableId, externalDataset, undefined, wait, { onFailure }).then(result => result ? result.timeDimensions : undefined);
  if (times && times.length !== 1 && !times.every(time => payload.selection.some(item => item.variableCode === time.id))) {
    console.debug(`Too many time dimensions (${times.length}) to automatically select one to include all periods for; please ensure all time dimensions have defined selections. tableId: ${tableId}; dataset: ${externalDataset}`);
    return null;
  } else if (times?.length === 1 && !payload.selection.some(item => item.variableCode === times[0].id)) {
    // If there is only one time dimension, and it is not already included in the selection, add it to the selection with all available periods
    const timeSelectionItem = {
      variableCode: times[0].id,
      valueCodes: [`from(${times[0].options[0].value})`],
    };
    payload.selection.push(timeSelectionItem);
  }

  let data: JSONValue = null;
  try {
    let response = await fetch(url, {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json' },
    });
    const waitMs = response.status === 429 ? retryAfterMs(response) : null;
    if (waitMs !== null) {
      // Rate limited; wait out the upstream's Retry-After (capped, like getPxWebTableMetadata) and try
      // once more. A Retry-After above the cap falls through as a transient failure instead.
      console.debug(`Received 429 status, retrying in ${waitMs / 1000} seconds...`, { url });
      await wait(waitMs);
      response = await fetch(url, {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (!response.ok) {
      const errorText = await response.text();
      console.error(errorText);
      if (isTransientStatus(response.status)) onFailure?.();
    }

    if (response.ok) {
      const contentType = response.headers.get("Content-Type");

      // Make sure content type is application/json (actually json-stat2, but it's basically just fancy json)
      if (contentType?.includes("application/json")) {
        const responseJson = await response.json() as JSONValue;
        data = responseJson;
      } else {
        throw new Error(`Unsupported content type: ${contentType}`);
      }
    }
  }
  catch (error) {
    console.error("Error fetching table content from PxWeb API", { error });
    onFailure?.();
    return null;
  }

  function pxWebTableContentToApiTableContent(tableContent: PxWebTableContent): ApiTableContent | null {
    const resultTable: ApiTableContent = {
      id: tableId,
      values: [],
      metadata: [{
        label: tableContent.label,
        source: tableContent.source,
      }],
    };

    // What the source says about the unit: the unit of the chosen contents, and its label, which
    // is sometimes the only place a scale is stated ("Antal personer, tusental" with the unit "antal")
    if (tableContent.role.metric?.length === 1) {
      const metricDimensionName = tableContent.role.metric[0];
      const category = tableContent.dimension[metricDimensionName].category;
      const reported = "unit" in category ? category.unit[Object.keys(category.unit)[0]] : undefined;
      const contentsCode = "unit" in category ? Object.keys(category.unit)[0] : Object.keys(category.label ?? {})[0];
      const read = readReportedUnit({ unit: reported?.base, label: contentsCode ? category.label?.[contentsCode] : undefined });
      if (reported || read.unit || read.unstatedScale) {
        resultTable.unit = {
          ...reported,
          ...(read.unit ? { suggested: read.unit } : {}),
          ...(read.unstatedScale ? { unstatedScale: read.unstatedScale } : {}),
        };
      }
    }

    // Ensure the value array is neither empty, nor a flattened multidimensional array (which would indicate that multiple dimensions have more than one value, which we don't support)
    if (!tableContent.value || tableContent.value.length === 0) {
      console.error("No values found in PxWeb table content.");
      return null;
    } else if (tableContent.size.filter(size => size > 1).length > 1) {
      console.debug("Multiple dimensions with more than one value found in PxWeb table content. Please update your selection to only include one option per dimension except the main time dimension.");
      return null;
    }

    // Find the index of the relevant dimension (probably a time dimension, but not necessarily) with more than one value
    const mainDimensionIndex = tableContent.size.findIndex(size => size > 1);
    if (mainDimensionIndex === -1) {
      if (times?.length === 1) {
        console.warn(`No dimension with more than one value found in PxWeb table content. This is supported, but may result in the wrong dimension being used as "main" dimension for reading years.`);
        const keys = Object.keys(tableContent.dimension[times[0].id].category.index ?? tableContent.dimension[times[0].id].category.label ?? {});

        if (keys.length === 0) {
          console.error("No values found in main dimension of PxWeb table content.");
          return null;
        }

        resultTable.values.push({
          // Index is guaranteed to exist if label does not
          period: tableContent.dimension[times[0].id].category.label?.[keys[0]] ?? keys[0],
          // Value should have a length of 1 if no dimension has more than one value, so we can safely access it by index 0
          value: String(tableContent.value[0] ?? ""),
        });
      } else if (selection.some(item => item.valueCodes.some(valueCode => /^FROM\(.+\)$/i.test(valueCode)))) {
        // Try to determine main dimension by extracting the variableCode of any ApiSelectionItem with a valueCode matching the regex /^FROM\(.+\)$/i
        const mainDimensionVariableCode = selection.find(item => item.valueCodes.some(valueCode => /^FROM\(.+\)$/i.test(valueCode)))?.variableCode;
        if (mainDimensionVariableCode && tableContent.id.includes(mainDimensionVariableCode)) {
          const mainDimensionName = mainDimensionVariableCode;
          const keys = Object.keys(tableContent.dimension[mainDimensionName].category.index ?? tableContent.dimension[mainDimensionName].category.label ?? {});

          if (keys.length === 0) {
            console.error("No values found in main dimension of PxWeb table content.");
            return null;
          }

          resultTable.values.push({
            // Index is guaranteed to exist if label does not
            period: tableContent.dimension[mainDimensionName].category.label?.[keys[0]] ?? keys[0],
            // Value should have a length of 1 if no dimension has more than one value, so we can safely access it by index 0
            value: String(tableContent.value[0] ?? ""),
          });
        }
      } else {
        console.error("No dimension with more than one value found in PxWeb table content, and we were unable to automatically determine which dimension to use as the main dimension.");
        return null;
      }
    } else {
      // Get the name of the main dimension (probably a time dimension, but not necessarily)
      const mainDimensionName = tableContent.id[mainDimensionIndex];
      if (!mainDimensionName || !tableContent.dimension[mainDimensionName]) {
        console.error("Main dimension not found in PxWeb table content.", { mainDimensionName, tableContent });
        return null;
      }
      tableContent.value.forEach((value, index) => {
        const keys = Object.keys(tableContent.dimension[mainDimensionName].category.index ?? tableContent.dimension[mainDimensionName].category.label ?? {});
        if (index >= keys.length) {
          console.error("Index out of bounds for main dimension values in PxWeb table content.", { index, keys });
          return null;
        }
        resultTable.values.push({
          // Index is guaranteed to exist if label does not
          period: tableContent.dimension[mainDimensionName].category.label?.[keys[index]] ?? keys[index],
          value: String(value ?? ""),
        });
      });
    }

    return resultTable;
  }

  // Basic-ass type guard
  if (isStandardObject(data) && "value" in data && Array.isArray(data.value) && "dimension" in data && isStandardObject(data.dimension)) {
    return pxWebTableContentToApiTableContent(data as PxWebTableContent);
  } else {
    return null;
  }
}