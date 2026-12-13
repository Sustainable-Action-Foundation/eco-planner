# Schema and migrations

Naming rules for models and fields are in [domain-model.md](domain-model.md#naming-in-the-schema).

## The database itself
PostgreSQL (17 in the test and staging stacks), reached through `@prisma/adapter-pg` (`src/lib/prisma/postgres-adapter.ts`). What the app assumes about it, and what follows from it being PostgreSQL:

- **UTF8 and a linguistic collation.** `ORDER BY` on names follows the database's collation. The stacks create theirs with `en_US.UTF-8`: case-insensitive, å and ä next to a, ö next to o. The `C` collation is byte order (capitals first, å ä ö after z, punctuation in odd places); do not use it. Lists that should be in Swedish alphabetical order are sorted in the app (`localeCompare("sv")`, `src/lib/sorters.ts`), never by relying on the database.
- **Time zone UTC.** Timestamps are `timestamp(3)` without time zone and hold UTC. Prisma sends and reads them as UTC whatever the server or the app process is set to. Column defaults (`CURRENT_TIMESTAMP`) follow the server's `TimeZone`, so SQL that does not go through Prisma writes `now() AT TIME ZONE 'UTC'` (`SQL_UTC_NOW` in `scripts/lib/sqlLiterals.ts`), and the stacks start the server with `timezone=UTC`.
- **`DateRecords.timestamp` is a `DATE`** and reads back as UTC midnight, which the app insists on (`isISOIshDate`). `yarn tsx --conditions=react-server scripts/prisma/check-date-roundtrip.ts` checks this, the timestamps and the server's time zone against a database; run it under `TZ=Europe/Stockholm` and `TZ=UTC` after changing the adapter, the driver or the column.
- **Text is compared exactly**: case, accents and trailing spaces all count, also for unique indexes. Keys are normalised where they enter (`normalizeEmail`, `usernameKey` with the `username_lower` column); names that people would call the same are compared with `equalsIgnoringCase` before they are written (org and group names). Never hand user text to Prisma's `mode: "insensitive"`, `contains` or `startsWith` directly: it becomes a `LIKE` pattern, unescaped. `src/lib/prisma/textFilters.ts` has the escaping filters and the reasons.
- **Strings have no length limit** unless the column says `@db.VarChar(n)`. A limit that matters has to be checked in the API.
- **Text cannot hold a NUL character**; a write containing one fails.
- **`Recipes.recipe` is `json`, not `jsonb`**: the document is stored as written, so key order survives and the text can be compared (`recipe::text`). Nothing filters on its contents.
- **Rows have no order without `orderBy`**, and a row moves when it is updated. A list that is shown, cut or indexed as fetched needs an `orderBy` that cannot tie (add `id`).
- **An error inside an interactive transaction ends it**: every later statement in it fails, so do not catch a failed write inside `$transaction(async tx => …)` and carry on.
- `createMany` and long `in` lists are split into several statements by Prisma; a nested `createMany` is not, and fails past some tens of thousands of rows.

## Changing the schema
- Every schema change is a real, timestamped migration: `yarn prisma migrate dev --name <slug>`.
- Never edit `prisma/migrations/0_init_postgres/migration.sql`. It is the baseline: the whole schema as of the move to PostgreSQL, which every database has recorded as applied.
- `yarn prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script` shows drift without applying anything.
- Each checkout has its own generated client. After pulling schema changes (or in a fresh worktree) run `yarn install` and `yarn prisma generate`; a stale client shows up as `Cannot read properties of undefined` on a model that was just added, or as type errors in `yarn lint`.
- A fresh development database: `yarn prisma migrate deploy`, then `yarn prisma db seed` if you want data.
- A database whose tables exist but that has no migration history (created with `db push`, or filled by a copy) is marked as baselined once with `yarn prisma migrate resolve --applied 0_init_postgres`; after that `migrate deploy` applies only what is newer. Check first that it matches: the `migrate diff` above must print an empty migration.
- Agents do not run destructive Prisma commands (`--force-reset`, `migrate reset`) against any database; Prisma refuses them without explicit consent anyway. Ask the developer.

## Deploying schema changes
- Code must never reach a database that lacks the columns it selects: every query on that table then fails and listings look empty rather than broken. The production compose file therefore runs `prisma migrate deploy` as a `migrate` service that the app waits for; a failed migration aborts the deploy before the old container is replaced.
- The seed image resets the database from the schema (`db push --force-reset`) and seeds it. That is for test and staging stacks only.
- Destructive migrations (dropped columns) deserve a backup first.

## Schema details worth knowing
- Composite foreign keys carry `org_id` so that cross-org grants and group memberships cannot be represented; see [access-control.md](access-control.md).
- A data series fills one slot; unique keys cover the same column only, the rest is enforced in code (`src/lib/seriesInvariants.ts`).
- XOR parents (an attachment's action / goal / version) are enforced in the API.
- Config-like value lists that may change without a migration are plain strings validated in code (`LikeAspect`), not database enums.
- `GeoAreas.name` is indexed, not unique; areas are looked up by code.
- Connection pool settings are read from the `DATABASE_URL` query string; see [`caching.md`](../../caching.md#database-pool).
- Fetch `DateRecords` with an explicit `orderBy`; row order is not guaranteed.

## Bulk writes
For imports, backfills and repairs of stored data:
- Write a script that does the planning with app code and can **emit SQL**: client-generated UUIDs, one transaction, idempotent where possible. Review the SQL, back up, then apply it. Examples: `scripts/prisma/backfill-action-origins.ts --sql`, `scripts/prisma/fill-national-historical.ts --sql`.
- Why SQL rather than the Prisma client over a slow link: one reviewed file in one transaction either applies or does not, and can be read before it is run. A long interactive transaction through the client holds a pooled connection and has a time limit.
- Build the literals with `scripts/lib/sqlLiterals.ts` (`sqlString`, `sqlNumber`, `sqlDate`, `sqlBoolean`, `SQL_UTC_NOW`) and quote every identifier (`"Actions"`, `"order"`). A backslash is an ordinary character in a PostgreSQL string, so escaping written for another database stores doubled backslashes without any error.
- A write that must not happen twice, or that rests on what the script read, is a **plan** (`scripts/lib/planSql.ts`): guards that raise unless the plan still applies (already applied, the source changed since), the statements, a check of the stored rows before the commit, and a closing SELECT of stored next to expected. Used by `copy-national-to-area.ts`, `sum-goals.ts`, `import-workshop-actions.ts` and `plan-workshop-originals.ts` in `scripts/prisma/`; the two workshop scripts also write an undo plan of the same shape, the other two have none.
  - A guard is a `DO` block that does `RAISE EXCEPTION`. The guards are inside the transaction, first: an error aborts a PostgreSQL transaction for good (its `COMMIT` rolls back), so a guard that raises leaves nothing written however the file is run.
  - Apply a plan file with psql: `psql --no-psqlrc --set ON_ERROR_STOP=1 --file <plan>.sql "<connection string>"` (or the file on standard input). The file also sets `ON_ERROR_STOP` itself. psql then stops at the first error with exit status 3 and the error as its last output; exit status 0 and the closing table, every row with `stored` equal to `expected`, is a plan that went in.
  - `--write`, where a script has it, runs the same statements over one connection of its own (`scripts/lib/runPlanSql.ts`) and compares the closing counts itself.
  - Compare text in a guard the way the app would: exactly, or with `sameIgnoringCase` where a name in another case is the same name (org names).
- Keep planning pure and unit-testable (`scripts/lib/`), separate from the script that talks to a database.
- Scripts default to a dry run or a report. A script that rewrites data requires an explicit flag, and the percent re-evaluation script additionally requires an environment variable confirming a backup (`scripts/maintenance/reevaluate-percent-series.ts`).
- Give scripts an explicit `.catch` that exits non-zero. Do not rely on unhandled rejections to fail the run.
- Rows written out of band are not seen by the app until its cache is flushed, and only a restart flushes the in-memory cache; see [`caching.md`](../../caching.md).
- Before repairing derived data, check why it looks wrong: a stored value that is off by a factor may be compensated inside its recipe.
