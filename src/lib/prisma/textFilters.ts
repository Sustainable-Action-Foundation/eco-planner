/**
 * Text comparisons that PostgreSQL does not do by itself.
 *
 * PostgreSQL compares text exactly: "Kiruna kommun" and "Kiruna Kommun" are different values, also
 * for unique indexes. Where people would call two names the same, compare with these filters
 * before writing. Values that are keys rather than names (e-mail addresses, usernames) are
 * normalised once, where they enter, instead: see `normalizeEmail` and `usernameKey`.
 *
 * Never pass user text straight to Prisma's `mode: "insensitive"` (or to `contains`,
 * `startsWith`, `endsWith`): they become `ILIKE`/`LIKE` patterns and Prisma does not escape
 * the text, so `_` and `%` act as wildcards and a backslash swallows the next character
 * ("a_b" finds "aXb", "100%" finds "100 procent", "Key\Transport" finds nothing).
 */

/** `text` as a LIKE pattern that matches exactly that text: `\`, `%` and `_` escaped */
export function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/g, character => `\\${character}`);
}

/** Filter for a string column: equal to `text`, ignoring case (not accents: "Åre" is not "Are") */
export function equalsIgnoringCase(text: string) {
  return { equals: likeLiteral(text), mode: "insensitive" } as const;
}

/** Filter for a string column: contains `text`, ignoring case */
export function containsIgnoringCase(text: string) {
  return { contains: likeLiteral(text), mode: "insensitive" } as const;
}
