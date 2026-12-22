/**
 * Fetching half of the statistics snapshot (see scripts/lib/statisticsSnapshot.ts):
 * one series at a time, straight from SCB, Energimyndigheten and Trafa. Shared by
 * the snapshot refresh (scripts/prisma/refresh-seed-statistics.ts) and the scripts
 * that want current numbers instead of the committed snapshot
 * (scripts/prisma/copy-national-to-area.ts).
 */
import { fetchExternalVariableData } from "@/functions/recipe/extractors";
import { RecipeDataTypes, VectorIndexPickerOptions } from "@/functions/recipe/types/enums";
import getPxWebTableContent from "@/lib/api/pxWeb/getPxWebTableContent";
import getPxWebTableMetadata from "@/lib/api/pxWeb/getPxWebTableMetadata";
import getTrafaTableContent from "@/lib/api/trafa/getTrafaTableContent";
import getKoladaTableContent from "@/lib/api/kolada/getKoladaTableContent";
import { ExternalDataset } from "@/lib/api/utility";
import { buildRegionSelection, CuratedRegionKind, findRegionCodeByLabel } from "@/lib/curatedHistoricalData";
import { UnitFlags } from "@/types/enums";
import type { ApiSelectionItem, ApiTableContent, DatasetKeys } from "@/lib/api/apiTypes";
import type { ExternalVariable } from "@/functions/recipe/types";
import { toSnapshotValues } from "./statisticsSnapshot";
import type { SnapshotRequest, SnapshotSeries } from "./statisticsSnapshot";

/** The unguarded fetchers: no session to rate-limit here, and no cache scope. */
async function getTableContent(tableId: string, dataset: string, selection: ApiSelectionItem[]): Promise<ApiTableContent | null> {
  const api = ExternalDataset.getDatasetByAlternateName(dataset)?.api;
  if (api === "PxWeb") return getPxWebTableContent(tableId, dataset, selection, "sv");
  if (api === "Trafa") return getTrafaTableContent(tableId, selection, "sv");
  if (api === "Kolada") return getKoladaTableContent(tableId, selection);
  return null;
}

/** The request's full selection: curated sources get their region resolved, by table metadata when it is label-prefixed. */
async function resolveSelection(request: SnapshotRequest): Promise<{ dataset: DatasetKeys, tableId: string, selection: ApiSelectionItem[] } | null> {
  if (request.kind === "resolved") return { dataset: request.dataset, tableId: request.tableId, selection: request.selection };
  const { source, area } = request;
  let positional: string | null = null;
  if (source.region.kind === CuratedRegionKind.PxWebLabelPrefix) {
    const metadata = await getPxWebTableMetadata(source.tableId, source.dataset);
    const dimension = metadata?.regularDimensions.find(dimension => dimension.id === (source.region as { variableCode: string }).variableCode);
    positional = dimension ? findRegionCodeByLabel(dimension.options, area.code) : null;
    if (!positional) return null;
  }
  const region = buildRegionSelection(source.region, area, positional);
  if (!region) return null;
  return { dataset: source.dataset, tableId: source.tableId, selection: [...region, ...source.selection] };
}

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * True when the source answered but has no rows for the selection, as opposed to
 * not answering. Trafa answers like this (rather than with zeros) for a fuel a
 * small municipality has no vehicles of, so retrying or reading an older copy
 * would not help.
 */
export function isNoRowsError(err: unknown): boolean {
  return err instanceof Error && /has no values\./.test(err.message);
}

/**
 * The series, fetched live. A few spaced retries on top of the fetchers' own
 * Retry-After handling, since the statistics APIs answer bursts with 429s;
 * "no rows" is an answer and is not retried.
 */
export async function fetchStatistic(request: SnapshotRequest, delays: number[] = [2000, 6000, 15000]): Promise<SnapshotSeries> {
  const resolved = await resolveSelection(request);
  if (!resolved) throw new Error("no region for the area in the table");
  const variable: ExternalVariable = {
    id: "snapshot",
    name: request.key,
    type: RecipeDataTypes.External,
    dataset: resolved.dataset,
    tableId: resolved.tableId,
    selection: resolved.selection,
    pick: VectorIndexPickerOptions.Default,
    unit: UnitFlags.Missing,
  };
  for (let attempt = 0; ; attempt++) {
    try {
      const fetched = await fetchExternalVariableData(variable, [], getTableContent);
      return { ...resolved, values: toSnapshotValues(fetched.dateValues) };
    }
    catch (err) {
      if (attempt >= delays.length || isNoRowsError(err)) throw err;
      await sleep(delays[attempt]);
    }
  }
}
