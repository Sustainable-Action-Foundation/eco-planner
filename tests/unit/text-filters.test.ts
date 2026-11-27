import { expect, test } from "playwright/test";

import { containsIgnoringCase, equalsIgnoringCase, likeLiteral } from "../../src/lib/prisma/textFilters";

/*
 * Prisma hands the text of an insensitive filter to PostgreSQL as an ILIKE pattern, unescaped.
 * These helpers escape it; the pattern matcher below is ILIKE's (default escape character `\`),
 * so the tests show what the database would match.
 */

/** PostgreSQL's `value ILIKE pattern` */
function ilike(value: string, pattern: string): boolean {
  let source = "";
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index];
    if (character === "\\" && index + 1 < pattern.length) source += RegExp.escape(pattern[++index]);
    else if (character === "%") source += "[\\s\\S]*";
    else if (character === "_") source += "[\\s\\S]";
    else source += RegExp.escape(character);
  }
  return new RegExp(`^${source}$`, "iu").test(value);
}

test.describe("text filters", () => {
  test("unescaped, like metacharacters match more or less than the text (what the helpers prevent)", () => {
    expect(ilike("aXb", "a_b")).toBe(true);
    expect(ilike("100 procent", "100%")).toBe(true);
    expect(ilike("Key\\Transport", "Key\\Transport")).toBe(false);
  });

  for (const [stored, asked, same] of [
    ["Kiruna kommun", "KIRUNA Kommun", true],
    ["a_b", "A_B", true],
    ["aXb", "a_b", false],
    ["100%", "100%", true],
    ["100 procent", "100%", false],
    ["Key\\Transport\\Bil", "key\\transport\\bil", true],
    ["KeyTransportBil", "Key\\Transport\\Bil", false],
    ["Åre", "åre", true],
    ["Are", "Åre", false],
    ["Göteborgs stad", "Göteborgs stad ", false],
  ] as const) {
    test(`${JSON.stringify(asked)} ${same ? "equals" : "does not equal"} ${JSON.stringify(stored)}`, () => {
      const filter = equalsIgnoringCase(asked);
      expect(filter.mode).toBe("insensitive");
      expect(ilike(stored, filter.equals)).toBe(same);
    });
  }

  test("contains matches the text anywhere, literally", () => {
    const pattern = (text: string) => `%${containsIgnoringCase(text).contains}%`;
    expect(ilike("Key\\Transport\\Personbilar", pattern("\\transport\\"))).toBe(true);
    expect(ilike("KeyTransportPersonbilar", pattern("\\transport\\"))).toBe(false);
    expect(ilike("Andel 100% förnybart", pattern("100%"))).toBe(true);
    expect(ilike("Andel 100 procent", pattern("100%"))).toBe(false);
    expect(ilike("anything", pattern("_"))).toBe(false);
  });

  test("the escape itself", () => {
    expect(likeLiteral("a\\b%c_d")).toBe("a\\\\b\\%c\\_d");
    expect(likeLiteral("Göteborgs stad")).toBe("Göteborgs stad");
  });
});
