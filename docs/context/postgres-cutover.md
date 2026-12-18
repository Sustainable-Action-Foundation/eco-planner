# Moving production from MariaDB to PostgreSQL

A one-off runbook. Delete this file when production runs on PostgreSQL and the MariaDB server is gone. Hosts, users and passwords are not written here and never go in the repo; `<mariadb url>` and `<postgres url>` stand for them.

The code on this branch only speaks PostgreSQL, and the code before it only MariaDB. There is no release that runs on both, so the switch is one maintenance window: stop the app, copy, verify, point the app at the copy, start the new release.

## The tool
`scripts/maintenance/copy-mariadb-to-postgres.ts` (its head comment is the reference). Three commands, each taking the two ends from `COPY_SOURCE_MARIADB_URL` and `COPY_TARGET_POSTGRES_URL` (or `--source`, `--target`), never from `DATABASE_URL`:

| Command | Reads | Writes | Exit status |
| --- | --- | --- | --- |
| `preflight` | source | nothing | 0, or 2 when something blocks the copy |
| `copy` | source | target, one transaction | 0 copied and verified, 1 failed (target left empty), 2 blocked (nothing written) |
| `verify` | both | nothing | 0 the same data, 1 a difference |

- The source session is read-only and one snapshot; MariaDB refuses a write from it.
- `copy` only goes into an empty database that has the baseline applied. It compares before it commits, so a failed or differing copy leaves the target empty and the command can be run again.
- What it compares: rows and a checksum per table, totals that each database computes itself per column, `Recipes.recipe` as text, and the days and timestamps read back through the app's own driver.
- Reports name tables, columns and row ids, not values. `--show-values` prints values, which are personal data: keep that output out of issues and chats.
- Not copied: `_prisma_migrations` (the target has its own) and `LoginTokens` (anyone with a pending login link asks for a new one).
- Normalised on the way, each row listed: `Users.email`, `GuestInvites.email`, `Orgs.domain`.

Run it from a machine that reaches both databases (through tunnels if need be), in a checkout of the release: `yarn install`, `yarn prisma generate`, then `yarn tsx scripts/maintenance/copy-mariadb-to-postgres.ts <command>`.

## Days before
1. **Staging first.** Staging has no data worth keeping (it is reseeded on every deploy), so it needs no copy: change the staging `DATABASE_URL` secret to the form the comments in `docker/compose.staging.yaml` give and let a deploy to `dev` prove the stack.
2. **The PostgreSQL server.** Version 17. One database, created empty:
   `CREATE DATABASE <name> TEMPLATE template0 ENCODING 'UTF8' LOCALE 'en_US.UTF-8';` then `ALTER DATABASE <name> SET timezone = 'UTC';`
   The copy refuses a `C` collation and warns about a time zone other than UTC. A role that owns the database, reachable from the app host. Backups for the new server in place before go-live.
3. **The connection string.** `postgresql://<user>:<password>@<host>:5432/<name>?connection_limit=5&pool_timeout=10`. If the connection is encrypted, test the exact string with the app, not only with the Prisma CLI: the two read `sslmode` differently (the app's driver verifies the certificate for `sslmode=require`; `sslmode=no-verify` or `uselibpqcompat=true` relax that).
4. **Preflight against production**, read-only: `COPY_SOURCE_MARIADB_URL=<mariadb url> yarn tsx scripts/maintenance/copy-mariadb-to-postgres.ts preflight`.
   - A BLOCKER is something PostgreSQL would refuse or that needs a decision: a reference that matches its parent only regardless of case, an orphaned reference, a NUL character, an invalid enum value, a zero date, two accounts or orgs that would share one normalised e-mail address or domain. Fix it in MariaDB, as its owner, before the window; the copy does not choose for you.
   - A CHANGE copies but behaves differently afterwards. Read the list. The one that users can notice: goals whose indicator or unit is stored in several spellings ("CO2" and "co2", "m2" and "m²") counted as the same under MariaDB and no longer do for the parent/child goal lookup. Decide whether to unify the spellings before or after.
5. **Rehearse** against a restored dump, on a database server that is not production: `copy`, then `verify`, then start the release against the copy and click through it. Note the time the copy takes (a database of some 300 000 rows copies and verifies in about ten seconds).
6. **The release.** The PostgreSQL release is merged and built but not yet deployed to production. Know the image tag of the release that runs now (`sha-<commit>`): it is the rollback.
7. **Planned bulk writes.** From this release on the plan scripts (`copy-national-to-area.ts`, `sum-goals.ts`, `import-workshop-actions.ts`, `plan-workshop-originals.ts`, see [schema-and-migrations.md](schema-and-migrations.md#bulk-writes)) write PostgreSQL only, and read a goal export in PostgreSQL's format. A plan meant for the MariaDB database is generated from a checkout of the release that runs now and applied before the window; anything else waits until after it.
   - The undo file of a plan that was applied under MariaDB is MariaDB SQL and does not run on PostgreSQL. It cannot be generated anew either where the plan made goal copies (their ids are random). If such an undo may still be wanted, run it before the window or keep the file to rewrite by hand: the ids in it stay valid, the copy keeps every id.

## The window
Each step is a gate: do not go on when it fails.

1. **Stop writes.** Stop the app container on the production host. From here MariaDB changes no more. Nothing else may write to it (scripts, Prisma Studio).
2. **Back up MariaDB** the usual way. It stays untouched from now on; the backup is for peace of mind.
3. **Preflight** once more. Gate: exit status 0, and the CHANGE list is the one you expect.
4. **Baseline the target**: `DATABASE_URL=<postgres url> yarn prisma migrate deploy`. Gate: "All migrations have been successfully applied".
5. **Copy**: `yarn tsx scripts/maintenance/copy-mariadb-to-postgres.ts copy`. Gate: exit status 0 and "The copy is committed and verified".
6. **Verify again**, from the outside:
   - `TZ=UTC yarn tsx scripts/maintenance/copy-mariadb-to-postgres.ts verify` and the same with `TZ=Europe/Stockholm`. Gate: exit status 0 both times.
   - `DATABASE_URL=<postgres url> yarn tsx --conditions=react-server scripts/prisma/check-date-roundtrip.ts`, under both time zones. Gate: "OK". (It creates one org and deletes it again; it also fails when the server's time zone is not UTC.)
   - `DATABASE_URL=<postgres url> yarn prisma migrate status`. Gate: "Database schema is up to date".
7. **Switch.** Set the `DATABASE_URL` secret of the GitHub `production` environment to the PostgreSQL string and deploy the release. The deploy's `migrate` service finds nothing to apply; the app logs "Self-test passed" on start.
8. **Smoke test before telling anyone**: `/api/health`; log in through a mailed link; the start page, an org page, a roadmap version, a goal page with its graph, an action page; edit something small and see it stick; no errors in the app log. Then, as an anonymous visitor, a public page and a page that must not be public.
9. **Open.** Tell people that pending login links are gone and a new one is a click away.

## Rollback
MariaDB is never written to, so going back is pointing the app back at it.

- **Before step 7** nothing has changed for anyone: start the old app container again. A target that should be retried is dropped and recreated (step 2 of "Days before"), then steps 4 to 6 again.
- **After step 7, before step 9**: set the `DATABASE_URL` secret back to the MariaDB string and deploy the previous release again (re-run the production deploy job of that release's workflow run; it pins its own image tag and reads the secret anew). Nothing is lost: nobody could write in between.
- **After step 9** the same steps still work, but everything written to PostgreSQL since the switch stays behind; there is no copy in the other direction. That is why step 8 is the last point to turn back for free. Past it, fix forward unless the damage is worse than the lost edits.

## Afterwards
- Leave MariaDB stopped for writes but intact until nobody doubts the new database; then take a final dump and remove the server. This file, the copy script and its library (`scripts/lib/databaseCopy.ts`, with its unit test and the `mariadb` dev dependency) can then be deleted.
- Remove what the old database left behind: the MariaDB volume on the staging host, the unused test secrets in GitHub.
