"use server";

import type { KoladaCompatTableMetadata } from "../apiTypes";
import { guardExternalApi } from "../guardExternalApi";
import { getCachedKoladaAreas, getCachedKoladaKpis } from "./koladaCatalogue";
import { buildKoladaTableMetadata, isKoladaKpiId } from "./koladaUtility";

/**
 * What there is to select for a KPI: the area. Built from the cached catalogue and area list,
 * so it costs Kolada nothing; null for a KPI the catalogue does not have (they are removed and
 * renumbered without notice).
 */
export default async function getKoladaTableMetadata(tableId: string): Promise<KoladaCompatTableMetadata | null> {
  await guardExternalApi();
  if (!isKoladaKpiId(tableId)) return null;

  const [{ kpis }, { areas }] = await Promise.all([getCachedKoladaKpis(), getCachedKoladaAreas()]);
  const kpi = kpis?.find(kpi => kpi.id === tableId);
  if (!kpi || !areas) return null;
  return buildKoladaTableMetadata(kpi, areas);
}
