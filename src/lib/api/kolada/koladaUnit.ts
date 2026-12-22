/**
 * Kolada has no unit field: the unit only shows at the end of the KPI title ("…, andel (%)",
 * "…, MWh/inv", "… installerad effekt (MW)"). This reads it out for the endings we can write as
 * one of our units, and gives null for the rest (indexes, yes/no answers, "antal/1000 inv" and
 * other endings that would need the values rescaled). A suggestion only: the user declares the unit.
 */

/** How the parts of a Kolada unit ending are written in our units (`src/math.ts`). Keys are lower case. */
const unitParts: Record<string, string> = {
  "%": "procent",
  "procent": "procent",
  "antal": "antal",
  "kr": "kr",
  "kg": "kg",
  "ton": "ton",
  "kwh": "kWh",
  "mwh": "MWh",
  "gwh": "GWh",
  "kw": "kW",
  "mw": "MW",
  "meter": "m",
  "km": "km",
  "kg co2e": "kg CO2e",
  "kg co2-ekv": "kg CO2e",
  "ton co2e": "ton CO2e",
  "ton co2-ekv": "ton CO2e",
  // "inv" alone is the matrix inverse in mathjs; `invanare` is our spelling
  "inv": "invanare",
  "invånare": "invanare",
  // Deliberately absent: "mil" (a thousandth of an inch in mathjs), so "mil/inv" gets no suggestion
};

/** "(-2024)" and "(- 2024)" mark a KPI that is no longer published; the unit sits before the marker */
const discontinuedMarker = /\s*\(-\s?\d{4}\)\s*$/;

function toOurUnit(ending: string): string | null {
  const parts = ending.split("/").map(part => unitParts[part.trim().toLowerCase()]);
  // Only plain "x" and "x/y" endings; anything else ("antal/1000 inv", "kr/inv 65+") is not a unit we can state
  if (parts.length === 0 || parts.length > 2 || parts.some(part => !part)) return null;
  return parts.join("/");
}

/** The unit a Kolada KPI title ends with, written as one of our units; null when the title has none we know. */
export function koladaUnitFromTitle(title: string): string | null {
  const cleaned = title.replace(discontinuedMarker, "").trim();

  // "…, andel (%)" and "… installerad effekt (MW)": the unit is the trailing parenthesis
  const parenthesis = /\(([^()]+)\)$/.exec(cleaned);
  if (parenthesis) {
    const unit = toOurUnit(parenthesis[1]);
    if (unit) return unit;
  }

  // "…, MWh/inv": the unit is the part after the last comma
  const lastComma = cleaned.lastIndexOf(",");
  if (lastComma === -1) return null;
  return toOurUnit(cleaned.slice(lastComma + 1));
}
