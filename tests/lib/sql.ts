/**
 * Reads a PostgreSQL string literal back the way the server does. Plain '...' takes backslashes
 * literally (standard_conforming_strings on, the default) or as escapes (off); E'...' always as escapes.
 */
export function readPostgresLiteral(literal: string, standardConformingStrings = true): string {
  const escapeString = literal.startsWith("E'");
  const body = literal.slice(escapeString ? 2 : 1, -1);
  if (!escapeString && standardConformingStrings) return body.replace(/''/g, "'");
  return body.replace(/''|\\(.)/g, (match, escaped: string | undefined) => {
    if (match === "''") return "'";
    if (escaped === "n") return "\n";
    if (escaped === "r") return "\r";
    if (escaped === "t") return "\t";
    return escaped ?? "";
  });
}
