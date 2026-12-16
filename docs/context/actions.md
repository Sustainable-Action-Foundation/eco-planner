# Actions

## Ownership and visibility
- An action belongs to an org (`Actions.org_id`). With a roadmap version it follows that roadmap's access; without one it is part of the shared action database: world-readable, edited by the owning org's managers. The action page says so in a note.
- Filters: `visibleActionsWHERE` and `editableActionsWHERE` in `src/lib/accessFilters.ts`.
- The action page lists only the effects on goals the viewer may see, and a goal page only the effects of actions the viewer may see; see [access-control.md](access-control.md#where-access-lives).
- `/actions` and the org landing list slim summaries (`getActionSummaries`), not full actions.

## Fields
- Actions have no fixed descriptive columns. Everything descriptive is an `ActionFields` row: `header`, `value`, `type` (`ActionFieldType`: paragraph, date, short) and an order.
- List-ness is structural: several fields under one header collapse into a list when the type allows it.
- Only two headers are canonical and get special handling: `DESCRIPTION` and `TAG` (`ActionFieldHeaders` in `src/functions/fields.ts`). Every other header is user text and renders verbatim.
- Helpers for grouping, labels and defaults are in `src/functions/fields.ts`.
- Goals do not use this model; see the standing decision in [domain-model.md](domain-model.md).

## Origins and neighbours
The same action often exists in several orgs, for example a municipality's catalogue entry and the copies held by each responsible committee or company.
- `Actions.origin_action_id` links a copy to its original. The original is a real action owned by an org, typically the municipality-level one. An ownerless identity table was considered and rejected in favour of owned originals.
- One level only: an origin never has an origin. The API (`originActionId` on `/api/action`) resolves a link to a copy into that copy's origin, refuses self-links, and refuses to turn an action that already has copies into a copy.
- `parent_action_id` is something else: version inheritance within a roadmap. Do not reuse it for copies.
- Linked actions are "neighbours" ("Grannåtgärder") in the UI. `getActionNeighbours` (`src/fetchers/getActionNeighbours.ts`) lists the original and the other copies the viewer may see, and for an original also the number of orgs holding any copy.
- An original and its copies are a family. A list that mixes orgs (`/actions`) shows one row per family; a list of one org's own actions (the org landing, a roadmap version) keeps that org's copies as rows.
  - Folding happens in the list, among the rows that match the current search and filters (`foldActionFamilies` in `src/functions/actionFamilies.ts`): a copy is left to its original's row when the original matches too, and stays a row of its own when the original does not match or is not in the viewer's list.
  - Every number in the list section counts rows: "search among N" is the rows without a filter, "showing N" the rows with the current one.
  - A row names its family, in every list: a copy says which org has its original and links to it; an original says how many orgs have a copy ("Finns hos N organisationer") and links to its neighbours section (`#neighbours`).
- What the viewer sees of a family follows their access; the count does not.
  - An original's count is the number of orgs holding a copy, whether or not the viewer may see the copy. The original's own org counts too if it holds a copy. Decided 2026-12-16: counting only visible copies understated how widely an action is taken up (on prod most public originals have their copies in draft roadmaps).
  - Only the number is told. A hidden copy is never listed, and nothing else about it reaches a viewer who cannot see it: not its id, name, fields, roadmap or timestamps, and not which org holds it.
  - A hidden original is not named (the copy then only says "Kopia"), and only originals the viewer may see show a count.
  - Which copies count is decided in one place: `countedCopiesSelection` in `src/fetchers/inclusionSelectors.ts`, every copy, reading only its `org_id`. The readers that list actions (`getActionSummaries`, the roadmap version readers) select it through `actionFamilySelection` and return a number instead of the copies (`withImplementations`; `implementationCount` counts orgs, not copies), inside their cached function, so the copies' org ids are never in a cached result either.
  - The row's family line is one component, `ActionFamilyLine` (`src/components/actions/actionFamilyLine.tsx`).
  - The neighbours section on an original's page states the same number (read by `getActionNeighbours` with the same selection), lists the copies the viewer may see, and says how many orgs it leaves out ("N organisationer med kopior som du inte har tillgång till visas inte här", like the goal page's hidden effects). With every copy hidden it shows the count and that line, and no list.
  - A copy's page is unchanged by this: it lists the original and the other copies the viewer may see, and counts nothing it does not list, so a viewer who cannot see the original learns nothing about it or its other copies there.
- A drift marker shows when a copy's content differs from its original (`actionContentDiffers`): name, years, or a field group present on the copy. Headers only the original carries are extra information there, not drift.
- Why: an org wants to see who else has the same action and to keep wording in step. Copies may still diverge on purpose.

## Importing a municipality's actions
The shape that imports follow:
- One org per responsible body ("ansvarig"), each tied to the municipality's geo area. Responsibility is expressed by org ownership, not by a field on the action.
- An action with several responsible bodies becomes one copy per body. The duplication is intended.
- A municipality-level org owns the originals, and the originals carry the list of responsible bodies back as fields.
- `scripts/prisma/backfill-action-origins.ts` (planner in `scripts/lib/actionOrigins.ts`) clusters existing copies by the catalogue's own action number, creates the originals and links the copies. It is idempotent, can emit SQL for one transaction (`--sql`), and takes a list of municipality configs to extend for the next import.
- Bulk writes follow the pattern in [schema-and-migrations.md](schema-and-migrations.md#bulk-writes).

## Importing a workshop's actions
A workshop's reviewed action list becomes one roadmap per org, planned from files as SQL with an undo and a report.
- `scripts/prisma/import-workshop-actions.ts` (planner in `scripts/lib/workshopImport.ts`, the known workshops and their orgs in `scripts/lib/workshops.ts`). Every action carries the workshop's tag; a row's goals become number-less effects on scaled copies of the national goals placed in the same roadmap (`--scale-goals`, `--copy-goals`), never on the national goals themselves.
- A draft shared with the org by default. `--published --sharing public` shows the roadmap, its goals, actions, effects and tags to anyone at once, so it is a decision, not a default.
- Ids derive from the workshop, the org and the row's number. That is what lets another plan point at an action before it exists: a row's "Ursprung-id" is linked only if that action is there when the SQL runs.
- `scripts/prisma/plan-workshop-originals.ts` (planner in `scripts/lib/workshopOriginals.ts`) gives a workshop's per-org sets originals owned by an org of their own and links the existing actions to them. Where the originals live decides who sees them: in a draft roadmap only its editors do, and a copy then shows neighbours only to those who can see them; without a roadmap they are public at once.
- Both scripts write a plan, its undo and a report; the two SQL files are applied with psql as described under [bulk writes](schema-and-migrations.md#bulk-writes). The import's goal export is PostgreSQL `COPY … TO STDOUT WITH (FORMAT text, HEADER)` output; the query is in the script's header, and an export in another format is refused.
- A viewer who sees some copies but not the original gets the neighbours section worded as if the action they are on were the original ("1 organisation har en kopia …"). Known, not fixed.

## Direction, not yet in code
- Offering to sync a copy from its original, and "copy to my org" from the action page.
