"use server";

import type { KoladaCompatTableMetadata } from "../apiTypes";
import { guardExternalApi } from "../guardExternalApi";
import { getCachedKoladaAreas, getCachedKoladaKpiDescription, getCachedKoladaKpis } from "./koladaCatalogue";
import { buildKoladaTableMetadata, isKoladaKpiId } from "./koladaUtility";

/**
 * What there is to select for a KPI: the area, with Kolada's description of the KPI. Built from
 * the cached catalogue and area list; the description is the one request to Kolada, once per
 * KPI and then cached. Null for a KPI the catalogue does not have (they are removed and
 * renumbered without notice); a description that cannot be fetched is left out.
 */
export default async function getKoladaTableMetadata(tableId: string): Promise<KoladaCompatTableMetadata | null> {
  await guardExternalApi();
  if (!isKoladaKpiId(tableId)) return null;

  const [{ kpis }, { areas }, { description }] = await Promise.all([getCachedKoladaKpis(), getCachedKoladaAreas(), getCachedKoladaKpiDescription(tableId)]);
  const kpi = kpis?.find(kpi => kpi.id === tableId);
  if (!kpi || !areas) return null;
  return buildKoladaTableMetadata(kpi, areas, description);
}
