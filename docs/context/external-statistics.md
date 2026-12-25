# External statistics sources

The app reads four public statistics APIs: SCB and Energimyndigheten (STEM), both PxWeb v2, Trafa, and Kolada. The clients are in `src/lib/api/`; dataset definitions are in `src/lib/api/utility.ts`.

A new kind of API needs: a key in `DatasetKeys` and `knownDatasetKeys`, a metadata type in the `ApiTableMetadata` union, a branch in the three dispatchers (`getTables`, `getTableMetadata`, `getTableContent`), a branch and a concurrency number in `src/fetchers/getCuratedHistoricalData.ts`, and a branch in the two script fetchers (`scripts/lib/statisticsFetch.ts`, `scripts/prisma/fill-national-historical.ts`).

## Guarded proxies
- The server actions that proxy these APIs call `guardExternalApi()` (`src/lib/api/guardExternalApi.ts`): a signed-in session is required and each user gets a token bucket (60 burst, about 60 per minute; `src/lib/rateLimit.ts`).
- Why: the actions are directly callable POST endpoints. Unguarded, anyone could make the server hammer a statistics office.
- The guard sits **inside each action**, not in the client dispatcher.
- The limiter is in memory. That is valid only because production runs a single app container. If the app is ever scaled out, move it to a shared store.
- `guardExternalApi()` reads cookies, so it must not run inside `'use cache'`. Each client is split into a cache-safe core (`getPxWebTableContent`, `getTrafaTableContent`, `getKoladaTableContent`) and a guarded action (`...Action`). Cached callers use the core and guard in their uncached wrapper.
- A 429 is retried once inside the fetch, waiting at most `MaxRetryAfterMs`.

## Caching
External answers are cached on disk with `'use cache: upstream'`: an answer (including "no data for this area") for days, a failed request for minutes. Rules and the handler are described in [`caching.md`](../../caching.md).

## Source quirks
**Energimyndigheten (PxWeb)**
- Value codes are positional (`"0"`, `"1"`, ...). The region code is only a label prefix ("0180 Stockholm"): resolve it through the table metadata and match `"<code> "` with the trailing space (`CuratedRegionKind.PxWebLabelPrefix`).
- It never declares a time role. `getPxWebTableMetadata` treats dimensions named Tid, År, Year, Månad, Kvartal, Vecka or Period as time when the role is absent.
- Its contents dimension is reported under a placeholder name (`PXWEB_CONTENTS_PLACEHOLDER` in `src/lib/api/tableCatalog.ts`).
- It rate-limits bursts: fetch its series one at a time per dataset (`getCuratedHistoricalData.ts` keeps a per-dataset worker pool; Trafa takes three at a time).
- Few of its tables have a regional dimension. For municipal energy data use SCB's municipal and regional energy statistics instead.
- Its API has shipped an incomplete TLS chain after a certificate rotation. Browsers fetch the missing intermediate themselves; Node does not, so every server-side fetch fails with "unable to verify the first certificate" and the energy sections degrade. Check with `openssl s_client -connect <host>:443 -servername <host>` (verify return code 0, two certificates). The stopgap is to ship the intermediate certificate in the image and point `NODE_EXTRA_CA_CERTS` at it; the real fix is on their side.

**SCB (PxWeb)**
- Data calls need `ContentsCode` selected.
- Dimensions marked eliminable may be left out and are then summed. The selection UI offers this as "all values" and does not require them. Only SCB marks dimensions this way.
- Secrecy-suppressed cells are null; `extend()` exists for that (see [data-series-and-recipes.md](data-series-and-recipes.md)).

**Trafa**
- A municipality query returns no rows unless its county is selected too (`reglan` plus `regkom`). No region dimension means the national total.
- It returns no rows, not zeros, for categories an area has none of.

**Kolada**
- A different kind of source: a KPI ("nyckeltal") is one number per area, year and gender, and there is nothing else to select. One KPI is one "table" here, whose only dimension is the area (`municipality`); it has no metric and no time dimension, and the selection UIs hide the metric box for such tables. Splits such as fuel or sector are separate KPIs.
- There is no metadata endpoint. The selection metadata is built from the KPI's catalogue record and the area list (`buildKoladaTableMetadata`).
- The description of the chosen KPI is fetched by itself (`/kpi/{id}`, cached per KPI) and shown in both selection panels, since the cached catalogue leaves descriptions out. Why it matters: the title does not say what is counted. "Timavlönade, kommun, antal" (N00230) is the municipality's own hourly-paid staff, not everyone in the area, which only the description says.
- The catalogue is about 5900 KPIs and 5 MB, with no HTTP caching headers. It is fetched on the server, slimmed and cached (`src/lib/api/kolada/koladaCatalogue.ts`); browsers get the table list through a guarded action. Most KPIs are about schools, health and care; the table list's variable filter can narrow it to municipal KPIs.
- A page's `count` is the size of that page, not the total: follow `next_url`. Pages hold at most 5000 rows, and a list parameter at most 25 items.
- Area ids: a municipality is SCB's code as is, a region is `"00"` + the county code, the nation is `"0000"`. For a municipal share, the region's value has been seen to be the unweighted mean of its municipalities, not a county total.
- There is no unit field. The unit is the end of the title ("…, andel (%)", "…, MWh/inv"); `koladaUnitFromTitle` reads it for the endings we can write as one of our units and the query builder offers it as a suggestion. `mil/inv` gets none; `antal/1000 inv` gets a warning about its scale instead (see Units and scales).
- An unknown KPI, a removed one and one that is not published for the area all answer 200 with an empty list. That is "no values", not a failure. KPIs are removed and renumbered without notice, so a saved selection can go empty.
- Years without a value come as rows with a null value (status `Missing`, or `Privacy` when suppressed) or not at all.
- A malformed path (a non-numeric year) answers 500, so KPI and area ids are checked before a request is built.
- It normally answers in well under a second, but has been seen to stall for minutes and then answer 504 (2026-12-22). Every request has a 15 s limit (`koladaFetch.ts`), so a stall fails the fetch instead of hanging the cache fill; the failure is cached for minutes like any other. The PxWeb and Trafa clients have no such limit.
- Values divided by gender come as K, M and T; only the total is read unless the selection names a `gender`, which the selection UI does not offer yet.
- Terms: free to use; "Källa: Kolada" must be stated for their data as is, and Kolada must **not** be named as the source of data we have processed ourselves. The historical footnote names the dataset of a goal's raw history, which fits; do not add a Kolada attribution to scaled or computed series.

## Units and scales
- Sources state the unit of their values unevenly, and a scale not always in the unit. SCB's labour force tables report the unit `1000-tal`; other tables report `antal` while only the label of the chosen contents says "Antal personer, tusental"; money comes as `tkr`, `mnkr` or "miljoner kronor"; weights as `1000 ton`. Taking the reported unit as it stands makes such a series a thousand times too small.
- `readReportedUnit` (`src/lib/api/reportedUnit.ts`) reads the reported unit and the contents' label into one of our units, scale included. The values are never rescaled: the unit carries the scale (`tusental`, `miljoner`, `miljarder`, `tkr`, `mnkr`, `mdkr` in `src/math.ts`; an SI prefix where the unit has them, so "1000 ton" is `kton`), and converts like any other unit. Why not multiply: the stored numbers would stop matching the source, and for Kolada it would count as processing their data.
- A scale we have no unit for ("10 000-tal timmar", "1000 m3" since `km3` means something else, "per 1 000 invånare", Kolada's "antal/1000 inv") gives no suggestion. It is passed on in the source's words as `unit.unstatedScale` and the query builder shows a warning instead.
- The result travels on `ApiTableContent.unit`: `base` is the source's own wording, `suggested` is ours. The PxWeb client fills it from the chosen contents; the Kolada action from the KPI title (`koladaUnitFromTitle`, `koladaUnstatedScale`). Trafa states no unit.
- It is a suggestion in the query builder's unit field, kept until the user types one. A label that says nothing about a scale cannot be caught. The goal form's history panel does not take a unit from the source yet.
- SCB has been seen to report a table-wide unit on contents it does not fit (`mnkr` on "Antal företag"); a label that starts with "Antal" outweighs a unit that says otherwise.

## Selection UI
`src/components/form/api/externalData.tsx` shows a status line while a selection is built: missing dimensions, fetching, no values, or a summary of the series. When a previously complete selection becomes incomplete, `ExternalDataSeriesInput` empties the recipe, and the goal form refuses to save a history section without one. Why: an unfinished selection used to save a goal silently without history.

## Curated catalog
- `src/lib/curatedHistoricalData.ts` is a hand-picked catalog: entry → series → one source per geo level (`sources` keyed by `GeoAreaType`), each with a `CuratedRegionKind` saying how an area is put into the query (`buildRegionSelection`).
- It is browse-only: series are fetched at render (`src/fetchers/getCuratedHistoricalData.ts`) and cached; no data series rows are created until a user adopts one into a goal.
- It shows on the org landing for orgs with a geo area, and per entry at `/org/[orgId]/historical-data/[entryKey]`.
- `getNationalGoalMappings()` in the same file maps national scenario indicators to catalog series; that mapping drives "use locally" (see [scaling-and-leap.md](scaling-and-leap.md)).

## Series refs
- A series ref is a small URL-safe string, today only `curated:<entry>/<series>` (`src/lib/seriesRef.ts`). `/goal/create?org=<id>&series=<ref>` prefills the goal form's history and substitutes the series for the parent value in every suggested method (`src/fetchers/resolveSeriesRef.ts`).
- Refs are the intended publishing surface for a future data lab: add a `SeriesRefKind` and a resolver case. Do not invent a second prefill mechanism.

## Charts
ApexCharts renders an empty chart, silently, when its options contain an explicit `title: undefined`. Use a conditional spread.

## Direction, not yet in code
- Cache the table catalog per dataset and language on the server and keep the rich PxWeb fields (variable names, time unit, period range), so the query builder never runs live searches against the source. The client-side filter (`filterTableCatalog`) already works on the rich shape.
- A "true municipality level" filter needs metadata enrichment: variable names alone are ambiguous.
