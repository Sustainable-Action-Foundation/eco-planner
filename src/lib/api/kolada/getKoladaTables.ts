"use server";

import type { ApiTableListEntry } from "../apiTypes";
import { guardExternalApi } from "../guardExternalApi";
import { getCachedKoladaKpis } from "./koladaCatalogue";
import { koladaKpisToTableList } from "./koladaUtility";

/** Kolada's KPIs as a table list, from the cached catalogue. Guarded like the other statistics proxies. */
export default async function getKoladaTables(): Promise<ApiTableListEntry[] | null> {
  await guardExternalApi();
  const { kpis } = await getCachedKoladaKpis();
  return kpis ? koladaKpisToTableList(kpis) : null;
}
