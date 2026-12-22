"use server";

import type { ApiSelectionItem, ApiTableContent } from "../apiTypes";
import { guardExternalApi } from "../guardExternalApi";
import getKoladaTableContent from "./getKoladaTableContent";
import { getCachedKoladaKpis } from "./koladaCatalogue";
import { koladaUnitFromTitle } from "./koladaUnit";

/**
 * Public, guarded entry point for Kolada values. Client code reaches Kolada data through here
 * (via getTableContent), so every request is authenticated and rate-limited before the
 * cache-safe core does the fetching. Adds what only the catalogue knows: the KPI's title and
 * the unit its title ends with, as a suggestion for the unit field.
 */
export default async function getKoladaTableContentAction(tableId: string, selection: ApiSelectionItem[]): Promise<ApiTableContent | null> {
  await guardExternalApi();
  const content = await getKoladaTableContent(tableId, selection);
  if (!content) return null;

  const { kpis } = await getCachedKoladaKpis();
  const kpi = kpis?.find(kpi => kpi.id === tableId);
  if (!kpi) return content;

  const unit = koladaUnitFromTitle(kpi.title);
  return {
    ...content,
    metadata: [{ label: kpi.title, source: "Kolada" }],
    ...(unit ? { unit: { base: unit } } : {}),
  };
}
