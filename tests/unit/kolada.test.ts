import { registerHooks } from "node:module";
import { expect, test } from "playwright/test";

import { parseUnit } from "../../src/functions/unit";
import { isMathjsUnit } from "../../src/functions/recipe/vectorAndMaskUtils";
import type { ApiSelectionItem } from "../../src/lib/api/apiTypes";
import type { KoladaArea, KoladaDataRow, KoladaKpi, KoladaKpiSummary } from "../../src/lib/api/kolada/koladaTypes";
import { koladaUnitFromTitle, koladaUnstatedScale } from "../../src/lib/api/kolada/koladaUnit";
import { buildKoladaTableMetadata, isKoladaAreaId, isKoladaKpiId, koladaKpisToTableList, koladaRowsToValues, readKoladaSelection, summarizeKoladaKpis } from "../../src/lib/api/kolada/koladaUtility";

/*
 * The fetching modules import "server-only" (a marker that throws outside Next's
 * bundler). This loader hook swaps it for an inert stub so they can be imported
 * here; they are loaded with import() after the hook is in place. The cached
 * catalogue and the guarded actions are thin wrappers over what is tested here
 * and need Next itself.
 */
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") {
      return { url: "data:text/javascript,", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { fetchKoladaAreas, fetchKoladaKpiDescription, fetchKoladaKpis, fetchKoladaPages } = await import("../../src/lib/api/kolada/koladaFetch");
const getKoladaTableContent = (await import("../../src/lib/api/kolada/getKoladaTableContent")).default;

/*
 * Fetch stubbing, as in px-web.test.ts: every test installs a router on
 * globalThis.fetch for its duration and restores the original afterwards.
 * The modules log loudly on bad responses, so console output is muted too.
 */
type Recorded = { url: URL, method: string, signal: AbortSignal | null };
type Router = (request: Recorded, call: number) => Response | Promise<Response>;

const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" }, ...init });
const page = (values: unknown[], next_url: string | null = null) => json({ values, next_url, previous_url: null, count: values.length });

async function withFetch<T>(router: Router, run: () => Promise<T>): Promise<{ result: T, requests: Recorded[] }> {
  const requests: Recorded[] = [];
  const originalFetch = globalThis.fetch;
  const originalConsole = { error: console.error, debug: console.debug, warn: console.warn };
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const recorded = { url, method: init?.method ?? (input instanceof Request ? input.method : "GET"), signal: init?.signal ?? null };
    requests.push(recorded);
    return router(recorded, requests.length);
  };
  const mute = () => undefined;
  console.error = mute;
  console.debug = mute;
  console.warn = mute;
  try {
    return { result: await run(), requests };
  } finally {
    globalThis.fetch = originalFetch;
    Object.assign(console, originalConsole);
  }
}

/** A sleep that records what it was asked to wait, without waiting */
function fakeSleep() {
  const waits: number[] = [];
  return { waits, sleep: (ms: number) => { waits.push(ms); return Promise.resolve(); } };
}

/** Counts the transient failures a fetcher reports */
function failureCounter() {
  const counter = { count: 0, onFailure: () => { counter.count++; } };
  return counter;
}

// Shapes as answered by api.kolada.se/v3 on 2026-12-13
const wasteShare: KoladaKpi = { id: "U07414", title: "Kommunalt avfall som samlats in för materialåtervinning, inkl. biologisk behandling, andel (%)", description: "… Källa: Avfall Sverige.", is_divided_by_gender: false, municipality_type: "A" };
const nearTransit: KoladaKpi = { id: "N07418", title: "Befolkning i kollektivtrafiknära läge, andel (%)", is_divided_by_gender: true, municipality_type: "A" };
const cyclePaths: KoladaKpi = { id: "U07458", title: "Kommunal cykelväg som snöröjs och halkbekämpas, andel (%) ", is_divided_by_gender: false, municipality_type: "K" };
const regionOnly: KoladaKpi = { id: "N60404", title: "Resor med kollektivtrafik, antal/inv", is_divided_by_gender: false, municipality_type: "L" };

const areas: KoladaArea[] = [
  { id: "0000", title: "Riket", type: "L" },
  { id: "0025", title: "Region Norrbotten", type: "L" },
  { id: "0001", title: "Region Stockholm", type: "L" },
  { id: "2580", title: "Luleå", type: "K" },
  { id: "2582", title: "Boden", type: "K" },
  { id: "1440", title: "Ale", type: "K" },
  { id: "2560", title: "Älvsbyn", type: "K" },
];

const row = (period: number, value: number | null, status = value === null ? "Missing" : ""): KoladaDataRow => ({
  kpi: "U07414", municipality: "2582", period, values: [{ gender: "T", count: value === null ? 0 : 1, status, value, isdeleted: false }],
});

const boden: ApiSelectionItem[] = [{ variableCode: "municipality", valueCodes: ["2582"] }];

test.describe("koladaUnitFromTitle", () => {
  const cases: [string, string | null][] = [
    ["Kommunalt avfall som samlats in för materialåtervinning, inkl. biologisk behandling, andel (%)", "procent"],
    ["Utsläpp till luft av växthusgaser totalt, ton CO2-ekv", "ton CO2e"],
    ["Utsläpp till luft av växthusgaser, transporter, ton CO2e/inv", "ton CO2e/invanare"],
    ["Elproduktion från vindkraft inom det geografiska området, MWh", "MWh"],
    ["Slutanvändning av energi totalt inom det geografiska området, MWh/inv", "MWh/invanare"],
    ["Solcellsanläggningar, installerad effekt (MW)", "MW"],
    ["Insamlat kommunalt avfall totalt, kg/inv", "kg/invanare"],
    ["Cykelväg, total, meter/inv", "m/invanare"],
    ["Elbilsladdpunkter, totalt antal", null], // "totalt antal" is not a unit ending we list
    ["Laddpunkter, antal", "antal"],
    ["Personalkostnader, kr/inv", "kr/invanare"],
    ["Nettokostnad kollektivtrafik, tkr", "tkr"],
    ["Investeringar, mnkr", "mnkr"],
    // A discontinued KPI keeps its unit before the marker
    ["Genomsnittlig körsträcka med personbil, MWh/inv (-2024)", "MWh/invanare"],
    ["Fossiloberoende personbilar, andel (%) (- 2023)", "procent"],
    // Endings that would need the values rescaled, or that are no unit of ours
    ["Genomsnittlig körsträcka med personbil, mil/inv", null],
    ["Elbilar, antal/1000 inv", null],
    ["Kostnad äldreomsorg, kr/inv 65+", null],
    ["Kommunal energiplan, Ja=1, Nej=0", null],
    ["Kommunindex", null],
    ["Nöjd Medborgar-Index (ovägt medel)", null],
    ["", null],
  ];

  for (const [title, unit] of cases) {
    test(`"${title}" gives ${unit ?? "no unit"}`, () => {
      expect(koladaUnitFromTitle(title)).toBe(unit);
    });
  }

  test("an ending that states a scale we have no unit for is passed on in Kolada's words", () => {
    expect(koladaUnstatedScale("Elbilar, antal/1000 inv")).toBe("antal/1000 inv");
    expect(koladaUnstatedScale("Anmälda brott, antal/100 000 inv")).toBe("antal/100 000 inv");
    expect(koladaUnstatedScale("Elbilar, antal/1000 inv (-2024)")).toBe("antal/1000 inv");
  });

  test("a title with a unit of ours, or without a scale, states none", () => {
    expect(koladaUnstatedScale("Nettokostnad kollektivtrafik, tkr")).toBeNull();
    expect(koladaUnstatedScale("Elproduktion från vindkraft inom det geografiska området, MWh")).toBeNull();
    expect(koladaUnstatedScale("Genomsnittlig körsträcka med personbil, mil/inv")).toBeNull();
    expect(koladaUnstatedScale("Kostnad äldreomsorg, kr/inv 65+")).toBeNull();
    expect(koladaUnstatedScale("Kommunindex")).toBeNull();
    // A year is not a scale
    expect(koladaUnstatedScale("Befolkningsprognos 2030, index")).toBeNull();
  });

  test("every suggested unit is one of ours", () => {
    for (const [title, unit] of cases) {
      if (unit) expect(isMathjsUnit(parseUnit(unit)), `${unit} from "${title}"`).toBe(true);
    }
  });
});

test.describe("Kolada ids and selections", () => {
  test("KPI ids are N or U and five digits", () => {
    for (const id of ["U07414", "N45904"]) expect(isKoladaKpiId(id), id).toBe(true);
    for (const id of ["u07414", "N4590", "N459040", "X07414", "N07414/../kpi", "", null, 7414]) expect(isKoladaKpiId(id), String(id)).toBe(false);
  });

  test("area ids are four digits; municipality groups are not areas", () => {
    for (const id of ["2582", "0025", "0000"]) expect(isKoladaAreaId(id), id).toBe(true);
    for (const id of ["25", "25820", "G166828", "abcd", "", undefined]) expect(isKoladaAreaId(id), String(id)).toBe(false);
  });

  test("a selection gives the area and the total unless a gender is named", () => {
    expect(readKoladaSelection(boden)).toEqual({ areaId: "2582", gender: "T" });
    expect(readKoladaSelection([...boden, { variableCode: "gender", valueCodes: ["K"] }])).toEqual({ areaId: "2582", gender: "K" });
  });

  test("a selection without a valid area, or with an unknown gender, gives nothing", () => {
    expect(readKoladaSelection([])).toBeNull();
    expect(readKoladaSelection([{ variableCode: "municipality", valueCodes: [] }])).toBeNull();
    expect(readKoladaSelection([{ variableCode: "municipality", valueCodes: ["G166828"] }])).toBeNull();
    expect(readKoladaSelection([{ variableCode: "Region", valueCodes: ["2582"] }])).toBeNull();
    expect(readKoladaSelection([...boden, { variableCode: "gender", valueCodes: ["X"] }])).toBeNull();
  });
});

test.describe("the Kolada catalogue as tables", () => {
  const summaries = summarizeKoladaKpis([wasteShare, nearTransit, cyclePaths, regionOnly]);

  test("a KPI is kept as id, trimmed title, area level and gender flag", () => {
    const expected: KoladaKpiSummary[] = [
      { id: "U07414", title: wasteShare.title, municipalityType: "A", dividedByGender: false },
      { id: "N07418", title: nearTransit.title, municipalityType: "A", dividedByGender: true },
      { id: "U07458", title: "Kommunal cykelväg som snöröjs och halkbekämpas, andel (%)", municipalityType: "K", dividedByGender: false },
      { id: "N60404", title: regionOnly.title, municipalityType: "L", dividedByGender: false },
    ];
    expect(summaries).toEqual(expected);
  });

  test("records without a usable id or title are dropped", () => {
    const broken = [{ ...wasteShare, id: "07414" }, { ...wasteShare, title: undefined }, null] as unknown as KoladaKpi[];
    expect(summarizeKoladaKpis([...broken, cyclePaths])).toHaveLength(1);
  });

  test("a KPI is one yearly table, with its area levels as variables to filter on", () => {
    expect(koladaKpisToTableList(summaries)).toEqual([
      { tableId: "U07414", label: `${wasteShare.title} (U07414)`, variableNames: ["Kommun", "Region"], timeUnit: "Annual" },
      { tableId: "N07418", label: `${nearTransit.title} (N07418)`, variableNames: ["Kommun", "Region"], timeUnit: "Annual" },
      { tableId: "U07458", label: "Kommunal cykelväg som snöröjs och halkbekämpas, andel (%) (U07458)", variableNames: ["Kommun"], timeUnit: "Annual" },
      { tableId: "N60404", label: `${regionOnly.title} (N60404)`, variableNames: ["Region"], timeUnit: "Annual" },
    ]);
  });

  test("the only thing to select is the area: no metric, no time", () => {
    const metadata = buildKoladaTableMetadata(summaries[0], areas);
    expect(metadata).toMatchObject({ tableId: "U07414", api: "Kolada", language: "sv", metricDimensions: [], timeDimensions: [] });
    expect(metadata.regularDimensions).toHaveLength(1);
    expect(metadata.regularDimensions[0]).toMatchObject({ id: "municipality", type: "dimension", optional: false });
  });

  test("Kolada's description of the KPI comes with the metadata when there is one", () => {
    const description = "Antal timavlönade som arbetat mer än 8 timmar under november. Avser kommunalt anställda.";
    expect(buildKoladaTableMetadata(summaries[0], areas, description).description).toBe(description);
    expect("description" in buildKoladaTableMetadata(summaries[0], areas)).toBe(false);
    expect("description" in buildKoladaTableMetadata(summaries[0], areas, null)).toBe(false);
    expect("description" in buildKoladaTableMetadata(summaries[0], areas, "")).toBe(false);
  });

  test("areas follow the KPI's level: the nation first, then municipalities and regions in Swedish order", () => {
    const ids = (kpi: KoladaKpiSummary) => buildKoladaTableMetadata(kpi, areas).regularDimensions[0].options.map(option => option.value);
    // Ale, Boden, Luleå, Älvsbyn: "Ä" sorts after "L" in Swedish
    expect(ids(summaries[0])).toEqual(["0000", "1440", "2582", "2580", "2560", "0025", "0001"]);
    expect(ids(summaries[2])).toEqual(["0000", "1440", "2582", "2580", "2560"]);
    expect(ids(summaries[3])).toEqual(["0000", "0025", "0001"]);
    expect(buildKoladaTableMetadata(summaries[0], areas).regularDimensions[0].options[2]).toEqual({ type: "dimensionValue", value: "2582", label: "Boden" });
  });
});

test.describe("koladaRowsToValues", () => {
  test("years with a value, oldest first; missing and suppressed years are left out", () => {
    const rows = [row(2012, 42), row(2008, null), row(2010, 35), row(2022, null, "Privacy"), row(2011, 40.5)];
    expect(koladaRowsToValues(rows)).toEqual([
      { period: "2010", value: "35" },
      { period: "2011", value: "40.5" },
      { period: "2012", value: "42" },
    ]);
  });

  test("a zero is a value", () => {
    expect(koladaRowsToValues([row(2020, 0)])).toEqual([{ period: "2020", value: "0" }]);
  });

  test("a KPI divided by gender gives the total unless another is asked for", () => {
    const rows: KoladaDataRow[] = [{
      kpi: "N07418", municipality: "2582", period: 2014, values: [
        { gender: "K", count: 1, status: "", value: 81.1, isdeleted: false },
        { gender: "M", count: 1, status: "", value: 79.1, isdeleted: false },
        { gender: "T", count: 1, status: "", value: 80.1, isdeleted: false },
      ],
    }];
    expect(koladaRowsToValues(rows)).toEqual([{ period: "2014", value: "80.1" }]);
    expect(koladaRowsToValues(rows, "K")).toEqual([{ period: "2014", value: "81.1" }]);
  });

  test("deleted values and malformed rows are skipped", () => {
    const deleted: KoladaDataRow = { kpi: "U07414", municipality: "2582", period: 2019, values: [{ gender: "T", count: 1, status: "", value: 30, isdeleted: true }] };
    const malformed = [{ kpi: "U07414", municipality: "2582", period: "2020", values: [] }, { period: 2021 }, null] as unknown as KoladaDataRow[];
    expect(koladaRowsToValues([deleted, ...malformed, row(2022, 36)])).toEqual([{ period: "2022", value: "36" }]);
  });
});

test.describe("fetchKoladaPages", () => {
  test("follows next_url to the end, asking for full pages", async () => {
    const { result, requests } = await withFetch(
      (_, call) => call === 1 ? page([1, 2], "https://api.kolada.se/v3/kpi?per_page=5000&page=2") : page([3]),
      () => fetchKoladaPages<number>("kpi"),
    );
    expect(result).toEqual([1, 2, 3]);
    expect(requests.map(request => request.url.href)).toEqual([
      "https://api.kolada.se/v3/kpi?per_page=5000",
      "https://api.kolada.se/v3/kpi?per_page=5000&page=2",
    ]);
    expect(requests.every(request => request.method === "GET")).toBe(true);
  });

  test("a next page given over http is fetched over https", async () => {
    const { requests } = await withFetch(
      (_, call) => call === 1 ? page([1], "http://api.kolada.se/v3/kpi?per_page=5000&page=2") : page([2]),
      () => fetchKoladaPages<number>("kpi"),
    );
    expect(requests[1].url.href).toBe("https://api.kolada.se/v3/kpi?per_page=5000&page=2");
  });

  test("a next page on another host is not followed, and counts as a failure", async () => {
    const failures = failureCounter();
    const { result, requests } = await withFetch(
      () => page([1], "https://example.com/v3/kpi?page=2"),
      () => fetchKoladaPages<number>("kpi", failures),
    );
    expect(result).toBeNull();
    expect(requests).toHaveLength(1);
    expect(failures.count).toBe(1);
  });

  test("a failing later page fails the whole list", async () => {
    const failures = failureCounter();
    const { result } = await withFetch(
      (_, call) => call === 1 ? page([1, 2], "https://api.kolada.se/v3/kpi?per_page=5000&page=2") : new Response("", { status: 503 }),
      () => fetchKoladaPages<number>("kpi", failures),
    );
    expect(result).toBeNull();
    expect(failures.count).toBe(1);
  });

  test("a list that never ends is given up on", async () => {
    const failures = failureCounter();
    const { result, requests } = await withFetch(
      () => page([1], "https://api.kolada.se/v3/kpi?per_page=5000&page=2"),
      () => fetchKoladaPages<number>("kpi", failures),
    );
    expect(result).toBeNull();
    expect(requests).toHaveLength(20);
    expect(failures.count).toBe(1);
  });

  test("a 429 is retried once after its Retry-After", async () => {
    const { waits, sleep } = fakeSleep();
    const { result, requests } = await withFetch(
      (_, call) => call === 1 ? new Response("", { status: 429, headers: { "Retry-After": "2" } }) : page([1]),
      () => fetchKoladaPages<number>("kpi", { wait: sleep }),
    );
    expect(result).toEqual([1]);
    expect(waits).toEqual([2000]);
    expect(requests).toHaveLength(2);
  });

  test("a second 429 is a failure", async () => {
    const { waits, sleep } = fakeSleep();
    const failures = failureCounter();
    const { result, requests } = await withFetch(
      () => new Response("", { status: 429 }),
      () => fetchKoladaPages<number>("kpi", { wait: sleep, onFailure: failures.onFailure }),
    );
    expect(result).toBeNull();
    expect(waits).toEqual([10_000]);
    expect(requests).toHaveLength(2);
    expect(failures.count).toBe(1);
  });

  test("a 429 asking for a long wait is a failure without a retry", async () => {
    const { waits, sleep } = fakeSleep();
    const failures = failureCounter();
    const { result, requests } = await withFetch(
      () => new Response("", { status: 429, headers: { "Retry-After": "120" } }),
      () => fetchKoladaPages<number>("kpi", { wait: sleep, onFailure: failures.onFailure }),
    );
    expect(result).toBeNull();
    expect(waits).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(failures.count).toBe(1);
  });

  test("a rejected request (422) gives null without counting as a failure that may pass", async () => {
    const failures = failureCounter();
    const { result } = await withFetch(
      () => json({ detail: [{ type: "less_than_equal", loc: ["query", "per_page"], msg: "Input should be less than or equal to 5000" }] }, { status: 422 }),
      () => fetchKoladaPages<number>("kpi", failures),
    );
    expect(result).toBeNull();
    expect(failures.count).toBe(0);
  });

  test("every request carries a time limit, so a stalled Kolada cannot hang a cache fill", async () => {
    const { requests } = await withFetch(
      (_, call) => call === 1 ? page([1], "https://api.kolada.se/v3/kpi?per_page=5000&page=2") : page([2]),
      () => fetchKoladaPages<number>("kpi"),
    );
    expect(requests).toHaveLength(2);
    for (const request of requests) expect(request.signal).toBeInstanceOf(AbortSignal);
  });

  test("a server error, a gateway timeout, a thrown fetch, an aborted request and an unreadable answer are failures", async () => {
    const routers: Router[] = [
      () => json({ message: "An internal server error occurred" }, { status: 500 }),
      () => new Response("", { status: 504 }),
      () => { throw new Error("ECONNRESET"); },
      () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); },
      () => new Response("<html>", { status: 200 }),
      () => json({ detail: "Not what we asked for" }),
    ];
    for (const router of routers) {
      const failures = failureCounter();
      const { result } = await withFetch(router, () => fetchKoladaPages<number>("kpi", failures));
      expect(result).toBeNull();
      expect(failures.count).toBe(1);
    }
  });
});

test.describe("fetchKoladaKpis and fetchKoladaAreas", () => {
  test("the catalogue comes back slim, from every page", async () => {
    const { result, requests } = await withFetch(
      (_, call) => call === 1 ? page([wasteShare, nearTransit], "https://api.kolada.se/v3/kpi?per_page=5000&page=2") : page([cyclePaths]),
      () => fetchKoladaKpis(),
    );
    expect(result?.map(kpi => kpi.id)).toEqual(["U07414", "N07418", "U07458"]);
    expect(result?.[0]).toEqual({ id: "U07414", title: wasteShare.title, municipalityType: "A", dividedByGender: false });
    expect(requests[0].url.pathname).toBe("/v3/kpi");
  });

  test("a catalogue that could not be fetched is null, not empty", async () => {
    const { result } = await withFetch(() => new Response("", { status: 502 }), () => fetchKoladaKpis());
    expect(result).toBeNull();
  });

  test("areas are municipalities, regions and the nation; anything else is dropped", async () => {
    const { result, requests } = await withFetch(
      () => page([...areas, { id: "G166828", title: "Skogslänen (ovägt medel)", type: "K" }, { id: "9999", title: "Okänd", type: "X" }]),
      () => fetchKoladaAreas(),
    );
    expect(result).toEqual(areas);
    expect(requests[0].url.pathname).toBe("/v3/municipality");
  });
});

test.describe("fetchKoladaKpiDescription", () => {
  test("asks for the one KPI and gives its description, trimmed", async () => {
    const { result, requests } = await withFetch(
      () => page([{ ...wasteShare, description: "Antal kilogram hushållsavfall … Källa: Avfall Sverige.\n" }]),
      () => fetchKoladaKpiDescription("U07414"),
    );
    expect(result).toBe("Antal kilogram hushållsavfall … Källa: Avfall Sverige.");
    expect(requests).toHaveLength(1);
    expect(requests[0].url.pathname).toBe("/v3/kpi/U07414");
  });

  test("line breaks that Kolada writes out as a backslash and an n become real ones, and a trailing one goes", async () => {
    const written = "Antal timavlönade som arbetat mer än 8 timmar under november.\\nKälla: SKR:s personalstatistik (novemberstatistiken).\\n";
    const { result } = await withFetch(() => page([{ ...wasteShare, description: written }]), () => fetchKoladaKpiDescription("U07414"));
    expect(result).toBe("Antal timavlönade som arbetat mer än 8 timmar under november.\nKälla: SKR:s personalstatistik (novemberstatistiken).");
  });

  test("a KPI without a description, or one Kolada does not have, gives null without being a failure", async () => {
    const answers = [page([{ ...nearTransit, description: null }]), page([{ ...nearTransit, description: "  " }]), page([nearTransit]), page([])];
    for (const answer of answers) {
      const failures = failureCounter();
      const { result } = await withFetch(() => answer, () => fetchKoladaKpiDescription("N07418", failures));
      expect(result).toBeNull();
      expect(failures.count).toBe(0);
    }
  });

  test("the description of another KPI is not taken", async () => {
    const { result } = await withFetch(() => page([wasteShare]), () => fetchKoladaKpiDescription("N07418"));
    expect(result).toBeNull();
  });

  test("a malformed id never reaches Kolada", async () => {
    const { result, requests } = await withFetch(() => page([wasteShare]), () => fetchKoladaKpiDescription("U07414,N07418"));
    expect(result).toBeNull();
    expect(requests).toHaveLength(0);
  });

  test("a failed request gives null and reports the failure", async () => {
    const failures = failureCounter();
    const { result } = await withFetch(() => new Response("", { status: 504 }), () => fetchKoladaKpiDescription("U07414", failures));
    expect(result).toBeNull();
    expect(failures.count).toBe(1);
  });
});

test.describe("getKoladaTableContent", () => {
  test("asks for every year of the KPI in the area", async () => {
    const { result, requests } = await withFetch(
      () => page([row(2008, null), row(2010, 35), row(2011, 40)]),
      () => getKoladaTableContent("U07414", boden),
    );
    expect(requests).toHaveLength(1);
    expect(requests[0].url.href).toBe("https://api.kolada.se/v3/data/kpi/U07414/municipality/2582?per_page=5000");
    expect(result).toEqual({
      id: "U07414",
      values: [{ period: "2010", value: "35" }, { period: "2011", value: "40" }],
      metadata: [{ source: "Kolada" }],
    });
  });

  test("a KPI Kolada has nothing for is an answer without values, not a failure", async () => {
    const failures = failureCounter();
    const { result } = await withFetch(() => page([]), () => getKoladaTableContent("N60404", boden, failures));
    expect(result).toEqual({ id: "N60404", values: [], metadata: [{ source: "Kolada" }] });
    expect(failures.count).toBe(0);
  });

  test("years that are all missing give no values", async () => {
    const { result } = await withFetch(() => page([row(2016, null), row(2017, null)]), () => getKoladaTableContent("U07458", [{ variableCode: "municipality", valueCodes: ["0000"] }]));
    expect(result?.values).toEqual([]);
  });

  test("a malformed KPI or area never reaches Kolada", async () => {
    const attempts: [string, ApiSelectionItem[]][] = [
      ["U07414/../../kpi", boden],
      ["t10026", boden],
      ["", boden],
      ["U07414", []],
      ["U07414", [{ variableCode: "municipality", valueCodes: ["2582/year/abc"] }]],
      ["U07414", [{ variableCode: "municipality", valueCodes: ["G166828"] }]],
      ["U07414", [...boden, { variableCode: "gender", valueCodes: ["all"] }]],
    ];
    for (const [tableId, selection] of attempts) {
      const failures = failureCounter();
      const { result, requests } = await withFetch(() => page([row(2010, 35)]), () => getKoladaTableContent(tableId, selection, failures));
      expect(result, tableId).toBeNull();
      expect(requests, tableId).toHaveLength(0);
      expect(failures.count).toBe(0);
    }
  });

  test("a failed request gives null and reports the failure", async () => {
    const failures = failureCounter();
    const { result } = await withFetch(() => new Response("", { status: 500 }), () => getKoladaTableContent("U07414", boden, failures));
    expect(result).toBeNull();
    expect(failures.count).toBe(1);
  });
});
