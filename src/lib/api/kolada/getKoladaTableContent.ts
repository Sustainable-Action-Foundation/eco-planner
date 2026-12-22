// Cache-safe core for fetching + parsing the values of one Kolada KPI for one area. This is
// intentionally NOT a "use server" entry point: the public, guarded action lives in
// ./getKoladaTableContentAction.ts (which the client reaches via getTableContent), while
// cache-scoped callers and scripts call this directly; safe because it does no request-scoped work.
import "server-only";

import type { ApiSelectionItem, ApiTableContent } from "../apiTypes";
import { fetchKoladaPages } from "./koladaFetch";
import type { KoladaFetchOptions } from "./koladaFetch";
import type { KoladaDataRow } from "./koladaTypes";
import { isKoladaKpiId, koladaRowsToValues, readKoladaSelection } from "./koladaUtility";

/**
 * Every year Kolada has a value for, for the KPI (`tableId`) and the area in the selection.
 *
 * Null means the question could not be asked or answered: a malformed KPI or area id, or a
 * failed request (then `onFailure` is called). A KPI Kolada has nothing for (unknown, removed,
 * or not published for that area) is an answer, with no values: Kolada says 200 with an empty
 * list for all of them, so they cannot be told apart.
 */
export default async function getKoladaTableContent(tableId: string, selection: ApiSelectionItem[], options: KoladaFetchOptions = {}): Promise<ApiTableContent | null> {
  const wanted = readKoladaSelection(selection);
  if (!isKoladaKpiId(tableId) || !wanted) {
    console.debug("Kolada table content needs a KPI id and an area id", { tableId, selection });
    return null;
  }

  const rows = await fetchKoladaPages<KoladaDataRow>(`data/kpi/${tableId}/municipality/${wanted.areaId}`, options);
  if (!rows) return null;

  return {
    id: tableId,
    values: koladaRowsToValues(rows, wanted.gender),
    metadata: [{ source: "Kolada" }],
  };
}
