// The parts of Kolada that are the same for everyone and change rarely, cached on the server:
// the catalogue is 5 MB upstream and has no HTTP caching headers, so it must not be fetched
// per browser or per request. No session work here; the guarded entry points are the actions.
import "server-only";

import { cacheLife, cacheTag } from "next/cache";
import { fetchKoladaAreas, fetchKoladaKpis } from "./koladaFetch";
import type { KoladaArea, KoladaKpiSummary } from "./koladaTypes";

/** Every KPI, slimmed. `failed` marks a failed fetch, cached for minutes instead of days. */
export async function getCachedKoladaKpis(): Promise<{ kpis: KoladaKpiSummary[] | null, failed: boolean }> {
  'use cache: upstream';
  cacheTag('koladaCatalogue');

  let failed = false;
  const kpis = await fetchKoladaKpis({ onFailure: () => { failed = true; } });
  // Exactly one cacheLife per invocation
  if (failed || !kpis) cacheLife("minutes");
  else cacheLife("days");
  return { kpis, failed: failed || !kpis };
}

/** The municipalities, the regions and the nation. `failed` marks a failed fetch, cached for minutes instead of days. */
export async function getCachedKoladaAreas(): Promise<{ areas: KoladaArea[] | null, failed: boolean }> {
  'use cache: upstream';
  cacheTag('koladaCatalogue');

  let failed = false;
  const areas = await fetchKoladaAreas({ onFailure: () => { failed = true; } });
  if (failed || !areas) cacheLife("minutes");
  else cacheLife("days");
  return { areas, failed: failed || !areas };
}
