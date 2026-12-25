// Cache-safe fetching from Kolada: no request-scoped work (no cookies()/session), so cached
// scopes and scripts can call it. The guarded entry points are the actions next to this file.
import "server-only";

import { isStandardObject } from "@/types/typeguards";
import type { UpstreamFailureReporter } from "../apiTypes";
import { ExternalDataset, isTransientStatus, retryAfterMs, sleep } from "../utility";
import type { Sleep } from "../utility";
import type { KoladaArea, KoladaKpi, KoladaKpiSummary, KoladaPage } from "./koladaTypes";
import { isKoladaAreaId, isKoladaKpiId, summarizeKoladaKpis } from "./koladaUtility";

/** The most rows Kolada gives per page; asking for more is a 422 */
const KoladaMaxPageSize = 5000;
/** The catalogue is two pages; anything near this many is a loop */
const MaxPages = 20;
/**
 * How long one request may take. Kolada normally answers in well under a second (the 4 MB
 * catalogue page in up to four), but it has been seen to stall for minutes and then answer 504.
 * These fetches run inside cache fills and guarded actions, which must not hang with it: with
 * one 429 retry (`MaxRetryAfterMs`) the worst case stays under Next's 60 s limit for a fill.
 */
const KoladaRequestTimeoutMs = 15_000;

export type KoladaFetchOptions = {
  /** Called when a request failed for a reason that may pass (network error, timeout, 429 after one retry, 5xx, an answer we cannot read) */
  onFailure?: UpstreamFailureReporter;
  /** How to wait before retrying after a 429; injectable for tests */
  wait?: Sleep;
}

async function fetchKoladaPage<T>(url: URL, { onFailure, wait = sleep }: KoladaFetchOptions): Promise<KoladaPage<T> | null> {
  try {
    const request = () => fetch(url, { method: "GET", headers: { "Accept": "application/json" }, signal: AbortSignal.timeout(KoladaRequestTimeoutMs) });
    let response = await request();
    const waitMs = response.status === 429 ? retryAfterMs(response) : null;
    if (waitMs !== null) {
      // Rate limited: wait out Retry-After (capped) and try once more. Kolada states no limit, but clients of it report 429s.
      console.debug(`Received 429 status from Kolada, retrying in ${waitMs / 1000} seconds...`, { url: url.href });
      await wait(waitMs);
      response = await request();
    }
    if (!response.ok) {
      console.error(`Kolada answered ${response.status}`, { url: url.href });
      if (isTransientStatus(response.status)) onFailure?.();
      return null;
    }
    const body: unknown = await response.json();
    if (!isStandardObject(body) || !("values" in body) || !Array.isArray(body.values)) {
      console.error("Kolada answered with something other than a page of values", { url: url.href });
      onFailure?.();
      return null;
    }
    return body as KoladaPage<T>;
  } catch (error) {
    console.error("Error fetching from the Kolada API", { error, url: url.href });
    onFailure?.();
    return null;
  }
}

/**
 * Every item of a Kolada list endpoint, following `next_url` (a page's `count` is its own size,
 * not the total). Null when any page fails: half a list must not pass for the whole one.
 * @param path Relative to the API base, e.g. "kpi" or "data/kpi/U07414/municipality/2582"
 */
export async function fetchKoladaPages<T>(path: string, options: KoladaFetchOptions = {}): Promise<T[] | null> {
  const base = new URL(ExternalDataset.Kolada.baseUrl);
  let url: URL | null = new URL(`./${path}`, base);
  url.searchParams.set("per_page", String(KoladaMaxPageSize));

  const items: T[] = [];
  for (let page = 0; url; page++) {
    if (page >= MaxPages) {
      console.error(`Kolada list did not end within ${MaxPages} pages`, { path });
      options.onFailure?.();
      return null;
    }
    const body: KoladaPage<T> | null = await fetchKoladaPage<T>(url, options);
    if (!body) return null;
    items.push(...body.values);

    if (!body.next_url) break;
    // The next page is an absolute URL from the answer: only follow it to Kolada itself, and over https
    // (their own redirects have been seen to downgrade to http)
    const next = URL.parse(body.next_url);
    if (next?.hostname !== base.hostname) {
      console.error("Kolada pointed its next page somewhere unexpected", { next: body.next_url });
      options.onFailure?.();
      return null;
    }
    next.protocol = base.protocol;
    url = next;
  }
  return items;
}

/** The whole KPI catalogue (about 5900 KPIs in two pages, 5 MB), cut down to what we keep. Null when it could not be fetched. */
export async function fetchKoladaKpis(options: KoladaFetchOptions = {}): Promise<KoladaKpiSummary[] | null> {
  const kpis = await fetchKoladaPages<KoladaKpi>("kpi", options);
  return kpis ? summarizeKoladaKpis(kpis) : null;
}

/**
 * Kolada's description of one KPI: what is counted, for whom, and where it comes from. Null
 * when the KPI has none, does not exist, or could not be fetched (then `onFailure` is called).
 * The catalogue we keep leaves descriptions out (they are half of its 5 MB), so the one that
 * is wanted is asked for by itself.
 */
export async function fetchKoladaKpiDescription(kpiId: string, options: KoladaFetchOptions = {}): Promise<string | null> {
  if (!isKoladaKpiId(kpiId)) return null;
  const kpis = await fetchKoladaPages<KoladaKpi>(`kpi/${kpiId}`, options);
  const description = kpis?.find(kpi => kpi?.id === kpiId)?.description;
  if (typeof description !== "string") return null;
  // Kolada's texts carry line breaks written out as a backslash and an n, often one at the very end
  const cleaned = description.replace(/\\n/g, "\n").trim();
  return cleaned === "" ? null : cleaned;
}

/** The municipalities, the regions and the nation. Null when they could not be fetched. */
export async function fetchKoladaAreas(options: KoladaFetchOptions = {}): Promise<KoladaArea[] | null> {
  const areas = await fetchKoladaPages<KoladaArea>("municipality", options);
  if (!areas) return null;
  return areas
    .filter(area => isKoladaAreaId(area?.id) && typeof area.title === "string" && (area.type === "K" || area.type === "L"))
    .map(({ id, title, type }) => ({ id, title, type }));
}
