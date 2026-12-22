import { isMathjsUnit } from "@/functions/recipe/vectorAndMaskUtils";
import { parseUnit } from "@/functions/unit";
import mathjs from "@/math";

/**
 * What a source says about the unit of its values, read into our units.
 *
 * Sources state a scale in more than one place and not always in the unit: SCB's labour force
 * tables report the unit "1000-tal", other tables report "antal" and only the label of the
 * chosen contents says "Antal personer, tusental". Taking the reported unit as it stands
 * makes such a series a thousand times too small, so the scale is read from both.
 */
export type ReportedUnit = {
  /** One of our units for the values as the source gives them, scale included (tusental, kton, mnkr); null when we cannot state one */
  unit: string | null;
  /** The source's words for a scale that no unit of ours carries ("10 000-tal timmar", "antal/1000 inv"): the values are not in the bare unit */
  unstatedScale: string | null;
}

type Scale = {
  factor: number;
  /** The scale divides ("per 1000 invånare") instead of multiplying */
  per: boolean;
  /** The text with the scale taken out: what is counted, if it says */
  rest: string;
}

/** tkr, mnkr and friends state scale and currency in one word */
const moneyScales: [RegExp, number][] = [
  [/\btkr\b/i, 1e3],
  [/\b(?:mnkr|mkr)\b/i, 1e6],
  [/\bmdkr\b/i, 1e9],
];
/** "1000", "1 000-tal", "10 000-tal", "100 000": a one followed by at least three zeros (the space may be a no-break space) */
const numberScale = /\b(1|10|100)((?:[ \xa0]?000)+)(?:[- ]?tal)?(?![\d\w])/i;
const wordScales: [RegExp, number][] = [
  [/\b(?:miljard(?:er)?|mdr|billions?)\b/i, 1e9],
  [/\b(?:miljon(?:er|tal)?|milj\b\.?|millions?)(?![\w])/i, 1e6],
  [/\b(?:tusen(?:tal)?|thousands?)\b/i, 1e3],
];

const countWords = new Set(["antal", "st", "stycken", "personer", "person", "number", "persons"]);
const moneyWords = new Set(["kr", "kronor", "sek"]);
const percentWords = new Set(["procent", "%", "percent"]);
/** Spellings sources use for units we have under another name */
const unitAliases: Record<string, string> = { "timmar": "h", "timme": "h", "tim": "h" };

const countScales: Record<number, string> = { 1e3: "tusental", 1e6: "miljoner", 1e9: "miljarder" };
const moneyScaleUnits: Record<number, string> = { 1e3: "tkr", 1e6: "mnkr", 1e9: "mdkr" };
const prefixes: Record<number, string> = { 1e3: "k", 1e6: "M", 1e9: "G" };

/** Punctuation and the filler words left when a scale is cut out of "antal i tusental" */
function tidy(text: string): string {
  return text
    .replace(/[,;:()±]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(?:^|\s)(?:i|in)$/i, "")
    .trim();
}

function findScale(text: string, patterns: { number: boolean }): Scale | null {
  const found = (match: RegExpExecArray, factor: number, replacement = " "): Scale => {
    const before = text.slice(0, match.index).trimEnd();
    const per = before.endsWith("/") || /\bper$/i.test(before);
    return { factor, per, rest: tidy(text.slice(0, match.index) + replacement + text.slice(match.index + match[0].length)) };
  };
  for (const [pattern, factor] of moneyScales) {
    const match = pattern.exec(text);
    if (match) return found(match, factor, " kr ");
  }
  if (patterns.number) {
    const match = numberScale.exec(text);
    if (match) return found(match, Number((match[1] + match[2]).replace(/[^\d]/g, "")));
  }
  for (const [pattern, factor] of wordScales) {
    const match = pattern.exec(text);
    if (match) return found(match, factor);
  }
  return null;
}

type Base =
  | { kind: "count" }
  | { kind: "money" }
  | { kind: "unit", unit: string }
  /** The text says nothing about what is measured */
  | { kind: "none" }
  /** The text names something we have no unit for */
  | { kind: "unknown" };

function classify(text: string, label: string): Base {
  const cleaned = tidy(text);
  const lower = cleaned.toLowerCase();
  if (lower === "") return { kind: "none" };
  if (countWords.has(lower)) return { kind: "count" };
  if (moneyWords.has(lower)) return { kind: "money" };
  if (percentWords.has(lower)) return { kind: "unit", unit: "procent" };
  // SCB reports "andel" for shares it gives in percent; the label says which
  if (lower === "andel") return /procent|%/i.test(label) ? { kind: "unit", unit: "procent" } : { kind: "unknown" };
  const candidate = unitAliases[lower] ?? parseUnit(cleaned);
  return isMathjsUnit(parseUnit(candidate)) ? { kind: "unit", unit: candidate } : { kind: "unknown" };
}

/** The unit with an SI prefix for the factor ("ton" × 1000 → "kton"), when that is a unit of ours and means exactly that */
function prefixed(unit: string, factor: number): string | null {
  const prefix = prefixes[factor];
  if (!prefix) return null;
  const candidate = prefix + unit;
  try {
    // "km3" is a unit too, but a billion m3, not a thousand: check what the prefix did
    const ratio = mathjs.unit(1, candidate).toNumber(unit) / factor;
    return Math.abs(ratio - 1) < 1e-9 ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * @param reported.unit The unit as the source states it, if it does (SCB: the contents' `unit.base`)
 * @param reported.label What the values are called, where the source may state the unit or its scale (SCB: the label of the chosen contents)
 */
export function readReportedUnit(reported: { unit?: string | null, label?: string | null }): ReportedUnit {
  // "betalningsbalans, miljarder kr": a unit field can lead with what it is about, like a label
  const unitField = reported.unit?.trim() ?? "";
  const unitText = unitField.slice(unitField.lastIndexOf(",") + 1).trim();
  const label = reported.label?.trim() ?? "";
  // "Skattat antal, tusental": labels end with the unit phrase
  const labelEnding = label.slice(label.lastIndexOf(",") + 1).trim();

  const inUnit = unitText ? findScale(unitText, { number: true }) : null;
  // In a label a bare number can be anything; only its ending is read that freely
  const inLabel = findScale(labelEnding, { number: true }) ?? findScale(label, { number: false });
  const scale = inUnit ?? inLabel;

  // What is measured: the unit field once its scale is taken out, else what the label's ending says
  let base = classify(inUnit ? inUnit.rest : unitText, label);
  if (base.kind === "none") {
    const fromLabel = classify(inLabel ? inLabel.rest : labelEnding, label);
    if (scale) {
      // "1000-tal" next to "Arbetslösa, 1000-tal" counts something; next to "1000-tal timmar" it measures hours
      base = fromLabel.kind === "none" ? { kind: "count" } : fromLabel;
    } else if (!unitText && (fromLabel.kind === "unit" || fromLabel.kind === "money")) {
      // No unit field at all: a label ending that is a unit ("…, GWh") is the best there is
      base = fromLabel;
    }
  }

  // SCB sometimes reports a table-wide unit on contents it does not fit ("mnkr" on "Antal företag"):
  // a label that says it is a count outweighs a unit that says it is something else
  if (base.kind !== "count" && base.kind !== "none" && /^antal\b/i.test(label) && !inLabel) {
    return { unit: null, unstatedScale: null };
  }

  if (!scale) {
    if (base.kind === "count") return { unit: "antal", unstatedScale: null };
    if (base.kind === "money") return { unit: "kr", unstatedScale: null };
    if (base.kind === "unit") return { unit: base.unit, unstatedScale: null };
    return { unit: null, unstatedScale: null };
  }

  if (!scale.per) {
    const unit =
      base.kind === "count" ? countScales[scale.factor]
        : base.kind === "money" ? moneyScaleUnits[scale.factor]
          : base.kind === "unit" ? prefixed(base.unit, scale.factor)
            : null;
    if (unit) return { unit, unstatedScale: null };
  }
  // The scale stays in the source's own words, from where it was found
  return { unit: null, unstatedScale: inUnit ? unitField : labelEnding || label };
}
