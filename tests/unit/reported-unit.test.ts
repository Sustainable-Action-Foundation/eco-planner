import { expect, test } from "playwright/test";

import { isMathjsUnit } from "../../src/functions/recipe/vectorAndMaskUtils";
import { parseUnit } from "../../src/functions/unit";
import { readReportedUnit } from "../../src/lib/api/reportedUnit";
import mathjs from "../../src/math";

/*
 * What a source reports about its unit, read into ours. The unit and label pairs are as
 * SCB's table metadata gave them on 2026-12-22 (the table is named where it matters).
 */

type Case = [unit: string | null, label: string | null, expected: string | null];

const read = (unit: string | null, label: string | null) => readReportedUnit({ unit, label });

test.describe("a scale stated in the unit", () => {
  const cases: Case[] = [
    // The labour force tables (TAB161, TAB113, TAB6238)
    ["1000-tal", "Arbetslösa, 1000-tal", "tusental"],
    ["1000-tal", "Hela referensveckan, 1000-tal personer", "tusental"],
    ["1000-tal", "Felmarginal ±, hela referensveckan, 1000-tal", "tusental"],
    ["1000-tal", "1000-tal", "tusental"],
    ["1 000-tal", "1000-tal", "tusental"],
    ["antal i tusental", "Hushåll, felmarginal ±, antal i tusental", "tusental"],
    ["mnkr", "Placeringar, fonder totalt, mnkr", "mnkr"],
    ["mnkr", "Totala utgifter för utlagd FoU-verksamhet", "mnkr"],
    ["miljoner kronor", "Kvartalsutfall för kommuner", "mnkr"],
    ["milj. kr", "Kostnad, milj. kr", "mnkr"],
    ["tkr", "Disponibel inkomst per konsumtionsenhet, tkr", "tkr"],
    ["miljarder kronor", "Nyckeltal, miljarder kronor", "mdkr"],
    // A unit field that leads with what it is about
    ["betalningsbalans, miljarder kr", "Bytesbalans, miljarder kronor", "mdkr"],
    // A unit with SI prefixes takes the prefix
    ["1000 ton", "Försåld kalk till jord- och trädgårdsbruk, 1000 ton handelsvara", "kton"],
    // English catalogue
    ["SEK million", "Total, SEK million", "mnkr"],
  ];
  for (const [unit, label, expected] of cases) {
    test(`"${unit}" for "${label}" is ${expected}`, () => {
      expect(read(unit, label)).toEqual({ unit: expected, unstatedScale: null });
    });
  }
});

test.describe("a scale stated only in the label", () => {
  const cases: Case[] = [
    // TAB5435, TAB2457: the unit says "antal", the values are thousands
    ["antal", "Antal personer, tusental", "tusental"],
    ["antal", "Felmarginal för skattat antal, tusental", "tusental"],
    ["ton", "Utsläpp, miljoner ton", "Mton"],
    ["number", "Number of persons, thousands", "tusental"],
  ];
  for (const [unit, label, expected] of cases) {
    test(`"${unit}" for "${label}" is ${expected}`, () => {
      expect(read(unit, label)).toEqual({ unit: expected, unstatedScale: null });
    });
  }
});

test.describe("a scale no unit of ours carries is told, not guessed", () => {
  const cases: [unit: string | null, label: string | null, scale: string][] = [
    // TAB161: ten-thousands of hours
    ["10 000-tal", "Referensveckan, 10 000-tal timmar", "10 000-tal"],
    ["1000-tal timmar", "Övertid/mertid för anställda med barn under 7 år (AKU), 1000-tal", "1000-tal timmar"],
    // km3 is a unit, but a billion m3
    ["1000 m3", "Avverkning, 1000 m3", "1000 m3"],
    ["hektar", "Areal, 1000 hektar", "1000 hektar"],
    // A scale that divides
    ["antal", "Dödsfall per 1 000 invånare", "Dödsfall per 1 000 invånare"],
  ];
  for (const [unit, label, scale] of cases) {
    test(`"${unit}" for "${label}" gives no unit`, () => {
      expect(read(unit, label)).toEqual({ unit: null, unstatedScale: scale });
    });
  }
});

test.describe("without a scale", () => {
  const cases: Case[] = [
    ["antal", "Antal personer", "antal"],
    ["antal", "Folkmängd", "antal"],
    ["procent", "Hushåll, procent", "procent"],
    // SCB calls a share given in percent "andel"; without the label saying so it stays unknown
    ["andel", "Andel personer, procent", "procent"],
    ["andel", "Andel", null],
    ["GWh", "Slutanvändning, GWh", "GWh"],
    ["TWh", "Tillförsel", "TWh"],
    // No unit field: a label ending that is a unit is taken, a plain label is not
    [null, "Elproduktion, GWh", "GWh"],
    [null, "Antal anläggningar", null],
    [null, null, null],
    ["", "", null],
    ["index", "Konsumentprisindex", null],
  ];
  for (const [unit, label, expected] of cases) {
    test(`"${unit}" for "${label}" is ${expected}`, () => {
      expect(read(unit, label)).toEqual({ unit: expected, unstatedScale: null });
    });
  }

  test("a year or an amount inside a label is not a scale", () => {
    expect(read("antal", "Antal fordon i trafik 2015, personbilar")).toEqual({ unit: "antal", unstatedScale: null });
    expect(read("procent", "Andel hushåll med 100 Mbit/s, procent")).toEqual({ unit: "procent", unstatedScale: null });
  });

  test("a table-wide unit on contents that say they are a count is not passed on", () => {
    // TAB7066 reports "mnkr" for "Antal företag"
    expect(read("mnkr", "Antal företag")).toEqual({ unit: null, unstatedScale: null });
  });
});

test.describe("the units that carry a scale", () => {
  test("every unit the reader gives is one of ours", () => {
    for (const unit of ["tusental", "miljoner", "miljarder", "tkr", "mnkr", "mdkr", "kton", "Mton", "antal", "kr", "procent", "h"]) {
      expect(isMathjsUnit(parseUnit(unit)), unit).toBe(true);
    }
  });

  test("they convert to the plain unit and to each other", () => {
    const convert = (expression: string, unit: string) => (mathjs.evaluate(expression) as { toNumber(unit: string): number }).toNumber(unit);
    expect(convert("12.5 tusental", "antal")).toBeCloseTo(12500);
    expect(convert("2 miljoner", "tusental")).toBeCloseTo(2000);
    expect(convert("1 miljarder", "miljoner")).toBeCloseTo(1000);
    expect(convert("1.5 tkr", "kr")).toBeCloseTo(1500);
    expect(convert("3 mnkr", "kSEK")).toBeCloseTo(3000);
    expect(convert("1 mdkr", "mnkr")).toBeCloseTo(1000);
    // A count in thousands per person is still a count per person
    expect(convert("250 tusental / (10 invanare)", "antal/invanare")).toBeCloseTo(25000);
  });
});
